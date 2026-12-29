import { RollupAbi } from '@aztec-foundation/l1-artifacts';

import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { type RollupContract, SUBMIT_PROOF_SELECTORS } from '@aztec-labs/ethereum/contracts';
import { L1TxNotApprovedError, type L1TxUtils, TxUtilsState, createL1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import type { EthCheatCodes } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { retryUntil } from '@aztec-labs/foundation/retry';
import type { TestDateProvider } from '@aztec-labs/foundation/timer';
import { deployProofForwarder } from '@aztec-labs/relay-deployment';
import { TEST_RELEASE, deployRelayForTests } from '@aztec-labs/relay-deployment/test';
import { RELAY_PROOF_FORWARDER_ABI, RELAY_VAULT_ABI } from '@aztec-labs/relay-lib';
import type { ProofRecordingStatus, ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';
import { jest } from '@jest/globals';
import { type MockProxy, mock } from 'jest-mock-extended';
import { formatWithOptions } from 'util';
import {
  type Hex,
  type HttpTransport,
  createPublicClient,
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
import { RollupWithCheckpoints } from './test/rollup_with_checkpoints.js';

/** Code that uses all the gas it gets, and fails. */
const BURN_GAS = '0xfe';
/** Code that returns zero, as a verifier does with a wrong proof. */
const RETURN_FALSE = '0x60206000f3';
/** Code that accepts any call. */
const DO_NOTHING = '0x00';
const CHECKPOINTS = 3;

jest.setTimeout(120_000);

describe('relay proof forwarder', () => {
  let chain: RollupWithCheckpoints;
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
  let snapshot: Hex;
  let startBlock: bigint;
  let prover: EthAddress;
  let sender: EthAddress;
  let l1TxUtils: L1TxUtils;
  let factory: ProverPublisherFactory | undefined;
  /** What the relayer of the node gets to know about its proofs. */
  let recordings: ProofRecordingStatus[];

  const waitFor = (hash: Hex) => chain.waitFor(hash);
  const makeProof = (length = CHECKPOINTS) => chain.makeProof(length, prover);
  const encodeProofOfOthers = (length: number) => chain.encodeProofOfOthers(length);

  const createAccount = (key: Hex) =>
    createL1TxUtils(
      createExtendedL1Client([rpcUrl], key, foundry, 100),
      { dateProvider },
      { checkIntervalMs: 50, stallTimeMs: 100_000, cancelTxOnTimeout: false },
    );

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
    factory.setClaimRecorder({
      recordProof: () => Promise.resolve(),
      countPublished: status => recordings.push(status),
    });
    await factory.start();
  };

  const submit = async ({ length = CHECKPOINTS, deadline }: { length?: number; deadline?: Date } = {}) => {
    const publisher = await factory!.create({ requireAffordableSubmission: true });
    return publisher.submitEpochProof({ ...(await makeProof(length)), deadline });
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

  /** Returns the code of the forwarder, with one of the addresses that it is for replaced. */
  const getCodeFor = async (original: EthAddress, replacement: EthAddress) => {
    const code = await cheatCodes.getBytecode(forwarder);
    const changed = code.replaceAll(original.toString().slice(2), replacement.toString().slice(2));
    expect(changed).not.toEqual(code);
    return changed as Hex;
  };

  const getPending = async () =>
    (await cheatCodes.getTxPoolContents()).filter(({ from }) => EthAddress.fromString(from).equals(sender));

  const waitForPending = () =>
    retryUntil(async () => (await getPending()).length > 0, 'the transaction of the prover', 20, 0.05);

  beforeAll(async () => {
    chain = await RollupWithCheckpoints.start(CHECKPOINTS);
    ({ rpcUrl, cheatCodes, dateProvider, client, rollup, rollupAddress } = chain);
    verifier = await chain.getVerifier();

    const manifest = await deployProofForwarder(
      client,
      await deployRelayForTests(client, { rollup: rollupAddress }),
      TEST_RELEASE,
    );
    vault = manifest.vault;
    executor = manifest.executors[0].address;
    forwarder = manifest.proofForwarder!;
  });

  afterAll(async () => {
    await chain?.stop();
  });

  beforeEach(async () => {
    snapshot = await cheatCodes.rpcCall('evm_snapshot', []);
    startBlock = BigInt(await cheatCodes.blockNumber());
    prover = EthAddress.random();
    recordings = [];
    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    sender = EthAddress.fromString(account.address);
    await cheatCodes.setBalance(sender, parseEther('10'));
    dateProvider.setTime(Number((await client.getBlock()).timestamp) * 1000);
    l1TxUtils = createAccount(key);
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
      expect(recordings).toEqual(['forwarded']);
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
      await expect(result).resolves.toEqual('unknown');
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

    it('sends the proof to the rollup if recording needs more than the account has to replace a private transaction', async () => {
      const { maxFeePerGas, maxPriorityFeePerGas } = await l1TxUtils.getFeesPerGas();
      const feesPerGas = { maxFeePerGas: maxFeePerGas * 4n, maxPriorityFeePerGas: maxPriorityFeePerGas * 4n };
      const replacement = await l1TxUtils.getFeesPerGas({}, false, 1, feesPerGas);
      l1TxUtils.setPrivateTransaction({ nonce: 0, feesPerGas });
      const balance = ((SUBMIT_EPOCH_PROOF_GAS * 13n) / 10n) * replacement.maxFeePerGas;
      await cheatCodes.setBalance(sender, balance);
      const forwardedGas = SUBMIT_EPOCH_PROOF_GAS * 2n;
      const estimateGas = l1TxUtils.estimateGas.bind(l1TxUtils);
      jest
        .spyOn(l1TxUtils, 'estimateGas')
        .mockImplementation(async (...args) =>
          args[1].to === forwarder.toString() ? forwardedGas : await estimateGas(...args),
        );
      expect(balance).toBeGreaterThan(forwardedGas * maxFeePerGas * 2n);
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(rollupAddress);
    });
  });

  describe('of the vault, if nothing else is set', () => {
    it('submits a proof and records it in one transaction', async () => {
      await startFactory({ vault });
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(forwarder);
      await expectRecorded();
    });

    it.each<[string, () => Promise<Hex>]>([
      ['it is not deployed', () => Promise.resolve('0x')],
      ['it is for another rollup', () => getCodeFor(rollupAddress, EthAddress.random())],
      ['it is for another vault', () => getCodeFor(vault, EthAddress.random())],
    ])('sends the proof to the rollup if %s', async (_, getCode) => {
      await cheatCodes.etch(forwarder, await getCode());
      await startFactory({ vault });
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(rollupAddress);
    });

    it('is used for the next proof once it is deployed', async () => {
      const code = await cheatCodes.getBytecode(forwarder);
      await cheatCodes.etch(forwarder, '0x');
      await startFactory({ vault });
      await cheatCodes.etch(forwarder, code);
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(forwarder);
      await expectRecorded();
    });

    it('is used for the next proof once it can be read', async () => {
      const getCode = jest.spyOn(rollup.client, 'getCode').mockRejectedValue(new Error('No connection'));
      try {
        await startFactory({ vault });
      } finally {
        getCode.mockRestore();
      }
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(forwarder);
      await expectRecorded();
    });

    it.each([
      ['the one of the vault', () => ({ vault })],
      ['one that is set', () => ({ vault, forwarder })],
    ])('is not used if an L1 reorg takes it back after it was verified, for %s', async (_, getOptions) => {
      await startFactory(getOptions());
      await cheatCodes.etch(forwarder, '0x');
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(rollupAddress);
    });
  });

  describe('with a proof that only pays if it proves enough', () => {
    let costs: ProofSubmissionCost[];
    let getMinimumNew: (cost: ProofSubmissionCost) => number;

    beforeEach(async () => {
      costs = [];
      getMinimumNew = () => 2;
      await startFactory({ vault });
      await cheatCodes.setAutomine(false, { silent: true });
    });

    const submitDiscretionary = async (length = 3) => {
      const publisher = await factory!.create();
      const discretionary = {
        approveCost: (cost: ProofSubmissionCost) => {
          costs.push(cost);
          return Promise.resolve({ minimumNew: getMinimumNew(cost) });
        },
        isAbandoned: () => false,
      };
      return publisher.submitEpochProof({ ...(await makeProof(length)), kind: 'partial', discretionary });
    };

    /** Puts the proof of another prover before the pending transactions. */
    const proveFirst = async (length: number) => {
      const data = await encodeProofOfOthers(length);
      const fees = { maxPriorityFeePerGas: parseGwei('50'), maxFeePerGas: parseGwei('100') };
      await client.sendTransaction({ to: rollup.address, data, gas: 3_000_000n, ...fees });
    };

    it('publishes it if another proof leaves exactly the minimum', async () => {
      const result = submitDiscretionary();
      await waitForPending();
      await proveFirst(1);
      await cheatCodes.evmMine();
      await expect(result).resolves.toEqual('published');
      await expect(getTarget()).resolves.toEqual(forwarder);
      await expect(getObservation(3)).resolves.not.toEqual([0n, 0]);
    });

    it('fails, and is not sent again, if another proof leaves one checkpoint less', async () => {
      const getError = jest.spyOn(l1TxUtils, 'tryGetErrorFromRevertedTx');
      const result = submitDiscretionary();
      await waitForPending();
      await proveFirst(2);
      await cheatCodes.evmMine();
      await expect(result).resolves.toEqual('failed');
      await expect(getError.mock.results[0].value).resolves.toContain('TooFewNewCheckpoints');
      await expect(getTarget()).resolves.toEqual(forwarder);
      await expect(getPending()).resolves.toEqual([]);
      // Without the verification, which is what costs the most.
      expect((await getReceipt()).gasUsed).toBeLessThan(costs[0].gasLimit / 2n);
    });

    it('sends nothing if others proved too much before', async () => {
      await proveFirst(2);
      await cheatCodes.evmMine();
      await expect(submitDiscretionary()).rejects.toThrow(L1TxNotApprovedError);
      await expect(getSent()).resolves.toEqual([]);
      await expect(getPending()).resolves.toEqual([]);
    });

    it('sends nothing if the forwarder has no such function', async () => {
      const code = await cheatCodes.getBytecode(forwarder);
      await cheatCodes.etch(forwarder, code.replaceAll(SUBMIT_PROOF_SELECTORS[1].slice(2), '00000000') as Hex);
      await expect(submitDiscretionary()).rejects.toThrow(L1TxNotApprovedError);
      await expect(getPending()).resolves.toEqual([]);
    });
  });

  describe('if an L1 reorg takes it back once a proof is on its way', () => {
    const removeOnceSent = async () => {
      await waitForPending();
      await cheatCodes.etch(forwarder, '0x');
      await cheatCodes.evmMine();
    };

    beforeEach(async () => {
      await startFactory({ vault });
      await cheatCodes.setAutomine(false, { silent: true });
    });

    it('sends the proof to the rollup', async () => {
      const result = submit();
      await removeOnceSent();
      await waitForPending();
      await cheatCodes.evmMine();
      await expect(result).resolves.toEqual('published');
      const sent = await getSent();
      expect(sent.map(({ to }) => EthAddress.fromString(to!))).toEqual([forwarder, rollupAddress]);
      await expect(rollup.getProvenCheckpointNumber()).resolves.toEqual(CheckpointNumber(CHECKPOINTS));
    });

    it('does not send a discretionary proof again', async () => {
      const publisher = await factory!.create();
      const discretionary = { approveCost: () => Promise.resolve({ minimumNew: 1 }), isAbandoned: () => false };
      const result = publisher.submitEpochProof({ ...(await makeProof()), discretionary });
      await removeOnceSent();
      await expect(result).resolves.toEqual('failed');
      await expect(getSent()).resolves.toHaveLength(1);
      await expect(getPending()).resolves.toEqual([]);
    });
  });

  describe('when the vault does not know about a proof', () => {
    /** Checks that neither more L1 blocks nor a restart make the prover send anything else. */
    const expectNothingElseSent = async () => {
      const { epochNumber, ...proof } = await makeProof();
      for (let i = 0; i < 3; i++) {
        await cheatCodes.evmMine();
        await factory!.stop();
        await startFactory({ vault });
        const publisher = await factory!.create();
        await expect(publisher.submitEpochProof({ epochNumber, ...proof })).resolves.toEqual('already-submitted');
      }
      await expect(getSent()).resolves.toHaveLength(1);
      await expect(getPending()).resolves.toEqual([]);
      await expect(getObservation(1)).resolves.toEqual([0n, 0]);
    };

    it('keeps the proof and sends nothing else if the vault failed to record it', async () => {
      const code = await cheatCodes.getBytecode(vault);
      await startFactory({ vault });
      await cheatCodes.etch(vault, BURN_GAS);
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(forwarder);
      await expect(isMarkedNotRecorded()).resolves.toBe(true);
      await cheatCodes.etch(vault, code);
      await expectNothingElseSent();
      expect(recordings).toEqual(['failed']);
    });

    it('keeps the proof and sends nothing else if it went straight to the rollup', async () => {
      await startFactory({ target: rollupAddress, vault });
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(rollupAddress);
      await expectNothingElseSent();
      expect(recordings).toEqual(['bypassed']);
    });
  });

  describe('for discretionary proofs', () => {
    /** Starts the factory with two accounts that can pay for some gas each. */
    const startWithTwo = async (gas: bigint, options: { vault?: EthAddress }) => {
      const spare = createAccount(generatePrivateKey());
      const { maxFeePerGas } = await l1TxUtils.getFeesPerGas();
      for (const account of [spare, l1TxUtils]) {
        await cheatCodes.setBalance(account.getSenderAddress(), gas * maxFeePerGas);
      }
      await startFactory({ ...options, others: [spare] });
    };

    it('says whether they would be recorded', async () => {
      const spareGas = SUBMIT_EPOCH_PROOF_GAS * 2n;
      await startWithTwo(spareGas, { vault });
      await expect(factory!.estimateSpareCost()).resolves.toMatchObject({ recordsProof: true });
      await factory!.stop();
      await startWithTwo(spareGas, {});
      await expect(factory!.estimateSpareCost()).resolves.toMatchObject({ recordsProof: false });
    });

    it('has no account for them if they can only be sent straight to the rollup', async () => {
      await startWithTwo((SUBMIT_EPOCH_PROOF_GAS * 11n) / 10n, { vault });
      await expect(factory!.estimateSpareCost()).resolves.toBeUndefined();
      await expect(factory!.tryCreateSpare()).resolves.toBeUndefined();
      await expect(submit()).resolves.toEqual('published');
      await expect(rollup.getProvenCheckpointNumber()).resolves.toEqual(CheckpointNumber(CHECKPOINTS));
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
      const expected = { address: forwarder, isConfigured: true, rollup: rollupAddress };
      const checker = new RelayProofForwarderChecker(unreachable, expected, log);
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
      expect(getErrors()).toContain('estimating its gas through the forwarder');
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

    it('says that a proof was not recorded, also if the statistics of its transaction cannot be read', async () => {
      await startFactory({ forwarder, vault });
      await cheatCodes.etch(vault, BURN_GAS);
      const publisher = await makePublisher();
      jest.spyOn(l1TxUtils, 'getTransactionStats').mockRejectedValue(new Error('Not found'));
      await expect(publisher.submitEpochProof(await makeProof())).resolves.toEqual('published');
      expect(format(log.warn.mock.calls)).toContain('the relay vault did not record it');
    });
  });

  describe('with other configurations', () => {
    /** Puts a forwarder at another address, with one of the addresses that it is for replaced. */
    const makeForwarderFor = async (original: EthAddress, replacement: EthAddress) => {
      const copy = EthAddress.random();
      await cheatCodes.etch(copy, await getCodeFor(original, replacement));
      return copy;
    };

    it('sends the proof to the rollup if there is no vault', async () => {
      await startFactory({});
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(rollupAddress);
    });

    it('sends the proof to the rollup if that is the submission target, also with a vault', async () => {
      await startFactory({ target: rollupAddress, vault });
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(rollupAddress);
    });

    it('uses the forwarder that is set instead of the one of the vault', async () => {
      const copy = EthAddress.random();
      await cheatCodes.etch(copy, await cheatCodes.getBytecode(forwarder));
      await startFactory({ forwarder: copy, vault });
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(copy);
      await expectRecorded();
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

    it('sends the proof to the rollup after a submission target that did not submit it', async () => {
      const target = EthAddress.random();
      await cheatCodes.etch(target, DO_NOTHING);
      await startFactory({ target, forwarder, vault });
      await expect(submit()).resolves.toEqual('published');
      const sent = await getSent();
      expect(sent.map(({ to }) => EthAddress.fromString(to!))).toEqual([target, rollupAddress]);
      await expect(rollup.getProvenCheckpointNumber()).resolves.toEqual(CheckpointNumber(CHECKPOINTS));
    });

    it('sends the proof through a submission target that submits it', async () => {
      const target = EthAddress.random();
      await cheatCodes.etch(target, await cheatCodes.getBytecode(forwarder));
      await startFactory({ target });
      await expect(submit()).resolves.toEqual('published');
      await expectPublished(target);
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
