import { SlasherAbi } from '@aztec-foundation/l1-artifacts/SlasherAbi';
import { SlashingProposerAbi } from '@aztec-foundation/l1-artifacts/SlashingProposerAbi';

import { EthCheatCodes, RollupCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { times, unique } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { type Hex, type TypedDataDefinition, encodeFunctionData, hashTypedData } from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { randomStakeableBn254SecretKey } from '../bn254/index.js';
import { createExtendedL1Client } from '../client.js';
import { DefaultL1ContractsConfig } from '../config.js';
import { type DeployAztecL1ContractsArgs, deployAztecL1Contracts } from '../deploy_aztec_l1_contracts.js';
import { describeAcrossL1Forks } from '../test/l1_hardfork.js';
import type { Anvil } from '../test/start_anvil.js';
import { AttesterStatus, RollupContract, decodeSlashConsensusVotes } from './index.js';
import { SlashingProposerContract } from './slashing_proposer.js';

describeAcrossL1Forks('SlashingProposer', () => {
  let anvil: Anvil;
  let rpcUrl: string;
  let deployerPrivateKeyRaw: Hex;
  let deployerPrivateKey: PrivateKeyAccount;
  let writeClient: ExtendedViemWalletClient;

  let validatorsPrivateKeys: PrivateKeyAccount[];
  let validatorsAddresses: EthAddress[];

  let cheatCodes: EthCheatCodes;
  let rollupCheatCodes: RollupCheatCodes;
  let rollup: RollupContract;
  let slashingProposer: SlashingProposerContract;
  let slashingProposerAddress: EthAddress;
  let testConfig: DeployAztecL1ContractsArgs;

  const mockSignature = {
    v: 27,
    r: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef' as Hex,
    s: '0xfedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321' as Hex,
  };

  // Test configuration values
  const testSlashingRoundSize = 192;

  beforeAll(async () => {
    deployerPrivateKeyRaw = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba';
    deployerPrivateKey = privateKeyToAccount(deployerPrivateKeyRaw);

    ({ anvil, rpcUrl } = await startAnvil());

    validatorsPrivateKeys = (
      [
        '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
        '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
        '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
        '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
      ] as const
    ).map(key => privateKeyToAccount(key));
    validatorsAddresses = validatorsPrivateKeys.map(key => EthAddress.fromString(key.address));

    testConfig = {
      ...DefaultL1ContractsConfig,
      vkTreeRoot: Fr.random(),
      protocolContractsHash: Fr.random(),
      genesisArchiveRoot: Fr.random(),
      realVerifier: false,
      slasherEnabled: true,
      slashingVetoer: EthAddress.fromString(deployerPrivateKey.address),
      slashingQuorum: testSlashingRoundSize / 2 + 1,
      slashingRoundSizeInEpochs: testSlashingRoundSize / DefaultL1ContractsConfig.aztecEpochDuration,
      aztecTargetCommitteeSize: 4,
      initialValidators: validatorsAddresses.map(attester => ({
        attester,
        withdrawer: attester,
        bn254SecretKey: new SecretValue(randomStakeableBn254SecretKey()),
      })),
    };

    const deployed = await deployAztecL1Contracts(rpcUrl, deployerPrivateKeyRaw, foundry.id, testConfig);
    cheatCodes = new EthCheatCodes([rpcUrl], new DateProvider());
    rollupCheatCodes = new RollupCheatCodes(cheatCodes, deployed.l1ContractAddresses);

    writeClient = createExtendedL1Client([rpcUrl], deployerPrivateKey);
    rollup = new RollupContract(writeClient, deployed.l1ContractAddresses.rollupAddress!);
    slashingProposer = (await rollup.getSlashingProposer()) as SlashingProposerContract;
    slashingProposerAddress = slashingProposer.address;
  });

  beforeEach(async () => {
    await cheatCodes.mine();
  });

  afterAll(async () => {
    await cheatCodes.setIntervalMining(0);
    await anvil?.stop().catch(err => createLogger('cleanup').error(err));
  });

  /** Casts a vote as the proposer of the current slot. */
  const castVote = async (votes: Hex) => {
    const slot = await rollup.getSlotNumber();
    const proposer = await rollup.getCurrentProposer();
    const proposerKey = validatorsPrivateKeys[validatorsAddresses.findIndex(addr => addr.equals(proposer))];
    const request = await slashingProposer.buildVoteRequestFromSigner(votes, slot, typedData =>
      proposerKey.signTypedData(typedData),
    );
    const hash = await writeClient.sendTransaction(request);
    const receipt = await writeClient.waitForTransactionReceipt({ hash });
    return { receipt, slot, proposer };
  };

  describe('contract constants getters', () => {
    it('returns correct quorum size from deployed contract', async () => {
      const quorumSize = await slashingProposer.getQuorumSize();
      expect(quorumSize).toBe(BigInt(testConfig.slashingQuorum!));
    });

    it('returns correct round size from deployed contract', async () => {
      const roundSize = await slashingProposer.getRoundSize();
      expect(roundSize).toBe(BigInt(testConfig.slashingRoundSizeInEpochs * testConfig.aztecEpochDuration));
    });

    it('returns correct committee size from deployed contract', async () => {
      const committeeSize = await slashingProposer.getCommitteeSize();
      expect(committeeSize).toBe(BigInt(testConfig.aztecTargetCommitteeSize));
    });

    it('returns correct round size in epochs from deployed contract', async () => {
      const roundSizeInEpochs = await slashingProposer.getRoundSizeInEpochs();
      const expectedValue = BigInt(testConfig.slashingRoundSizeInEpochs);
      expect(roundSizeInEpochs).toBe(expectedValue);
    });

    it('returns correct lifetime in rounds from deployed contract', async () => {
      const lifetimeInRounds = await slashingProposer.getLifetimeInRounds();
      expect(lifetimeInRounds).toBe(BigInt(testConfig.slashingLifetimeInRounds));
    });

    it('returns correct execution delay in rounds from deployed contract', async () => {
      const executionDelayInRounds = await slashingProposer.getExecutionDelayInRounds();
      expect(executionDelayInRounds).toBe(BigInt(testConfig.slashingExecutionDelayInRounds));
    });

    it('returns correct slashing amounts from deployed contract', async () => {
      const slashingAmounts = await slashingProposer.getSlashingAmounts();
      expect(slashingAmounts).toEqual([
        testConfig.slashAmountSmall,
        testConfig.slashAmountMedium,
        testConfig.slashAmountLarge,
      ]);
    });

    it('returns correct slash offset in rounds from deployed contract', async () => {
      const slashOffsetInRounds = await slashingProposer.getSlashOffsetInRounds();
      expect(slashOffsetInRounds).toBe(BigInt(testConfig.slashingOffsetInRounds));
    });
  });

  describe('getCurrentRound', () => {
    it('returns current round from deployed contract', async () => {
      const currentRound = await slashingProposer.getCurrentRound();
      expect(typeof currentRound).toBe('bigint');
      expect(currentRound).toBeGreaterThanOrEqual(0n);
    });
  });

  describe('getRound', () => {
    it('returns round information for valid round number', async () => {
      const roundInfo = await slashingProposer.getRound(0n);

      expect(typeof roundInfo.isExecuted).toBe('boolean');
      expect(typeof roundInfo.voteCount).toBe('bigint');
      expect(roundInfo.voteCount).toBeGreaterThanOrEqual(0n);
    });
  });

  describe('buildVoteRequest', () => {
    it('builds vote request with random signature', async () => {
      const votes = '0x1234567890abcdef' as Hex;
      const request = slashingProposer.buildVoteRequestWithSignature(votes, mockSignature);

      // Send transaction and expect it to revert (since vote data is invalid)
      try {
        await writeClient.sendTransaction(request);
      } catch (error: any) {
        // Verify it's a revert error from the contract, not a formatting error
        expect(error.message || error.toString()).toMatch(/custom error/i);
      }
    });

    it('builds correct typed data to sign', async () => {
      const votes = bufferToHex(Buffer.alloc(testSlashingRoundSize / testConfig.aztecEpochDuration, 1));
      const slot = SlotNumber(1);
      const typedData = slashingProposer.buildVoteTypedData(votes, slot);
      const expectedDigest = await slashingProposer.getVoteDataDigest(votes, slot);
      expect(hashTypedData(typedData)).toEqual(expectedDigest.toString());
    });

    it('builds vote request with signer', async () => {
      await rollupCheatCodes.advanceToEpoch(EpochNumber(12));
      const votes = bufferToHex(Buffer.alloc(testSlashingRoundSize / testConfig.aztecEpochDuration, 1));
      const slot = await rollup.getSlotNumber();
      const proposer = await rollup.getCurrentProposer();
      const proposerIndex = validatorsAddresses.findIndex(addr => addr.equals(proposer));
      expect(proposerIndex).toBeGreaterThanOrEqual(0);
      const proposerKey = validatorsPrivateKeys[proposerIndex];

      const signer = (typedData: TypedDataDefinition) => proposerKey.signTypedData(typedData);
      const request = await slashingProposer.buildVoteRequestFromSigner(votes, slot, signer);

      const hash = await writeClient.sendTransaction(request);
      await writeClient.waitForTransactionReceipt({ hash });
    });

    it('encodes vote function correctly', () => {
      const votes = '0xabcdef1234567890' as Hex;
      const request = slashingProposer.buildVoteRequestWithSignature(votes, mockSignature);

      const expectedData = encodeFunctionData({
        abi: SlashingProposerAbi,
        functionName: 'vote',
        args: [votes, mockSignature],
      });

      expect(request.data).toBe(expectedData);
    });
  });

  describe('buildExecuteRoundRequest', () => {
    it('builds executeRound request', async () => {
      const round = 1n;
      const committees = [
        [EthAddress.fromString('0x1111111111111111111111111111111111111111')],
        [EthAddress.fromString('0x2222222222222222222222222222222222222222')],
      ];

      const request = slashingProposer.buildExecuteRoundRequest(round, committees);

      // Send transaction and expect it to revert (since round is likely not ready to execute)
      try {
        await writeClient.sendTransaction(request);
      } catch (error: any) {
        // Verify it's a revert error from the contract, not a formatting error
        expect(error.message || error.toString()).toMatch(/custom error/i);
      }
    });

    it('encodes executeRound function correctly', () => {
      const round = 2n;
      const committees = [
        [EthAddress.fromString('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')],
        [EthAddress.fromString('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')],
      ];

      const request = slashingProposer.buildExecuteRoundRequest(round, committees);

      const expectedData = encodeFunctionData({
        abi: SlashingProposerAbi,
        functionName: 'executeRound',
        args: [round, committees.map(c => c.map(addr => addr.toString()))],
      });

      expect(request.data).toBe(expectedData);
    });
  });

  describe('wrapper functionality', () => {
    it('wrapper properly wraps viem contract', () => {
      // Verify the wrapper has access to the underlying contract
      expect(slashingProposer.address).toBeDefined();
      expect(slashingProposer.address.toString()).toBe(slashingProposerAddress.toString());
    });
  });

  describe('decodeSlashConsensusVotes', () => {
    it('decodes buffer back to votes correctly', () => {
      const buffer = Buffer.from([0xc9]); // 1 | (2 << 2) | (0 << 4) | (3 << 6)
      const votes = decodeSlashConsensusVotes(buffer);

      expect(votes).toEqual([1, 2, 0, 3]);
    });

    it('decodes empty buffer correctly', () => {
      const buffer = Buffer.from([]);
      const votes = decodeSlashConsensusVotes(buffer);

      expect(votes).toEqual([]);
    });

    it('decodes maximum vote values correctly', () => {
      const buffer = Buffer.from([0xff]); // 3 | (3 << 2) | (3 << 4) | (3 << 6)
      const votes = decodeSlashConsensusVotes(buffer);

      expect(votes).toEqual([3, 3, 3, 3]);
    });

    it('decodes multiple bytes correctly', () => {
      const buffer = Buffer.from([0x90, 0x1b]); // [0,0,1,2] then [3,2,1,0]
      const votes = decodeSlashConsensusVotes(buffer);

      expect(votes).toEqual([0, 0, 1, 2, 3, 2, 1, 0]);
    });
  });

  describe('getVoteAt', () => {
    it('decodes the slash targets of a vote read by its index in the round', async () => {
      // Slash targets are the committees of a round some rounds back, so vote from a round late enough that those
      // committees have already been formed
      await rollupCheatCodes.advanceToEpoch(EpochNumber(18));
      const round = await slashingProposer.getCurrentRound();
      const { voteCount } = await slashingProposer.getRound(round);

      // Every byte of the vote holds four validators, so a byte of 0x01 votes one small slash unit against the
      // first validator of a committee and nothing against the other three
      const votes = bufferToHex(Buffer.alloc(testConfig.slashingRoundSizeInEpochs, 1));
      const { receipt, slot, proposer } = await castVote(votes);

      // The event identifies the vote it recorded, so consumers can read it back without deriving its index
      expect(slashingProposer.tryExtractVoteCastEvent(receipt.logs)?.args).toEqual({
        round,
        slot: BigInt(slot),
        proposer: proposer.toChecksumString(),
        voteIndex: voteCount,
      });

      const committeeSize = testConfig.aztecTargetCommitteeSize;
      const validators = await slashingProposer.getSlashTargetValidators(round);
      expect(validators).toHaveLength(committeeSize * testConfig.slashingRoundSizeInEpochs);

      // Validators voted for zero units are left out, so only the first validator of each committee is returned
      expect(await slashingProposer.getVoteAt(round, voteCount)).toEqual(
        times(testConfig.slashingRoundSizeInEpochs, epochIndex => ({
          validator: validators[epochIndex * committeeSize],
          slashAmount: testConfig.slashAmountSmall,
          position: epochIndex * committeeSize,
        })),
      );
    });
  });

  describe('getSlashTargetValidators', () => {
    it('reads the committees of a round from L1 only once', async () => {
      await rollupCheatCodes.advanceToEpoch(EpochNumber(24));
      const round = await slashingProposer.getCurrentRound();
      const simulate = jest.spyOn(writeClient, 'simulateContract');

      try {
        const [first, second] = await Promise.all([
          slashingProposer.getSlashTargetValidators(round),
          slashingProposer.getSlashTargetValidators(round),
        ]);

        expect(first).not.toHaveLength(0);
        expect(second).toEqual(first);
        expect(await slashingProposer.getSlashTargetValidators(round)).toEqual(first);
        // A round's targets cannot change while it is live, so every vote of the round decodes off a single read
        expect(simulate).toHaveBeenCalledTimes(1);

        await slashingProposer.getSlashTargetValidators(round - 1n);
        expect(simulate).toHaveBeenCalledTimes(2);
      } finally {
        simulate.mockRestore();
      }
    });

    it('retries after a failed read instead of caching the failure', async () => {
      // Voting only opens once SLASH_OFFSET_IN_ROUNDS rounds have passed, so round 0 has no targets to look up
      const simulate = jest.spyOn(writeClient, 'simulateContract');

      try {
        await expect(slashingProposer.getSlashTargetValidators(0n)).rejects.toThrow();
        await expect(slashingProposer.getSlashTargetValidators(0n)).rejects.toThrow();
        expect(simulate).toHaveBeenCalledTimes(2);
      } finally {
        simulate.mockRestore();
      }
    });
  });

  describe('batched reads', () => {
    let round: bigint;
    let blockBeforeQuorum: Hex;
    let blockAfterQuorum: Hex;

    const getLatestBlockHash = async () => (await writeClient.getBlock()).hash;

    beforeAll(async () => {
      await rollupCheatCodes.advanceToEpoch(EpochNumber(48));
      round = await slashingProposer.getCurrentRound();

      // Votes one small slash unit against the first two validators of every committee. With more committees than
      // validators, some are slashed more than once.
      const votes = bufferToHex(Buffer.alloc(testConfig.slashingRoundSizeInEpochs, 0b0101));
      const quorum = Number(await slashingProposer.getQuorumSize());
      for (let i = 0; i < quorum - 1; i++) {
        await castVote(votes);
        await rollupCheatCodes.advanceToNextSlot();
      }
      blockBeforeQuorum = await getLatestBlockHash();
      await castVote(votes);
      blockAfterQuorum = await getLatestBlockHash();
    });

    it('reads rounds at the given block', async () => {
      const quorum = await slashingProposer.getQuorumSize();

      expect(await slashingProposer.getRounds([round - 1n, round], blockBeforeQuorum)).toEqual([
        { isExecuted: false, voteCount: 0n },
        { isExecuted: false, voteCount: quorum - 1n },
      ]);
      expect(await slashingProposer.getRounds([round], blockAfterQuorum)).toEqual([
        { isExecuted: false, voteCount: quorum },
      ]);
      expect(await slashingProposer.getRounds([], blockAfterQuorum)).toEqual([]);
    });

    /** Runs `fn`, and returns its result plus the functions it read in each multicall. */
    const recordReads = async <T>(fn: () => Promise<T>) => {
      const multicall = jest.spyOn(writeClient, 'multicall');
      try {
        const result = await fn();
        const reads = multicall.mock.calls.map(([{ contracts }]) =>
          contracts.map(call => (call as { functionName: string }).functionName),
        );
        return { result, reads };
      } finally {
        multicall.mockRestore();
      }
    };

    it('reads the whole payload of the rounds that slash a validator', async () => {
      const payload = await slashingProposer.getPayload(round);
      const target = payload.actions[0].validator;
      const slashed = payload.actions.map(({ validator }) => validator.toString());
      expect(slashed).toHaveLength(testConfig.slashingRoundSizeInEpochs * 2);
      expect(unique(slashed).length).toBeGreaterThan(1);
      expect(unique(slashed).length).toBeLessThan(slashed.length);

      // More rounds than fit in a request, of which only the first and last have slashes
      const rounds = [round, ...times(9, i => round - BigInt(i % 5) - 1n), round];
      expect(await slashingProposer.getPayloadsTargeting([target], rounds, blockAfterQuorum)).toEqual([
        payload,
        payload,
      ]);
    });

    it('skips rounds whose committees do not include the validators without tallying them', async () => {
      const { result, reads } = await recordReads(() =>
        slashingProposer.getPayloadsTargeting([EthAddress.random()], [round - 1n, round], blockAfterQuorum),
      );
      expect(result).toEqual([]);
      expect(reads).toEqual([['getSlashTargetCommittees', 'getSlashTargetCommittees']]);
    });

    it('skips rounds that do not slash the validators without deriving their payload address', async () => {
      const { result, reads } = await recordReads(() =>
        slashingProposer.getPayloadsTargeting(validatorsAddresses, [round], blockBeforeQuorum),
      );
      expect(result).toEqual([]);
      expect(reads).toEqual([['getSlashTargetCommittees'], ['getTally']]);
    });

    it('reuses the committees it is given and reads the committees of the other rounds', async () => {
      const payload = await slashingProposer.getPayload(round);
      const target = payload.actions[0].validator;
      const { committees } = await slashingProposer.getTally(round);

      const { result, reads } = await recordReads(() =>
        slashingProposer.getPayloadsTargeting([target], [round - 2n, round, round - 1n, round], blockAfterQuorum, {
          committees: new Map([[round, committees]]),
        }),
      );
      expect(result).toEqual([payload, payload]);
      expect(reads.flat().filter(read => read === 'getSlashTargetCommittees')).toHaveLength(2);
    });

    it('reads no committees when it is given all of them', async () => {
      const payload = await slashingProposer.getPayload(round);
      const { committees } = await slashingProposer.getTally(round);

      const { result, reads } = await recordReads(() =>
        slashingProposer.getPayloadsTargeting([payload.actions[0].validator], [round], blockAfterQuorum, {
          committees: new Map([[round, committees]]),
        }),
      );
      expect(result).toEqual([payload]);
      expect(reads).toEqual([['getTally'], ['getPayloadAddress']]);
    });

    it('starts no further reads once aborted, even if a read answers late', async () => {
      const [target] = (await slashingProposer.getPayload(round)).actions;
      const controller = new AbortController();
      const read = writeClient.multicall.bind(writeClient);
      const multicall = jest.spyOn(writeClient, 'multicall').mockImplementation(((args: Parameters<typeof read>[0]) => {
        controller.abort();
        return read(args);
      }) as typeof read);

      try {
        await expect(
          slashingProposer.getPayloadsTargeting([target.validator], [round], blockAfterQuorum, {
            signal: controller.signal,
          }),
        ).rejects.toThrow();
        expect(multicall).toHaveBeenCalledTimes(1);
      } finally {
        multicall.mockRestore();
      }
    });

    it('fails if any of the reads fails', async () => {
      // Voting was not open yet in round 0, so it has no target committees
      await expect(
        slashingProposer.getPayloadsTargeting(validatorsAddresses, [round, 0n], blockAfterQuorum),
      ).rejects.toThrow();
    });

    it('reads which payloads are vetoed', async () => {
      const { address: vetoed } = await slashingProposer.getPayload(round);
      const slasher = (await rollup.getSlasherContract())!;
      const hash = await writeClient.writeContract({
        address: (await rollup.getSlasherAddress()).toString(),
        abi: SlasherAbi,
        functionName: 'vetoPayload',
        args: [vetoed.toString()],
      });
      await writeClient.waitForTransactionReceipt({ hash });

      // The address read while looking for a single validator is the one that was vetoed
      const latest = await getLatestBlockHash();
      const [target] = (await slashingProposer.getPayload(round)).actions;
      const [payload] = await slashingProposer.getPayloadsTargeting([target.validator], [round], latest);
      const addresses = [EthAddress.random(), payload.address];
      expect(await slasher.arePayloadsVetoed(addresses, latest)).toEqual([false, true]);
      expect(await slasher.arePayloadsVetoed(addresses, blockAfterQuorum)).toEqual([false, false]);
      expect(await slasher.arePayloadsVetoed([], blockAfterQuorum)).toEqual([]);
    });

    it('reads attester views', async () => {
      const attesters = [...validatorsAddresses, EthAddress.random()];
      const views = await rollup.getAttesterViews(attesters, await getLatestBlockHash());

      expect(views).toEqual(await Promise.all(attesters.map(attester => rollup.getAttesterView(attester))));
      expect(views.map(view => view.status)).toEqual([
        ...validatorsAddresses.map(() => AttesterStatus.VALIDATING),
        AttesterStatus.NONE,
      ]);
    });
  });
});
