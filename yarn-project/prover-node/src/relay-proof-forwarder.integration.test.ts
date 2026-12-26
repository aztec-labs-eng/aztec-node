import { RollupAbi } from '@aztec-foundation/l1-artifacts';

import {
  BatchedBlobAccumulator,
  Blob,
  computeBlobsHashFromBlobs,
  getBlobsPerL1Block,
  getEthBlobEvaluationInputs,
  getPrefixedEthBlobCommitments,
} from '@aztec-labs/blob-lib';
import { MAX_CHECKPOINTS_PER_EPOCH } from '@aztec-labs/constants';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { type L1TxUtils, TxUtilsState, createL1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import { type Anvil, EthCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { makeTuple } from '@aztec-labs/foundation/array';
import { CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { TestDateProvider } from '@aztec-labs/foundation/timer';
import {
  RelayDeployerAbi,
  RelayDeployerBytecode,
  RelayProofForwarderAbi,
  RelayProofForwarderBytecode,
} from '@aztec-labs/l1-contracts.js';
import { RELAY_PROOF_FORWARDER_ABI, RELAY_VAULT_ABI, computeRelayContractAddresses } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { CommitteeAttestationsAndSigners, Signature } from '@aztec-labs/stdlib/block';
import { GasFees } from '@aztec-labs/stdlib/gas';
import { Proof } from '@aztec-labs/stdlib/proofs';
import { CheckpointHeader, EpochConstantData, FeeRecipient, RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';
import { jest } from '@jest/globals';
import { type MockProxy, mock } from 'jest-mock-extended';
import { formatWithOptions } from 'util';
import {
  type Hex,
  type HttpTransport,
  createPublicClient,
  encodeFunctionData,
  fallback,
  getAbiItem,
  http,
  parseEther,
  parseEventLogs,
  parseGwei,
  toFunctionSelector,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { getProverNodeConfigFromEnv } from './config.js';
import { SUBMIT_EPOCH_PROOF_GAS } from './gas_constants.js';
import { ProverPublisherFactory } from './prover-publisher-factory.js';
import { RelayProofForwarderChecker } from './relay-proof-forwarder.js';

const DEPLOYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
/** Code that uses all the gas it gets, and fails. */
const BURN_GAS = '0xfe';
/** Code that returns zero, as a verifier does with a wrong proof. */
const RETURN_FALSE = '0x60206000f3';
/** Code that accepts any call. */
const DO_NOTHING = '0x00';
const CHECKPOINTS = 3;

jest.setTimeout(120_000);

// Uses a real rollup on anvil, with checkpoints that have empty blobs, and a verifier that accepts any proof.
describe('relay proof forwarder', () => {
  const logger = createLogger('prover-node:test:relay-proof-forwarder');

  let anvil: Anvil;
  let rpcUrl: string;
  let cheatCodes: EthCheatCodes;
  let dateProvider: TestDateProvider;
  /** Client of the account that deployed the contracts. */
  let client: ExtendedViemWalletClient;
  let rollup: RollupContract;
  let rollupAddress: EthAddress;
  let vault: EthAddress;
  let executor: EthAddress;
  let forwarder: EthAddress;
  let verifier: EthAddress;
  let constants: EpochConstantData;

  const headers: CheckpointHeader[] = [];
  /** The root after each checkpoint, starting with the one of genesis. */
  const archives: Fr[] = [];
  const blobFields: Fr[][] = [];
  const attestations = CommitteeAttestationsAndSigners.packAttestations([]);

  let snapshot: Hex;
  let startBlock: bigint;
  let prover: EthAddress;
  let sender: EthAddress;
  let l1TxUtils: L1TxUtils;
  let factory: ProverPublisherFactory | undefined;

  const waitFor = async (hash: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toEqual('success');
    return receipt;
  };

  const propose = async (slot: SlotNumber) => {
    const timestamp = await rollup.getTimestampForSlot(slot);
    await cheatCodes.warp(Number(timestamp), { silent: true });
    const fields = [new Fr(headers.length + 1)];
    const blobs = await getBlobsPerL1Block(fields);
    const header = CheckpointHeader.empty({
      lastArchiveRoot: archives.at(-1)!,
      blobsHash: computeBlobsHashFromBlobs(blobs),
      epochOutHash: Fr.random(),
      slotNumber: slot,
      timestamp,
      coinbase: EthAddress.random(),
      gasFees: new GasFees(0, await rollup.getManaMinFeeAt(timestamp, true)),
    });
    const archive = Fr.random();
    const data = encodeFunctionData({
      abi: RollupAbi,
      functionName: 'propose',
      args: [
        {
          archive: archive.toString(),
          oracleInput: { feeAssetPriceModifier: 0n },
          header: header.toViem(),
          bucketHint: 0n,
        },
        attestations,
        [],
        Signature.empty().toViemSignature(),
        getPrefixedEthBlobCommitments(blobs),
      ],
    });
    const hash = await client.sendTransaction({
      to: rollup.address,
      data,
      blobs: blobs.map(blob => blob.data),
      kzg: Blob.getViemKzgInstance(),
      maxFeePerBlobGas: parseGwei('10'),
    });
    await waitFor(hash);
    headers.push(header);
    archives.push(archive);
    blobFields.push(fields);
  };

  /** Makes the arguments of a proof of the first checkpoints. */
  const makeProof = async (length = CHECKPOINTS, proverId = prover) => {
    const batchedBlobInputs = await BatchedBlobAccumulator.batch(blobFields.slice(0, length));
    const proven = headers.slice(0, length);
    const publicInputs = new RootRollupPublicInputs(
      archives[0],
      archives[length],
      proven.at(-1)!.epochOutHash,
      Fr.ZERO,
      Fr.ZERO,
      makeTuple(MAX_CHECKPOINTS_PER_EPOCH, i => proven[i]?.hash() ?? Fr.ZERO),
      makeTuple(MAX_CHECKPOINTS_PER_EPOCH, i =>
        proven[i] ? new FeeRecipient(proven[i].coinbase, proven[i].accumulatedFees) : FeeRecipient.empty(),
      ),
      EpochConstantData.from({ ...constants, proverId: proverId.toField() }),
      batchedBlobInputs.toFinalBlobAccumulator(),
    );
    return {
      epochNumber: EpochNumber(0),
      fromCheckpoint: CheckpointNumber(1),
      toCheckpoint: CheckpointNumber(length),
      publicInputs,
      proof: Proof.empty(),
      batchedBlobInputs,
      attestations,
      headers: proven,
      kind: 'partial' as const,
    };
  };

  /** Starts a factory as the node does. */
  const startFactory = async (options: {
    forwarder?: EthAddress;
    target?: EthAddress;
    vault?: EthAddress;
    others?: L1TxUtils[];
  }) => {
    factory = new ProverPublisherFactory(getProverNodeConfigFromEnv(), {
      rollupContract: rollup,
      publisherManager: new PublisherManager([l1TxUtils, ...(options.others ?? [])], {
        publisherAllowInvalidStates: true,
      }),
      proofSubmissionTarget: options.target,
      relayProofForwarder: options.forwarder,
      relayVault: options.vault,
    });
    await factory.start();
  };

  const submit = async ({ length = CHECKPOINTS, deadline }: { length?: number; deadline?: Date } = {}) => {
    const publisher = await factory!.create({ requireAffordableSubmission: true });
    return publisher.submitEpochProof({ ...(await makeProof(length)), deadline });
  };

  /** Returns the data to submit a proof of another prover, which nobody records. */
  const encodeProofOfOthers = async (length: number) => {
    const { publicInputs, batchedBlobInputs, headers } = await makeProof(length, EthAddress.random());
    return encodeFunctionData({
      abi: RollupAbi,
      functionName: 'submitEpochRootProof',
      args: [
        {
          start: 1n,
          end: BigInt(length),
          args: {
            previousArchive: publicInputs.previousArchiveRoot.toString(),
            endArchive: publicInputs.endArchiveRoot.toString(),
            outHash: publicInputs.outHash.toString(),
            previousInboxRollingHash: Fr.ZERO.toString(),
            endInboxRollingHash: Fr.ZERO.toString(),
            proverId: EthAddress.fromField(publicInputs.constants.proverId).toString(),
          },
          provenCheckpointFees: [],
          headers: headers.map(header => header.toViem()),
          attestations,
          blobInputs: getEthBlobEvaluationInputs(batchedBlobInputs),
          proof: '0x',
        },
      ],
    });
  };

  /** Returns the transactions that the prover sent, in order. */
  const getSent = async () => {
    const latest = BigInt(await cheatCodes.blockNumber());
    const sent = [];
    for (let blockNumber = startBlock + 1n; blockNumber <= latest; blockNumber++) {
      const block = await client.getBlock({ blockNumber, includeTransactions: true });
      sent.push(...block.transactions.filter(tx => EthAddress.fromString(tx.from).equals(sender)));
    }
    return sent;
  };

  const getTarget = async () => {
    const sent = await getSent();
    expect(sent).toHaveLength(1);
    return EthAddress.fromString(sent[0].to!);
  };

  const getReceipt = async () => {
    const [{ hash }] = await getSent();
    return client.getTransactionReceipt({ hash });
  };

  const isMarkedNotRecorded = async () =>
    parseEventLogs({
      abi: RELAY_PROOF_FORWARDER_ABI,
      eventName: 'ProofNotRecorded',
      logs: (await getReceipt()).logs,
    }).length > 0;

  /** Returns the checkpoint, and when the vault saw that it was proven. Both are zero if it did not. */
  const getObservation = (checkpoint: number) =>
    client.readContract({
      address: vault.toString(),
      abi: RELAY_VAULT_ABI,
      functionName: 'getProofObservation',
      args: [0n, BigInt(checkpoint - 1)],
    });

  const getPending = async () =>
    (await cheatCodes.getTxPoolContents()).filter(({ from }) => EthAddress.fromString(from).equals(sender));

  const waitForPending = () =>
    retryUntil(async () => (await getPending()).length > 0, 'the transaction of the prover', 20, 0.05);

  beforeAll(async () => {
    ({ anvil, rpcUrl } = await startAnvil({ port: 0 }));
    dateProvider = new TestDateProvider();
    cheatCodes = new EthCheatCodes([rpcUrl], dateProvider);
    const vkTreeRoot = Fr.random();
    const protocolContractsHash = Fr.random();
    const genesisArchiveRoot = Fr.random();
    const { l1ContractAddresses, rollupVersion } = await deployAztecL1Contracts(rpcUrl, DEPLOYER_KEY, foundry.id, {
      ...DefaultL1ContractsConfig,
      aztecTargetCommitteeSize: 0,
      slasherEnabled: false,
      vkTreeRoot,
      protocolContractsHash,
      genesisArchiveRoot,
      realVerifier: false,
    });
    constants = new EpochConstantData(
      new Fr(foundry.id),
      new Fr(rollupVersion),
      vkTreeRoot,
      protocolContractsHash,
      Fr.ZERO,
    );
    archives.push(genesisArchiveRoot);
    rollupAddress = l1ContractAddresses.rollupAddress;
    client = createExtendedL1Client([rpcUrl], DEPLOYER_KEY, foundry, 100);
    rollup = new RollupContract(client, rollupAddress);
    verifier = EthAddress.fromString(
      await client.readContract({ address: rollup.address, abi: RollupAbi, functionName: 'getEpochProofVerifier' }),
    );

    const deployer = client.account.address;
    const nonce = await client.getTransactionCount({ address: deployer });
    ({ vault, executor } = computeRelayContractAddresses(EthAddress.fromString(deployer), nonce));
    await waitFor(
      await client.deployContract({
        abi: RelayDeployerAbi,
        bytecode: RelayDeployerBytecode,
        args: [rollup.address, AztecAddress.fromNumberUnsafe(3).toString(), deployer, vault.toString()],
      }),
    );
    const { contractAddress } = await waitFor(
      await client.deployContract({
        abi: RelayProofForwarderAbi,
        bytecode: RelayProofForwarderBytecode,
        args: [vault.toString()],
      }),
    );
    forwarder = EthAddress.fromString(contractAddress!);

    const slot = await rollup.getSlotNumber();
    for (let i = 1; i <= CHECKPOINTS; i++) {
      await propose(SlotNumber(slot + i));
    }
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  beforeEach(async () => {
    snapshot = await cheatCodes.rpcCall('evm_snapshot', []);
    startBlock = BigInt(await cheatCodes.blockNumber());
    prover = EthAddress.random();
    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    sender = EthAddress.fromString(account.address);
    await cheatCodes.setBalance(sender, parseEther('10'));
    dateProvider.setTime(Number((await client.getBlock()).timestamp) * 1000);
    l1TxUtils = createL1TxUtils(
      createExtendedL1Client([rpcUrl], key, foundry, 100),
      { dateProvider },
      {
        checkIntervalMs: 50,
        stallTimeMs: 100_000,
        cancelTxOnTimeout: false,
      },
    );
  });

  afterEach(async () => {
    await factory?.stop();
    factory = undefined;
    await cheatCodes.setAutomine(true, { silent: true });
    await cheatCodes.rpcCall('evm_revert', [snapshot]);
  });

  const expectPublished = async (target: EthAddress) => {
    await expect(getTarget()).resolves.toEqual(target);
    await expect(rollup.getProvenCheckpointNumber()).resolves.toEqual(CheckpointNumber(CHECKPOINTS));
  };

  /** Checks that the vault saw all checkpoints proven in the block that has the proof. */
  const expectRecorded = async () => {
    const { blockNumber } = await getReceipt();
    const { timestamp } = await client.getBlock({ blockNumber });
    for (let checkpoint = 1; checkpoint <= CHECKPOINTS; checkpoint++) {
      await expect(getObservation(checkpoint)).resolves.toEqual([BigInt(checkpoint), Number(timestamp)]);
    }
  };

  describe('that works', () => {
    beforeEach(() => startFactory({ forwarder, vault }));

    it('submits a proof and records it in one transaction', async () => {
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(forwarder);
      await expectRecorded();
      await expect(isMarkedNotRecorded()).resolves.toBe(false);
      await expect(rollup.getHasSubmittedProof(EpochNumber(0), CHECKPOINTS, prover)).resolves.toBe(true);
    });

    it('records what an earlier proof proved too', async () => {
      await waitFor(await client.sendTransaction({ to: rollup.address, data: await encodeProofOfOthers(2) }));
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(forwarder);
      await expectRecorded();
    });

    it('records the proven tip if a longer proof lands first in the same block', async () => {
      const longer = await encodeProofOfOthers(CHECKPOINTS);
      await cheatCodes.setAutomine(false, { silent: true });
      const result = submit({ length: 1 });
      await waitForPending();
      await client.sendTransaction({
        to: rollup.address,
        data: longer,
        gas: 3_000_000n,
        maxPriorityFeePerGas: parseGwei('50'),
        maxFeePerGas: parseGwei('100'),
      });
      await cheatCodes.evmMine();
      await expect(result).resolves.toEqual('published');
      await expectPublished(forwarder);
      await expect(rollup.getHasSubmittedProof(EpochNumber(0), 1, prover)).resolves.toBe(true);
      await expectRecorded();
    });

    it('keeps the proof, and does not send it again, if the vault fails', async () => {
      await cheatCodes.etch(vault, BURN_GAS);
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(forwarder);
      await expect(isMarkedNotRecorded()).resolves.toBe(true);
      await expect(getPending()).resolves.toEqual([]);
    });

    it('sends the proof to the rollup if the forwarder does not work', async () => {
      await cheatCodes.etch(forwarder, BURN_GAS);
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(rollupAddress);
    });

    it('does not send a proof that the rollup rejects', async () => {
      await cheatCodes.etch(verifier, RETURN_FALSE);
      await expect(submit()).resolves.toEqual('failed');
      await expect(getSent()).resolves.toEqual([]);
    });

    it('finds the error of the rollup if it rejects a proof once it is sent', async () => {
      const getError = jest.spyOn(l1TxUtils, 'tryGetErrorFromRevertedTx');
      await cheatCodes.setAutomine(false, { silent: true });
      const result = submit();
      await waitForPending();
      await cheatCodes.etch(verifier, RETURN_FALSE);
      await cheatCodes.evmMine();
      await expect(result).resolves.toEqual('failed');
      await expect(getTarget()).resolves.toEqual(forwarder);
      await expect(getError.mock.results[0].value).resolves.toContain('Rollup__InvalidProof');
      await expect(getObservation(1)).resolves.toEqual([0n, 0]);
    });

    it('sends nothing else after a timeout', async () => {
      await cheatCodes.setAutomine(false, { silent: true });
      const { timestamp } = await client.getBlock();
      const result = submit({ deadline: new Date(Number(timestamp + 5n) * 1000) });
      await waitForPending();
      await cheatCodes.setBlockGasLimit(30_000n);
      await cheatCodes.setNextBlockTimestamp(Number(timestamp) + 60);
      await cheatCodes.evmMine();
      await expect(result).resolves.toEqual('failed');
      await expect(getPending()).resolves.toHaveLength(1);
      await expect(getSent()).resolves.toEqual([]);

      await cheatCodes.setBlockGasLimit(30_000_000n);
      await cheatCodes.evmMine();
      await cheatCodes.evmMine();
      await expectPublished(forwarder);
      await expectRecorded();
      await expect(getPending()).resolves.toEqual([]);
    });

    it('sends the proof to the rollup if the account cannot afford the gas that recording needs', async () => {
      const { maxFeePerGas } = await l1TxUtils.getFeesPerGas();
      await cheatCodes.setBalance(sender, SUBMIT_EPOCH_PROOF_GAS * 2n * maxFeePerGas);
      const estimateGas = l1TxUtils.estimateGas.bind(l1TxUtils);
      jest.spyOn(l1TxUtils, 'estimateGas').mockImplementation(async (...args) => {
        const isForwarded = args[1].to === forwarder.toString();
        return isForwarded ? SUBMIT_EPOCH_PROOF_GAS * 2n + 1n : await estimateGas(...args);
      });
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(rollupAddress);
    });
  });

  it('does not record a proof with a busy account if an idle one can send it', async () => {
    const { maxFeePerGas } = await l1TxUtils.getFeesPerGas();
    await cheatCodes.setBalance(sender, (SUBMIT_EPOCH_PROOF_GAS + 100_000n) * maxFeePerGas);
    const busy = createL1TxUtils(createExtendedL1Client([rpcUrl], generatePrivateKey(), foundry, 100), {
      dateProvider,
    });
    await cheatCodes.setBalance(busy.getSenderAddress(), parseEther('10'));
    await startFactory({ forwarder, vault, others: [busy] });
    jest.spyOn(busy, 'state', 'get').mockReturnValue(TxUtilsState.SENT);
    await expect(submit()).resolves.toEqual('published');
    await expect(getSent()).resolves.toHaveLength(1);
  });

  describe('what it logs', () => {
    /** URL that nothing listens on, with a key as RPC providers have it. */
    const urlWithKey = 'http://127.0.0.1:1/v2/SECRETKEY';
    let log: MockProxy<Logger>;

    beforeEach(() => {
      log = mock<Logger>();
    });

    const format = (calls: unknown) => formatWithOptions({ depth: Infinity, maxStringLength: Infinity }, calls);

    const getErrors = () => format(log.error.mock.calls);

    const getAll = () =>
      format(
        [log.fatal, log.error, log.warn, log.info, log.verbose, log.debug, log.trace].map(({ mock }) => mock.calls),
      );

    /** Makes a publisher that logs to the mock. */
    const makePublisher = async () => {
      const publisher = await factory!.create();
      Reflect.set(publisher, 'log', log);
      return publisher;
    };

    it('does not have the URL of an L1 node that the forwarder cannot be read from', async () => {
      const transports: HttpTransport[] = [http(urlWithKey, { retryCount: 0 })];
      const unreachable = createPublicClient({ chain: foundry, transport: fallback(transports) });
      const checker = new RelayProofForwarderChecker(unreachable, forwarder, { rollup: rollupAddress }, log);
      await checker.check();
      expect(getErrors()).toContain('it could not be read');
      expect(getAll()).not.toContain('SECRETKEY');
    });

    it('does not have the URL of an L1 node that fails to estimate a proof, or the proof', async () => {
      const unreachable = createL1TxUtils(createExtendedL1Client([urlWithKey], generatePrivateKey(), foundry, 100), {
        dateProvider,
      });
      await startFactory({ forwarder, vault });
      const publisher = await makePublisher();
      jest.spyOn(l1TxUtils, 'estimateGas').mockImplementation((...args) => unreachable.estimateGas(...args));
      await expect(publisher.analyzeEpochProofSubmission(await makeProof())).rejects.toThrow('Estimate Gas Arguments');
      expect(getErrors()).toContain('Not using the relay proof forwarder');
      expect(getAll()).not.toContain('SECRETKEY');
      expect(getAll()).not.toContain(toFunctionSelector(getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' })));
    });

    it('has the name of the error of the rollup', async () => {
      await cheatCodes.etch(verifier, RETURN_FALSE);
      await startFactory({ forwarder, vault });
      const publisher = await makePublisher();
      await expect(publisher.analyzeEpochProofSubmission(await makeProof())).rejects.toThrow();
      expect(getErrors()).toContain('Rollup__InvalidProof');
      expect(getAll()).not.toContain(toFunctionSelector(getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' })));
    });
  });

  describe('with other configurations', () => {
    /** Copies the forwarder to another address, with one of the addresses that it is for replaced. */
    const makeForwarderFor = async (original: EthAddress, replacement: EthAddress) => {
      const copy = EthAddress.random();
      const code = await cheatCodes.getBytecode(forwarder);
      const changed = code.replaceAll(original.toString().slice(2), replacement.toString().slice(2));
      expect(changed).not.toEqual(code);
      await cheatCodes.etch(copy, changed as Hex);
      return copy;
    };

    it('sends the proof to the rollup if there is no forwarder', async () => {
      await startFactory({ vault });
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(rollupAddress);
    });

    it('uses the forwarder if the node does not know the vault', async () => {
      await startFactory({ forwarder });
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(forwarder);
      await expectRecorded();
    });

    it.each<[string, () => EthAddress | Promise<EthAddress>]>([
      ['there is no contract', () => EthAddress.random()],
      ['the contract is something else', () => verifier],
      ['it is the executor of the same vault', () => executor],
      ['it is for another rollup', () => makeForwarderFor(rollupAddress, EthAddress.random())],
      ['it is for another vault', () => makeForwarderFor(vault, EthAddress.random())],
    ])('sends the proof to the rollup if %s', async (_, getForwarder) => {
      await startFactory({ forwarder: await getForwarder(), vault });
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(rollupAddress);
    });

    it('sends the proof to the rollup if L1 could not be read to check the forwarder', async () => {
      const getCode = jest.spyOn(rollup.client, 'getCode').mockRejectedValue(new Error('No connection'));
      try {
        await startFactory({ forwarder, vault });
        await expect(submit()).resolves.toEqual('published');
      } finally {
        getCode.mockRestore();
      }
      await expectPublished(rollupAddress);
    });

    it.each<[string, () => EthAddress]>([
      ['an address without a contract', () => EthAddress.random()],
      ['the executor of the same vault', () => executor],
    ])('does not accept %s as a forwarder', async (_, getAddress) => {
      const expected = { rollup: rollupAddress, vault };
      const checker = new RelayProofForwarderChecker(rollup.client, getAddress(), expected, logger);
      await checker.check();
      expect(checker.getVerified()).toBeUndefined();
    });

    it('uses a forwarder that is deployed after the node starts', async () => {
      const later = EthAddress.random();
      const checker = new RelayProofForwarderChecker(rollup.client, later, { rollup: rollupAddress, vault }, logger);
      await checker.check();
      expect(checker.getVerified()).toBeUndefined();
      await cheatCodes.etch(later, await cheatCodes.getBytecode(forwarder));
      await checker.check();
      expect(checker.getVerified()).toEqual(later);
    });

    it('sends the proof to the submission target if there is one, whatever it does', async () => {
      const target = EthAddress.random();
      await cheatCodes.etch(target, DO_NOTHING);
      await startFactory({ target, forwarder, vault });
      await expect(submit()).resolves.toEqual('published');
      await expect(getTarget()).resolves.toEqual(target);
    });

    it('does not send the proof anywhere else if the submission target rejects it', async () => {
      const target = EthAddress.random();
      await cheatCodes.etch(target, BURN_GAS);
      await startFactory({ target, forwarder, vault });
      await expect(submit()).resolves.toEqual('failed');
      await expect(getSent()).resolves.toEqual([]);
    });
  });
});
