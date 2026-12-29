import { getPublicClient } from '@aztec-labs/ethereum/client';
import { OutboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import type { IL1AttemptStore, L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { type RecordingRpcServer, describeWithAnvil, startRecordingRpcServer } from '@aztec-labs/ethereum/test';
import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { SecretValue } from '@aztec-labs/foundation/config';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { RelayTargetMockAbi, RelayTargetMockBytecode, RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import { type EthPrivateKey, KeystoreManager } from '@aztec-labs/node-keystore';
import { createL1AttemptStore, createRelayerL1TxStore } from '@aztec-labs/node-lib/factories';
import {
  MAX_OUTER_GAS_LIMIT,
  type RelayTerms,
  buildRelayCall,
  computeMaxTotalGasLimit,
  encodeExecuteCalldata,
  encodeSettle,
  toOutboxWitness,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { BlockHash, GENESIS_CHECKPOINT_HEADER_HASH, L2Block } from '@aztec-labs/stdlib/block';
import { Attributes } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  type Hex,
  type TransactionSerializedEIP1559,
  bytesToHex,
  decodeFunctionData,
  encodeFunctionData,
  keccak256,
  numberToHex,
  parseEventLogs,
  parseGwei,
  parseTransaction,
  toFunctionSelector,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';

import { AccountClaims } from './account-claims.js';
import { BaseFeeHistory } from './base-fee-history.js';
import { aztecToWei } from './call-price.js';
import { createScreening } from './factory.js';
import { CanonicalL1State } from './l1-state.js';
import { MessageWitnessFinder } from './message-witnesses.js';
import { RelayerInfoMetrics, SettlementMetrics } from './metrics.js';
import { RelayPublisherPool } from './publisher-pool.js';
import { MempoolTransport } from './relay-transport.js';
import { type ExecutionHistory, RequestReservations } from './request-reservations.js';
import {
  type CapturedRequest,
  type IncompleteBlock,
  RelayRequestStore,
  openRelayRequestDatabase,
} from './request-store.js';
import type { RelayScreeningConfig } from './screening-config.js';
import type { RelaySettlementConfig } from './settlement-config.js';
import { SettlementTracker } from './settlement-tracker.js';
import { SettlementWorker, type SettlementWorkerDeps } from './settlement-worker.js';
import { ANY_BASE_FEE } from './test/base_fees.js';
import { FakeScreeningService } from './test/fake_screening_service.js';
import { TestL2Chain } from './test/l2_chain.js';
import { deployRecordingForwarder, encodeProofSubmission } from './test/proof_forwarder.js';
import { type RelayL1, getTokens, setVaultFunds, startRelayL1 } from './test/relay_l1.js';
import { makeCapturedRequest, makeExecutionPayload, makeRelayCore } from './test/requests.js';
import { VaultSender } from './vault-sender.js';
import { getVaultAction } from './work-keys.js';

const MNEMONIC = 'test test test test test test test test test test test junk';
const SLOT_S = 12;
const HOUR_S = 3600;
const DAY_S = 24 * HOUR_S;
const WEEK_S = 7 * DAY_S;
const AZTEC = 10n ** 18n;

/** What a restart replaces. */
type Stack = {
  database: AztecAsyncKVStore;
  store: RelayRequestStore;
  pool: RelayPublisherPool;
  worker: SettlementWorker;
  stop: () => Promise<void>;
};

describeWithAnvil('settlement of relay requests by the relayer', () => {
  jest.setTimeout(120_000);

  const log = createLogger('relayer:test:settlement');
  const genesisHash = BlockHash.random();
  const keys = [2, 3].map(addressIndex =>
    bytesToHex(mnemonicToAccount(MNEMONIC, { addressIndex }).getHdKey().privateKey!),
  ) as EthPrivateKey[];
  const payee = EthAddress.fromNumber(0xfee);
  const prover = EthAddress.fromNumber(0xabc);
  const accounts = keys.map(key => EthAddress.fromString(privateKeyToAccount(key).address));
  const dateProvider = new ManualDateProvider();

  let l1: RelayL1;
  let rollup: RollupContract;
  let target: EthAddress;
  let snapshot: Hex;
  let rpc: RecordingRpcServer;
  let dataDirectory: string;
  let chain: TestL2Chain;
  let metrics: InMemoryMetrics;
  let options: RelaySettlementConfig & {
    accounts: number;
    payee: EthAddress;
    maxRequests: number;
    /** Most that the node pays per gas for any transaction. */
    maxGwei?: number;
    maxBatchItems?: number;
    screening?: RelayScreeningConfig;
    /** Any base fee is low by default. If it is not set, the worker asks L1 for the history. */
    baseFees?: SettlementWorkerDeps['baseFees'];
  };
  let stack: Stack;
  /** The L2 blocks with their requests, as the node has them. */
  let blocks: { block: L2Block; request: CapturedRequest }[];

  /** All that was signed, even if it was not sent. */
  let recorded: Map<Hex, L1Attempt>;
  /** What the journal says about executions, on top of what it has. */
  let histories: Map<string, ExecutionHistory>;
  let isExecutionWaiting: boolean;
  /** Accounts that executions have to use again. */
  let heldAccounts: EthAddress[];
  /** Says which requests to the RPC fail. */
  let isFailing: (request: { method: string; params: unknown[] }) => boolean;
  /** Whether the node still has the L2 blocks. */
  let hasOldBlocks: boolean;
  /** L2 blocks that the node has, but cannot read. */
  let brokenBlocks: number[];
  /** Whether the transactions that the relayer sends get lost. */
  let dropsTransactions: boolean;
  /** Says which calls to the vault fail with less gas than the first simulation gives them. */
  let failsWithFinalGas: ((data: Hex) => boolean) | undefined;
  /** Runs before each simulation. */
  let onSimulate: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    l1 = await startRelayL1({ dateProvider });
    rollup = new RollupContract(l1.publicClient, l1.contracts.rollup);
    const hash = await l1.client.deployContract({ abi: RelayTargetMockAbi, bytecode: RelayTargetMockBytecode });
    const { contractAddress } = await l1.client.waitForTransactionReceipt({ hash });
    target = EthAddress.fromString(contractAddress!);
    await setVaultFunds(l1, 1_000_000n * AZTEC);
    await l1.cheatCodes.setAutomine(false);
    await l1.cheatCodes.mine(3);
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  afterAll(async () => {
    await l1?.anvil.stop();
  });

  beforeEach(async () => {
    dateProvider.setTime((await getL1Time()) * 1000);
    rpc = await startRecordingRpcServer({ forwardTo: l1.rpcUrl, answer });
    dataDirectory = await mkdtemp(join(tmpdir(), 'relay-settlement-test-'));
    chain = new TestL2Chain(new OutboxContract(l1.publicClient, l1.contracts.outbox));
    metrics = new InMemoryMetrics();
    options = {
      accounts: 1,
      payee,
      maxGasPrice: parseGwei('100'),
      maxAgeS: WEEK_S,
      minAmountWei: 0n,
      proverIds: [prover],
      baseFees: ANY_BASE_FEE,
      maxRequests: 100,
    };
    blocks = [];
    recorded = new Map();
    histories = new Map();
    isExecutionWaiting = false;
    heldAccounts = [];
    isFailing = () => false;
    hasOldBlocks = true;
    brokenBlocks = [];
    dropsTransactions = false;
    failsWithFinalGas = undefined;
    onSimulate = undefined;
    stack = await start();
  });

  afterEach(async () => {
    await stack.stop();
    await metrics.stop();
    await rpc.close();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
    await l1.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
    await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  const getL1Time = async () => Number((await l1.publicClient.getBlock()).timestamp);

  const answer = async (method: string, forward: () => Promise<unknown>) => {
    if (isFailing(rpc.requests.at(-1)!)) {
      throw new Error('The RPC is down');
    }
    if (method === 'eth_simulateV1') {
      await onSimulate?.();
      const [{ blockStateCalls }] = rpc.requests.at(-1)!.params as [
        { blockStateCalls: { calls: { data: Hex; gas: Hex; maxFeePerGas?: Hex }[] }[] },
      ];
      const [{ data, gas, maxFeePerGas }] = blockStateCalls[0].calls;
      const result = await forward();
      if (maxFeePerGas && BigInt(gas) < MAX_OUTER_GAS_LIMIT && failsWithFinalGas?.(data)) {
        const [block] = result as { calls: object[] }[];
        return [{ ...block, calls: [{ ...block.calls[0], status: '0x0', logs: [] }] }];
      }
      return result;
    }
    if (method === 'eth_sendRawTransaction' && dropsTransactions) {
      return keccak256(rpc.requests.at(-1)!.params[0] as Hex);
    }
    return forward();
  };

  /** Builds the part of the relayer that settles from what is on disk, as `createRelayer` does. */
  const start = async (): Promise<Stack> => {
    const { deployment, contracts } = l1;
    const { vault } = contracts;
    const client = getPublicClient({
      l1RpcUrls: [rpc.url],
      l1ChainId: deployment.l1ChainId,
      viemPollingIntervalMS: 20,
    });
    const publisher = keys.slice(0, options.accounts);
    const keyStore = new KeystoreManager({ schemaVersion: 1, relayer: { payee: options.payee, publisher } });
    const storeConfig = { dataDirectory, dataStoreMapSizeKb: 10_000 };
    const database = await openRelayRequestDatabase(storeConfig);
    const store = new RelayRequestStore(database, {
      deployment,
      initialBlockHash: genesisHash,
      limits: { maxRequests: options.maxRequests, maxPayloadBytes: 1_000_000 },
      onChange: changes => worker.onRequestsChanged(changes),
    });
    const { proverIds } = options;
    await store.addPayee(options.payee);
    await Promise.all(proverIds.map(id => store.addProver(id)));
    await store.load();
    const tracker = {
      requests: store,
      restoreTips: async ({ blockNumber }: Pick<IncompleteBlock, 'blockNumber'>, by: EthAddress) => {
        const { block, request } = blocks[blockNumber - 1];
        if (brokenBlocks.includes(blockNumber)) {
          throw new Error(`Cannot read L2 block ${blockNumber}`);
        }
        return hasOldBlocks ? await store.completeBlock(block, [request], by) : undefined;
      },
    };
    const attemptStore = await createL1AttemptStore(storeConfig);
    const pool = new RelayPublisherPool({
      client,
      signers: keyStore.createRelayerSigners()!.signers,
      payee: options.payee,
      config: { ethereumSlotDuration: SLOT_S, ...(options.maxGwei ? { maxGwei: options.maxGwei } : {}) },
      attemptStore: recordSaves(attemptStore),
      openTxStore: () => createRelayerL1TxStore(storeConfig, log),
      dateProvider,
      log,
    });
    const reservations = new RequestReservations(tracker, pool);
    const sender = new VaultSender({
      pool,
      claims: new AccountClaims(),
      accounts: accounts.slice(0, options.accounts),
      transport: new MempoolTransport(client),
      vault,
      executions: { isWaitingForAccount: () => isExecutionWaiting, getHeldAccounts: () => heldAccounts },
      log,
    });
    const settlements = new SettlementTracker({
      tracker,
      reservations: { getHistories: () => new Map([...reservations.getHistories(), ...histories]) },
      witnessFinder: new MessageWitnessFinder(chain),
      blockSource: chain,
      inFlight: { has: () => false },
      vault,
      dateProvider,
      log,
    });
    const worker: SettlementWorker = new SettlementWorker({
      tracker,
      settlements,
      sender,
      baseFees: options.baseFees ?? new BaseFeeHistory({ client, dateProvider, log }),
      payeeScreener: options.screening && createScreening(options.screening, { dateProvider, log }).payees,
      pool,
      getL1State: () => CanonicalL1State.latest(client, contracts, SLOT_S),
      getFinalL1State: () => CanonicalL1State.finalized(client, contracts, SLOT_S),
      vault,
      config: options,
      metrics: new SettlementMetrics(metrics, () => worker.getOwed()),
      dateProvider,
      log,
      pollIntervalMs: WEEK_S * 1000,
      maxBatchItems: options.maxBatchItems,
    });
    new RelayerInfoMetrics(
      metrics,
      { role: 'settler', rollupVersion: deployment.rollupVersion, maxSettlementGasPrice: options.maxGasPrice },
      () => ({ head: worker.getHead() }),
      dateProvider,
    );
    await pool.start(deployment);
    await worker.start(deployment);
    // The first pass would otherwise see some of what the test does next, depending on how fast it is.
    await worker.sync();
    const stop = async () => {
      await worker.stop();
      await pool.stop();
      await attemptStore.close();
      await database.close();
    };
    return { database, store, pool, worker, stop };
  };

  const restart = async (overrides: Partial<typeof options> = {}) => {
    await stack.stop();
    Object.assign(options, overrides);
    stack = await start();
  };

  const recordSaves = (store: IL1AttemptStore): IL1AttemptStore => ({
    saveAttempts: async attempts => {
      await store.saveAttempts(attempts);
      attempts.forEach(attempt => recorded.set(attempt.hash, attempt));
    },
    loadAttempts: () => store.loadAttempts(),
    deleteAttempts: hashes => store.deleteAttempts(hashes),
    close: () => store.close(),
  });

  /** Adds a request to the L2 chain, without any payload, as if the node had pruned its transaction. */
  const addRequest = async (
    kind: 'execution' | 'proof-only',
    terms: Partial<RelayTerms> = {},
  ): Promise<CapturedRequest & { execution: ReturnType<typeof makeExecutionPayload> }> => {
    const now = BigInt(await getL1Time());
    const execution = { ...makeExecutionPayload(), target };
    const { flags, fixedArgs } = execution;
    const maxArgsLen = 4096;
    const params = { maxArgsLen, fixedArgsLength: fixedArgs.length, flags, messageCount: 0 };
    const deadlines = { latencyDeadline: now + BigInt(12 * HOUR_S) };
    const executionTerms = {
      maxArgsLen,
      maxTotalGasLimit: computeMaxTotalGasLimit(params, 300_000),
      maxAztecPerGas: AZTEC / 10n ** 6n,
      maxPriorityAztecPerGas: AZTEC / 10n ** 6n,
      relayTip: 1_000n * AZTEC,
      deadline: now + BigInt(12 * HOUR_S),
      latencyDeadline: terms.latencyTip ? deadlines.latencyDeadline : 0n,
      ...terms,
    };
    const core =
      kind === 'execution'
        ? makeRelayCore(execution, executionTerms)
        : makeRelayCore(undefined, { ...deadlines, latencyTip: 1_000n * AZTEC, ...terms });
    const request: CapturedRequest = {
      ...makeCapturedRequest(l1.deployment, { core, anchorTimestamp: undefined }),
      payload: { status: kind === 'execution' ? 'awaiting' : 'none' },
    };
    const block = await L2Block.random(BlockNumber(chain.length + 1), { txsPerBlock: 0, timestamp: now });
    chain.addTx([request.messageHash], request.txHash, await block.hash());
    await stack.store.addBlock(block, [request]);
    blocks.push({ block, request });
    return { ...request, execution };
  };

  /** Executes a request for some payee, from an account that is not of the relayer. */
  const execute = async (request: Awaited<ReturnType<typeof addRequest>>, forPayee = payee) => {
    const data = encodeExecuteCalldata(buildRelayCall(request.core, request.execution, { witnesses: [] }), forPayee);
    await sendFromOthers(l1.executor, data);
  };

  const sendFromOthers = async (to: Hex, data: Hex) => {
    const hash = await l1.client.sendTransaction({ to, data, gas: 3_000_000n, maxFeePerGas: parseGwei('200') });
    await mineOnly();
    const receipt = await l1.publicClient.getTransactionReceipt({ hash });
    expect(receipt.status).toEqual('success');
  };

  /** Adds a request that the relayer executed, so that only the settlement is left. */
  const addExecuted = async (terms: Partial<RelayTerms> = {}) => {
    const request = await addRequest('execution', terms);
    await execute(request);
    await markExecuted(request);
    return request;
  };

  /** Leaves in the store what the worker and the follower do. */
  const markExecuted = async ({ id }: { id: Fr }) => {
    await stack.store.retain(id);
    await stack.store.closeExecution([id]);
  };

  const prove = async (by = prover) => {
    await chain.proveAs(by, l1.rollupCheatCodes, rollup);
    await mineOnly();
  };

  /** Makes the proven tip leave the epoch of the last proof. */
  const proveLater = async () => {
    await chain.proveLaterEpoch(l1.rollupCheatCodes, rollup);
    await mineOnly();
  };

  /** Leaves an executed request with a tip that nobody can earn any more, although its deadline has not passed. */
  const addUnobservableTip = async () => {
    const request = await addExecuted({ latencyTip: 500n * AZTEC });
    await prove();
    await proveLater();
    return request;
  };

  /** Lets the relayer act on the last L1 block. */
  const act = async () => {
    const { number } = await l1.publicClient.getBlock();
    await retryFastUntil(() => (stack.pool.getHeadNumber() ?? 0n) >= number, 'the pool to see the block');
    // The second pass does what the first one left for later on the same block.
    await stack.worker.sync();
    await stack.worker.sync();
  };

  const mineOnly = async () => {
    await l1.cheatCodes.evmMine();
    dateProvider.setTime((await getL1Time()) * 1000);
  };

  const mine = async (count = 1) => {
    for (let i = 0; i < count; i++) {
      await mineOnly();
      await act();
    }
  };

  /** Lets some time pass with a few blocks, so that the last ones are also old for final blocks. */
  const passTime = async (seconds: number) => {
    await l1.cheatCodes.warp((await getL1Time()) + seconds, { silent: true, resetBlockInterval: true });
    await mine(4);
  };

  const getSent = () =>
    rpc.requests
      .filter(({ method }) => method === 'eth_sendRawTransaction')
      .map(({ params }) => {
        const serialized = params[0] as TransactionSerializedEIP1559;
        const tx = parseTransaction(serialized);
        return {
          ...tx,
          hash: keccak256(serialized),
          call: decodeFunctionData({ abi: RelayVaultAbi, data: tx.data! }),
        };
      });

  const countItems = () =>
    getSent().map(({ call }) => (call.functionName === 'settle' ? call.args[0].length : call.functionName));

  const isSettled = async ({ id }: { id: Fr }) => {
    const events = await l1.publicClient.getContractEvents({
      address: l1.contracts.vault.toString(),
      abi: RelayVaultAbi,
      eventName: 'RequestSettled',
      args: { requestId: id.toString() },
      fromBlock: 0n,
    });
    return events.length === 1;
  };

  const isStored = async ({ id }: { id: Fr }) => (await stack.store.get(id)) !== undefined;

  const getClaimable = (address: EthAddress) =>
    l1.publicClient.readContract({
      address: l1.contracts.vault.toString(),
      abi: RelayVaultAbi,
      functionName: 'claimable',
      args: [address.toString()],
    });

  const getOutcomes = async () => {
    const { 'aztec.relayer.settlement.outcome_count': points = [] } = await metrics.collect();
    return Object.fromEntries(
      points
        .filter(({ value }) => value !== 0)
        .map(({ value, attributes }) => [
          `${attributes[Attributes.L1_TX_TYPE]}:${attributes[Attributes.STATUS]}`,
          value,
        ]),
    );
  };

  const getWitness = async (request: CapturedRequest) =>
    toOutboxWitness((await chain.getL2ToL1MembershipWitness(request.txHash, request.messageHash, 0))!);

  const settleFromOthers = async (...requests: CapturedRequest[]) => {
    const items = await Promise.all(requests.map(async r => ({ core: r.core, witness: await getWitness(r) })));
    await sendFromOthers(l1.contracts.vault.toString(), encodeSettle(items));
  };

  // The rules without exceptions, which hold whatever each test does.
  afterEach(() => {
    const simulations = rpc.requests
      .filter(({ method }) => method === 'eth_simulateV1')
      .map(({ params }) => JSON.stringify(params).toLowerCase());
    for (const { hash, data, gas, maxFeePerGas, maxPriorityFeePerGas, nonce } of getSent()) {
      const attempt = recorded.get(hash)!;
      expect(attempt).toMatchObject({ nonce, gasLimit: gas, maxFeePerGas });
      // The same transaction was simulated on the block before its target.
      const parts = [
        attempt.sender.toString().toLowerCase(),
        data!,
        `"gas":"${numberToHex(gas!)}"`,
        `"maxfeepergas":"${numberToHex(maxFeePerGas!)}"`,
        `"maxpriorityfeepergas":"${numberToHex(maxPriorityFeePerGas!)}"`,
      ];
      const suffix = `"${numberToHex(attempt.target.blockNumber - 1n)}"]`;
      expect(simulations.some(s => s.endsWith(suffix) && parts.every(part => s.includes(part)))).toBe(true);
    }
    for (const { work } of recorded.values()) {
      expect(work.every(({ key }) => getVaultAction(key) !== undefined)).toBe(true);
    }
  });

  describe('of a batch', () => {
    it('settles in one transaction what pays the operator, and nothing else', async () => {
      const executed = await addExecuted();
      const withTip = await addExecuted({ latencyTip: 500n * AZTEC });
      const expiredWithTip = await addRequest('execution', {
        latencyTip: 500n * AZTEC,
        deadline: BigInt(await getL1Time()) + 60n,
      });
      const proofOnly = await addRequest('proof-only');
      const unpaid = await addRequest('execution', { deadline: BigInt(await getL1Time()) + 60n });
      await stack.store.retain(unpaid.id);
      const pending = await addRequest('execution');
      await stack.store.retain(pending.id);
      const ofOthers = await addRequest('execution');
      await execute(ofOthers, EthAddress.random());
      await stack.store.retain(ofOthers.id);
      await prove();
      await sendFromOthers(l1.contracts.vault.toString(), RECORD_PROOF);

      await passTime(HOUR_S);
      await mine(2);
      expect(countItems()[0]).toEqual(4);
      for (const request of [executed, withTip, expiredWithTip, proofOnly]) {
        await expect(isSettled(request)).resolves.toBe(true);
      }
      for (const request of [unpaid, pending, ofOthers]) {
        await expect(isSettled(request)).resolves.toBe(false);
      }
      await mine(6);
      await expect(getTokens(l1, payee)).resolves.toBeGreaterThan(2_000n * AZTEC);
      await expect(getTokens(l1, prover)).resolves.toEqual(2_000n * AZTEC);
      await expect(getClaimable(prover)).resolves.toEqual(0n);

      await passTime(60);
      await mine(3);
      const requests = [executed, withTip, expiredWithTip, proofOnly, unpaid, pending, ofOthers];
      await expect(Promise.all(requests.map(isStored))).resolves.toEqual([
        false,
        false,
        false,
        false,
        false,
        true,
        false,
      ]);
      expect(countItems()).toEqual([4, 'collect']);
      expect(stack.pool.attempts.getAttempts()).toEqual([]);
      await expect(getOutcomes()).resolves.toEqual({ 'settle:included': 1, 'collect:included': 1 });
    });

    it('settles the others if one of them only fails with the final gas limit', async () => {
      const requests = [await addExecuted(), await addExecuted(), await addExecuted(), await addExecuted()];
      await prove();
      const bad = requests[1];
      failsWithFinalGas = data => data.includes(bad.core.salt.toString().slice(2));
      await mine(12);
      for (const request of requests) {
        await expect(isSettled(request)).resolves.toBe(request !== bad);
      }
    });

    it('leaves out what does not work together, and settles it later', async () => {
      const requests = [await addExecuted(), await addExecuted(), await addExecuted()];
      await prove();
      // Enough for each one, but not for all.
      const reserved = 1_000n * AZTEC + 200_000n * (AZTEC / 10n ** 6n) * 2n;
      await setVaultFunds(l1, reserved);
      await mine(2);
      const isAnySettled = async () => (await Promise.all(requests.map(isSettled))).filter(Boolean).length;
      const count = await isAnySettled();
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(3);

      await setVaultFunds(l1, 1_000_000n * AZTEC);
      await passTime(10 * 60);
      await mine(6);
      await expect(isAnySettled()).resolves.toEqual(3);
    });

    it('does not settle what is worth less than its share of the cost', async () => {
      const good = await addExecuted();
      const dust = await addRequest('execution', { latencyTip: 1n, deadline: BigInt(await getL1Time()) + 30n });
      await stack.store.retain(dust.id);
      await prove();
      await mine(5);
      await expect(isSettled(good)).resolves.toBe(true);
      await expect(isSettled(dust)).resolves.toBe(false);
      await expect(isStored(dust)).resolves.toBe(true);
    });

    it('waits for the message to be proven', async () => {
      const request = await addExecuted();
      await passTime(DAY_S);
      await passTime(DAY_S);
      expect(recorded.size).toEqual(0);
      // However long it took, the settlement does not wait any more.
      await prove();
      await mine(3);
      await expect(isSettled(request)).resolves.toBe(true);
    });
  });

  describe('when it is time', () => {
    beforeEach(() => restart({ minAmountWei: 10n ** 30n }));

    it('waits until the oldest request is old enough, also across restarts', async () => {
      const old = await addExecuted();
      await prove();
      await mine();
      await passTime(4 * DAY_S);
      const recent = await addExecuted();
      await prove();
      await restart();
      await passTime(2 * DAY_S);
      expect(recorded.size).toEqual(0);
      const { 'aztec.relayer.settlement.oldest_age': age } = await metrics.collect();
      expect(age[0].value).toBeGreaterThan(6 * DAY_S);

      await restart();
      await passTime(DAY_S);
      await expect(isSettled(old)).resolves.toBe(true);
      await expect(isSettled(recent)).resolves.toBe(true);
      expect(countItems()).toEqual([2]);
    });

    it('settles earlier what reaches the amount', async () => {
      const { ethPerFeeAsset } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
      await restart({ minAmountWei: (2_500n * AZTEC * ethPerFeeAsset) / 10n ** 12n });
      await addExecuted();
      await addExecuted();
      await prove();
      await mine(3);
      expect(recorded.size).toEqual(0);
      await addExecuted();
      await prove();
      await mine(3);
      expect(countItems()).toEqual([3]);
    });

    /** Terms of a request whose gas payment is worth more than its tip and its settlement. */
    const withGasPayment = {
      maxAztecPerGas: AZTEC / 50n,
      maxPriorityAztecPerGas: AZTEC / 50n,
      relayTip: 10n * AZTEC,
    };

    const toWei = async (amount: bigint) => {
      const { ethPerFeeAsset } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
      return aztecToWei(amount, ethPerFeeAsset);
    };

    /** Returns what the vault would pay for the execution of a request that was not settled. */
    const getShares = async (request: CapturedRequest) => {
      const tip = unpackRelayTerms(request.core).relayTip;
      const state = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
      return { gasPayment: (await state.getReceipt(l1.executor, request.id))!.gasPayment, tip };
    };

    it('settles earlier what only returns the gas of its executions', async () => {
      const onlyGas = await addRequest('execution', { ...withGasPayment, relayTip: 0n });
      // Worth more than its settlement, which gets cheaper later.
      await l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('100'));
      await execute(onlyGas);
      await markExecuted(onlyGas);
      await l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('1'));
      await prove();
      const owed = await toWei((await getShares(onlyGas)).gasPayment);
      await restart({ minAmountWei: owed + 1n });
      await mine(3);
      expect(recorded.size).toEqual(0);

      await restart({ minAmountWei: owed });
      await mine(2);
      await expect(isSettled(onlyGas)).resolves.toBe(true);
    });

    it('counts the gas that its executions return and the tips together', async () => {
      const request = await addRequest('execution', withGasPayment);
      await execute(request);
      await markExecuted(request);
      await prove();
      await act();
      const { gasPayment, tip } = await getShares(request);
      expect(gasPayment).toBeGreaterThan(tip);
      expect(tip).toBeGreaterThan(0n);
      const owed = await toWei(gasPayment + tip);

      await restart({ minAmountWei: owed + 1n });
      await mine(3);
      expect(recorded.size).toEqual(0);
      await restart({ minAmountWei: owed });
      await mine(2);
      await expect(isSettled(request)).resolves.toBe(true);
    });

    it('does not count again what is settled, collected, or of others', async () => {
      const amount = 1_000n * AZTEC;
      await restart({ minAmountWei: await toWei(2n * amount) });
      const first = await addRequest('proof-only');
      await prove();
      await settleFromOthers(first);
      // Ready to settle, and then also a balance, but never both.
      await passTime(60);
      await passTime(60);
      await expect(getClaimable(prover)).resolves.toEqual(amount);
      expect(recorded.size).toEqual(0);
      const others = await addRequest('execution', { latencyTip: amount });
      await execute(others, EthAddress.random());
      await mine(3);
      expect(recorded.size).toEqual(0);

      // The balance and the tip of another request reach it together.
      await prove();
      await passTime(60);
      await passTime(60);
      await expect(isSettled(others)).resolves.toBe(true);
      await mine(4);
      await expect(getClaimable(prover)).resolves.toEqual(0n);
      expect(countItems()).toEqual([1, 'collect']);

      // Everything was paid, so the count starts again.
      const last = await addRequest('proof-only');
      await prove();
      await passTime(60);
      await passTime(60);
      await expect(isSettled(last)).resolves.toBe(false);
      expect(countItems()).toEqual([1, 'collect']);
    });

    it('waits for cheap gas however old the requests are', async () => {
      await restart({ maxGasPrice: parseGwei('5') });
      const request = await addExecuted();
      await prove();
      await l1.cheatCodes.warp((await getL1Time()) + 3 * WEEK_S, { silent: true, resetBlockInterval: true });
      for (let i = 0; i < 3; i++) {
        await l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('50'));
        await mine();
      }
      expect(recorded.size).toEqual(0);
      const { 'aztec.relayer.settlement.deferred_count': deferrals } = await metrics.collect();
      const counted = deferrals.filter(({ value }) => value !== 0).map(({ attributes }) => attributes);
      expect(counted).toEqual([{ [Attributes.L1_TX_TYPE]: 'settle', [Attributes.REASON]: 'expensive' }]);
      await l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('1'));
      await mine(2);
      await expect(isSettled(request)).resolves.toBe(true);
      expect(getSent()[0].maxFeePerGas).toBeLessThanOrEqual(parseGwei('5'));
    });
  });

  describe('at a low price', () => {
    /** What the worker thinks that a low base fee is. */
    let lowBaseFee: bigint;
    const baseFees = { getLowBaseFee: () => Promise.resolve(lowBaseFee), peekLowBaseFee: () => lowBaseFee };

    /** Mines a block, and returns what a transaction pays per gas in the one after it. */
    const mineWithPrice = async (gwei: string) => {
      await l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei(gwei));
      await mineOnly();
      const { nextBlock } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
      const { fees } = await stack.pool.getFeeMarket();
      return { baseFee: nextBlock.baseFee, priorityFee: fees.maxPriorityFeePerGas };
    };

    /** Leaves something to settle or to collect. */
    const prepare = async (action: 'settle' | 'collect', isOld: boolean) => {
      await restart({ minAmountWei: 10n ** 30n });
      const request = action === 'settle' ? await addExecuted() : await addRequest('proof-only');
      await prove();
      if (action === 'collect') {
        await settleFromOthers(request);
        await mine(2);
      }
      if (isOld) {
        await l1.cheatCodes.warp((await getL1Time()) + 2 * WEEK_S, { silent: true, resetBlockInterval: true });
      }
      const minAmountWei = isOld ? 10n ** 30n : 0n;
      expect(recorded.size).toEqual(0);
      return (overrides: Partial<typeof options> = {}) => restart({ minAmountWei, baseFees, ...overrides });
    };

    describe.each([
      ['settle', false],
      ['settle', true],
      ['collect', false],
      ['collect', true],
    ] as const)('to %s, for old work: %s', (action, isOld) => {
      beforeEach(() => {
        lowBaseFee = 0n;
      });

      it('sends at the low base fee, and not above it', async () => {
        const start = await prepare(action, isOld);
        await start();
        const { baseFee } = await mineWithPrice('3');
        lowBaseFee = baseFee - 1n;
        await act();
        expect(recorded.size).toEqual(0);
        lowBaseFee = baseFee;
        await mineWithPrice('3');
        await act();
        expect(getSent().map(({ call }) => call.functionName)).toEqual([action]);
      });

      it('sends at the most that the operator pays with the priority fee, and not above it', async () => {
        const start = await prepare(action, isOld);
        await start();
        const { baseFee, priorityFee } = await mineWithPrice('3');
        expect(priorityFee).toBeGreaterThan(0n);
        await start({ maxGasPrice: baseFee + priorityFee - 1n });
        lowBaseFee = parseGwei('1000');
        await mineWithPrice('3');
        await act();
        expect(recorded.size).toEqual(0);
        await start({ maxGasPrice: baseFee + priorityFee });
        await mineWithPrice('3');
        await act();
        expect(getSent()).toMatchObject([{ call: { functionName: action }, maxFeePerGas: baseFee + priorityFee }]);
      });
    });

    it('only warns about the limit if a higher one would let it settle', async () => {
      const warnings: string[] = [];
      const warn = jest.spyOn(log, 'warn').mockImplementation(message => void warnings.push(message));
      try {
        const start = await prepare('settle', false);
        lowBaseFee = 0n;
        await start({ maxGasPrice: 1n });
        await mineWithPrice('3');
        await act();
        expect(warnings).toEqual([]);
        lowBaseFee = parseGwei('1000');
        await mineWithPrice('3');
        await act();
        expect(warnings).toEqual([expect.stringContaining('RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI')]);
        expect(recorded.size).toEqual(0);
      } finally {
        warn.mockRestore();
      }
    });

    it('does not pay more than the limit to replace a settlement', async () => {
      const start = await prepare('settle', false);
      lowBaseFee = 0n;
      await start();
      const { baseFee, priorityFee } = await mineWithPrice('3');
      const maxGasPrice = baseFee + priorityFee + 1n;
      dropsTransactions = true;
      lowBaseFee = parseGwei('1000');
      await start({ maxGasPrice });
      for (let i = 0; i < 8; i++) {
        await mineWithPrice('3');
        await act();
      }
      const sent = getSent();
      expect(sent.length).toBeGreaterThan(1);
      expect(sent.every(({ maxFeePerGas }) => maxFeePerGas! <= maxGasPrice)).toBe(true);
    });

    it('does not settle old requests that are not worth it, however low the base fee is', async () => {
      const dust = await addRequest('execution', { latencyTip: 1n, deadline: BigInt(await getL1Time()) + 30n });
      await stack.store.retain(dust.id);
      await prove();
      lowBaseFee = parseGwei('1000');
      await restart({ baseFees });
      await passTime(2 * WEEK_S);
      await expect(isStored(dust)).resolves.toBe(true);
      expect(recorded.size).toEqual(0);
    });

    it('learns from the history of L1 what a low base fee is', async () => {
      const start = await prepare('settle', false);
      const mineAt = async (gwei: string, count: number) => {
        for (let i = 0; i < count; i++) {
          await l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei(gwei));
          await l1.cheatCodes.evmMine();
        }
      };
      // The blocks of the setup are less than a tenth of all, and with the cheap ones they are more.
      const count = Number((await l1.publicClient.getBlock()).number);
      await mineAt('8', 10 * count);
      await mineAt('2', 2 * count);
      await mineAt('3', 1);
      await start({ baseFees: undefined });
      await act();
      expect(recorded.size).toEqual(0);
      await mineWithPrice('2');
      await act();
      expect(countItems()).toEqual([1]);
    });

    it('waits while the L1 RPC has no history, says so, and settles once it does', async () => {
      const start = await prepare('settle', true);
      isFailing = ({ method }) => method === 'eth_feeHistory';
      await start({ baseFees: undefined });
      const countRequests = () => rpc.requests.filter(({ method }) => method === 'eth_feeHistory').length;
      await mineWithPrice('0.001');
      await act();
      expect(recorded.size).toEqual(0);
      expect(stack.worker.getHealth().isWorking).toBe(false);
      const count = countRequests();
      for (let i = 0; i < 10; i++) {
        await stack.worker.sync();
      }
      expect(countRequests()).toEqual(count);

      isFailing = () => false;
      await l1.cheatCodes.warp((await getL1Time()) + 120, { silent: true, resetBlockInterval: true });
      await mineWithPrice('0.001');
      await act();
      expect(countItems()).toEqual([1]);
      expect(stack.worker.getHealth().isWorking).toBe(true);
    });
  });

  describe('of a latency tip', () => {
    it('does not wait for a tip that nobody can earn any more to get paid for the execution', async () => {
      const request = await addUnobservableTip();
      await mine(3);
      await expect(isSettled(request)).resolves.toBe(true);
      expect(countItems()).toEqual([1]);
      await expect(getTokens(l1, payee)).resolves.toBeGreaterThan(0n);
      await expect(getClaimable(prover)).resolves.toEqual(0n);
      expect(BigInt(await getL1Time())).toBeLessThan(unpackRelayTerms(request.core).latencyDeadline);
    });

    it('forgets a tip that nobody can earn any more, and does not pay to return it', async () => {
      const request = await addRequest('proof-only');
      await prove();
      await proveLater();
      await passTime(60);
      await passTime(60);
      await expect(isStored(request)).resolves.toBe(false);
      expect(recorded.size).toEqual(0);
      expect(BigInt(await getL1Time())).toBeLessThan(unpackRelayTerms(request.core).latencyDeadline);
    });

    it('wins a tip by settling it while the proof is the last one', async () => {
      const request = await addRequest('proof-only');
      await prove();
      await passTime(60);
      await proveLater();
      await passTime(60);
      await expect(isSettled(request)).resolves.toBe(true);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
    });

    it('does not settle the tips of other provers', async () => {
      const request = await addRequest('proof-only');
      await prove(EthAddress.random());
      await passTime(DAY_S);
      expect(recorded.size).toEqual(0);
      await expect(isStored(request)).resolves.toBe(true);
    });

    it('keeps a won tip that others could push out of the store', async () => {
      await restart({ minAmountWei: 10n ** 30n });
      const request = await addRequest('proof-only');
      await prove();
      await mine(5);
      await expect(stack.store.get(request.id)).resolves.toMatchObject({ tipProver: prover });
    });
  });

  describe('with a store that is full', () => {
    const EXPENSIVE = parseGwei('1000');

    /** Adds blocks with an L1 base fee at which no tip is worth settling. */
    const mineExpensive = async (count: number) => {
      for (let i = 0; i < count; i++) {
        await l1.cheatCodes.setNextBlockBaseFeePerGas(EXPENSIVE);
        await mine();
      }
    };

    /** Makes the last L2 block final, so that the deadlines before the last L1 block are over. */
    const finalizeL2 = async () => {
      const { proposed } = await stack.store.getL2Tips();
      const block = { number: proposed.number, hash: proposed.hash! };
      const checkpoint = { number: CheckpointNumber.fromBlockNumber(block.number), hash: block.hash };
      await stack.store.finalize({ type: 'chain-finalized', block, checkpoint }, BigInt(await getL1Time()));
    };

    /** Proves all the blocks with a transaction that also records it in the vault, as the prover does. */
    const proveAndRecord = async (by = prover) => {
      const forwarder = await deployRecordingForwarder(l1);
      await prove(by);
      const { proven } = await rollup.getTips();
      await sendFromOthers(forwarder.toString(), encodeProofSubmission(proven));
    };

    it('settles and collects a won tip whose deadline passed while it waited for cheap gas', async () => {
      await restart({ maxRequests: 1 });
      const request = await addRequest('proof-only');
      await proveAndRecord();
      await mineExpensive(1);
      await l1.cheatCodes.warp((await getL1Time()) + DAY_S, { silent: true, resetBlockInterval: true });
      await mineExpensive(5);
      await finalizeL2();
      for (let i = 0; i < 3; i++) {
        await addRequest('proof-only', { latencyTip: 2_000n * AZTEC });
      }
      await mineExpensive(1);
      await restart();

      await l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('1'));
      await mine(5);
      await expect(isSettled(request)).resolves.toBe(true);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
    });

    /** Saves that a prover of the operator is about to publish a proof of all the blocks. */
    const commit = () =>
      stack.store.commitToProof({
        prover,
        fromCheckpoint: CheckpointNumber(1),
        toCheckpoint: CheckpointNumber(chain.length),
      });

    /** Adds requests that lock more in tips than any other, in blocks that the proofs so far do not include. */
    const addOthers = async () => {
      for (let i = 0; i < 3; i++) {
        await addRequest('proof-only', { latencyTip: 2_000n * AZTEC });
      }
    };

    it('settles and collects a tip whose deadline passed before its proof was final', async () => {
      await restart({ maxRequests: 1 });
      const request = await addRequest('proof-only');
      await commit();
      await proveAndRecord();
      await l1.cheatCodes.warp((await getL1Time()) + DAY_S, { silent: true, resetBlockInterval: true });
      await finalizeL2();
      await addOthers();
      await restart();
      expect(stack.store.isFull).toBe(true);

      await mine(8);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
      await mine(6);
      await passTime(60);
      await expect(isStored(request)).resolves.toBe(false);
      expect(stack.store.isFull).toBe(false);
    });

    it('settles the highest tip by itself, and in a collection those that it has no room for', async () => {
      await restart({ maxRequests: 1 });
      const dropped = await addRequest('proof-only', { latencyTip: 900n * AZTEC });
      const kept = [await addRequest('proof-only'), await addRequest('proof-only')];
      await expect(isStored(dropped)).resolves.toBe(false);
      await commit();
      await prove();
      await addOthers();
      await restart();
      await mine(10);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
      await expect(isSettled(dropped)).resolves.toBe(false);
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await mine(20);
      for (const request of [dropped, ...kept]) {
        await expect(isSettled(request)).resolves.toBe(true);
      }
      await expect(getTokens(l1, prover)).resolves.toEqual(2_900n * AZTEC);
    });

    it('collects what a prover won that the operator does not have any more', async () => {
      await restart({ maxRequests: 1 });
      const request = await addRequest('proof-only');
      await commit();
      await prove();
      await addOthers();
      await restart({ proverIds: [EthAddress.random()], payee: EthAddress.random() });
      await mine(8);
      await expect(isSettled(request)).resolves.toBe(true);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
    });

    it('lets go of the tips of a proof that came after another one, and has room again', async () => {
      await restart({ maxRequests: 1 });
      const request = await addRequest('proof-only');
      await commit();
      await prove(EthAddress.random());
      await act();
      expect(stack.store.isFull).toBe(true);
      await mine(5);
      expect(stack.store.isFull).toBe(false);
      expect((await stack.store.get(request.id))?.tipProver).toBeUndefined();
    });

    it('collects a tip that someone else settled, once', async () => {
      await restart({ maxRequests: 1, minAmountWei: 10n ** 30n });
      const request = await addRequest('proof-only');
      await commit();
      await prove();
      await addOthers();
      await mine(4);
      await settleFromOthers(request);
      await restart({ minAmountWei: 0n });
      await mine(6);
      expect(countItems()).toEqual(['collect']);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
      await passTime(60);
      await passTime(60);
      await expect(isStored(request)).resolves.toBe(false);
    });

    it('settles a tip after the execution of the same request turns out not to be of the relayer', async () => {
      await restart({ maxRequests: 1 });
      const request = await addRequest('execution', { latencyTip: 1_000n * AZTEC });
      await stack.store.retain(request.id);
      await commit();
      await stack.store.closeExecution([request.id]);
      await stack.store.release(request.id);
      await execute(request, EthAddress.random());
      await prove();
      await addOthers();
      await mine(10);
      await expect(isSettled(request)).resolves.toBe(true);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
    });

    it('does not take a tip for won until that is saved, and tries again', async () => {
      const request = await addRequest('proof-only');
      await prove();
      const setTipProver = jest.spyOn(stack.store, 'setTipProver').mockRejectedValue(new Error('disk full'));
      await mine(5);
      expect(stack.worker.getHealth()).toMatchObject({ isWorking: false });
      await expect(isSettled(request)).resolves.toBe(false);
      setTipProver.mockRestore();
      await mine(5);
      await expect(isSettled(request)).resolves.toBe(true);
    });
  });

  describe('to tell if it is still owed something', () => {
    const getReport = async () => {
      const points = await metrics.collect();
      const get = (name: string) => points[`aztec.relayer.settlement.${name}`]?.[0]?.value;
      return {
        open: get('open_count'),
        ready: get('pending_count'),
        age: get('oldest_age'),
        isDone: get('is_done') === 1,
        isKnown: isValid(points, 'settlement'),
      };
    };

    const isValid = (points: Awaited<ReturnType<InMemoryMetrics['collect']>>, source: string) =>
      points['aztec.relayer.snapshot_valid'].find(({ attributes }) => attributes[Attributes.SOURCE] === source)!
        .value === 1;

    it('says how much AZTEC it can win, settle and collect, and for how long the vault has had it', async () => {
      await restart({ minAmountWei: 10n ** 30n });
      const getAmounts = async () => {
        const points = await metrics.collect();
        const get = (name: string) => points[`aztec.relayer.settlement.${name}`][0].value;
        const tips = points['aztec.relayer.settlement.tip_count'];
        return {
          undecided: tips.find(({ attributes }) => attributes[Attributes.STATUS] === 'awaiting_finality')!.value,
          ready: get('ready_aztec'),
          claimable: get('claimable_aztec'),
          age: get('collectible_age'),
        };
      };
      const request = await addRequest('proof-only', { latencyTip: 250n * AZTEC });
      await stack.store.commitToProof({
        prover,
        fromCheckpoint: CheckpointNumber(1),
        toCheckpoint: CheckpointNumber(chain.length),
      });
      await mine();
      await expect(getAmounts()).resolves.toEqual({ undecided: 1, ready: 0, claimable: 0, age: 0 });
      await prove();
      await passTime(60);
      await passTime(60);
      await expect(getAmounts()).resolves.toEqual({ undecided: 0, ready: 250, claimable: 0, age: 0 });
      await settleFromOthers(request);
      await passTime(60);
      await passTime(HOUR_S);
      const { age, ...amounts } = await getAmounts();
      expect(amounts).toEqual({ undecided: 0, ready: 0, claimable: 250 });
      expect(age).toBeGreaterThanOrEqual(HOUR_S);

      await restart({ minAmountWei: 0n });
      await act();
      await mine();
      await expect(getAmounts()).resolves.toEqual({ undecided: 0, ready: 0, claimable: 0, age: 0 });
    });

    it('gives the prices of the last L1 block only while it can tell that it is the last one', async () => {
      const { ethPerFeeAsset } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
      await mine();
      const points = await metrics.collect();
      expect(isValid(points, 'head')).toBe(true);
      expect(points['aztec.relayer.eth_per_aztec'][0].value).toBeCloseTo(Number(ethPerFeeAsset) / 1e12, 12);
      expect(points['aztec.relayer.next_base_fee'][0].value).toBeGreaterThan(0);

      isFailing = () => true;
      dateProvider.setTime(dateProvider.now() + HOUR_S * 1000);
      await stack.worker.sync();
      expect(isValid(await metrics.collect(), 'head')).toBe(false);
      isFailing = () => false;
      await stack.worker.sync();
      expect(isValid(await metrics.collect(), 'head')).toBe(true);
      await stack.worker.stop();
      expect(isValid(await metrics.collect(), 'head')).toBe(false);
    });

    it('counts an execution that is not proven, until its settlement is final', async () => {
      const request = await addExecuted();
      await mine(3);
      await expect(getReport()).resolves.toMatchObject({ open: 1, ready: 0, isDone: false });
      await passTime(DAY_S);
      await restart();
      await expect(getReport()).resolves.toMatchObject({ isDone: false });
      await mine();
      await expect(getReport()).resolves.toMatchObject({ open: 1, ready: 0, isDone: false });
      expect((await getReport()).age).toBeGreaterThanOrEqual(DAY_S);

      await prove();
      await l1.cheatCodes.warp((await getL1Time()) + HOUR_S, { silent: true, resetBlockInterval: true });
      for (let i = 0; i < 5 && !(await isSettled(request)); i++) {
        await mine();
      }
      await expect(isSettled(request)).resolves.toBe(true);
      await expect(getReport()).resolves.toMatchObject({ open: 1, isDone: false });
      await passTime(60);
      await passTime(60);
      await expect(getReport()).resolves.toEqual({ open: 0, ready: 0, age: 0, isDone: true, isKnown: true });
    });

    it('counts a request that the vault refuses for now', async () => {
      const request = await addRequest('execution');
      await stack.store.retain(request.id);
      await prove();
      await mine(3);
      await expect(getReport()).resolves.toMatchObject({ open: 1, ready: 0, isDone: false });
      await restart();
      await mine();
      await expect(getReport()).resolves.toMatchObject({ open: 1, ready: 0, isDone: false });
    });

    it('waits until a collection is final', async () => {
      await restart({ minAmountWei: 10n ** 30n });
      const request = await addRequest('proof-only');
      await prove();
      await settleFromOthers(request);
      await passTime(60);
      await passTime(60);
      await expect(getReport()).resolves.toMatchObject({ open: 0, isDone: false });

      await restart({ minAmountWei: 0n });
      await act();
      expect(countItems()).toEqual(['collect']);
      await mine();
      await expect(getClaimable(prover)).resolves.toEqual(0n);
      await expect(getReport()).resolves.toMatchObject({ open: 0, isDone: false });
      await mine(4);
      await expect(getReport()).resolves.toMatchObject({ open: 0, isDone: true });
    });

    it('waits until the collection of someone else is final', async () => {
      await restart({ minAmountWei: 10n ** 30n });
      const request = await addRequest('proof-only');
      await prove();
      await settleFromOthers(request);
      await passTime(60);
      await passTime(60);
      const args = [prover.toString()] as const;
      const data = encodeFunctionData({ abi: RelayVaultAbi, functionName: 'collect', args });
      await sendFromOthers(l1.contracts.vault.toString(), data);
      await act();
      await expect(getClaimable(prover)).resolves.toEqual(0n);
      await expect(getReport()).resolves.toMatchObject({ open: 0, isDone: false });
      await mine(4);
      await expect(getReport()).resolves.toMatchObject({ isDone: true });
    });

    it.each([
      ['missed its block', false],
      ['has an account with a nonce that something else used', true],
    ])('does not wait for an execution that %s if someone else got paid for the request', async (_, isPending) => {
      const request = await addRequest('execution');
      await stack.store.retain(request.id);
      histories.set(request.id.toString(), {
        attempts: 1,
        publicAttempts: 1,
        isPending,
        wasMined: false,
        account: accounts[0],
      });
      await mine();
      await expect(getReport()).resolves.toMatchObject({ open: 1, isDone: false });
      await execute(request, EthAddress.random());
      await prove();
      await settleFromOthers(request);
      await passTime(HOUR_S);
      await passTime(HOUR_S);
      await expect(getReport()).resolves.toMatchObject({ open: 0, isDone: true });
      await expect(isStored(request)).resolves.toBe(true);
    });

    it('counts a won tip once gas is cheap enough for it again', async () => {
      await restart({ minAmountWei: 10n ** 30n });
      await addRequest('proof-only');
      await prove();
      for (let i = 0; i < 5; i++) {
        await l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('1000'));
        await mine();
      }
      await l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('1'));
      await mine();
      await expect(getReport()).resolves.toMatchObject({ open: 1, isDone: false });
    });

    it('does not say that it is done while it cannot read L1, nor once it stops', async () => {
      // Its tip is not decided, so the relayer looks at each block if a prover of the operator won it.
      await addRequest('proof-only');
      await mine();
      await expect(getReport()).resolves.toMatchObject({ open: 0, isDone: true });
      const getClaimableSelector = toFunctionSelector('claimable(address)');
      const getProvenSelector = toFunctionSelector('getProvenCheckpointNumber()');
      for (const failing of ['eth_call', 'eth_getBlockByNumber', getClaimableSelector, getProvenSelector]) {
        isFailing = ({ method, params }) => method === failing || JSON.stringify(params).includes(failing);
        await mineOnly();
        await stack.worker.sync();
        await expect(getReport()).resolves.toMatchObject({ isDone: false, isKnown: false });
        isFailing = () => false;
        await mine();
        await expect(getReport()).resolves.toMatchObject({ isDone: true, isKnown: true });
      }
      await stack.worker.stop();
      await expect(getReport()).resolves.toMatchObject({ isDone: false, isKnown: false });
    });
  });

  describe('when the operator asks to collect', () => {
    /** Neither the amount nor the age make it time to settle anything. */
    const never = { minAmountWei: 10n ** 30n, maxAgeS: 100 * WEEK_S };
    const EXPENSIVE = parseGwei('1000');

    beforeEach(() => restart(never));

    const getCollection = () => stack.worker.getPendingCollection();

    const mineAt = async (baseFee: bigint) => {
      await l1.cheatCodes.setNextBlockBaseFeePerGas(baseFee);
      await mine();
    };

    /** Adds L1 blocks until the collection ends. */
    const finishRun = async () => {
      for (let i = 0; i < 30 && getCollection().run?.state === 'running'; i++) {
        await mine();
      }
      return getCollection().run;
    };

    const collect = async () => {
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      return finishRun();
    };

    const getWaiting = () =>
      Object.fromEntries(getCollection().waiting!.map(({ reason, ...rest }) => [reason, rest] as const));

    it('gets tips that are worth less than their gas, without the history of the base fee, and only that once', async () => {
      // A base fee that only a collection that the operator asks for accepts.
      isFailing = ({ method }) => method === 'eth_feeHistory';
      await restart({ baseFees: undefined, minAmountWei: 0n, maxAgeS: 0 });
      const request = await addRequest('proof-only');
      await prove();
      for (let i = 0; i < 5; i++) {
        await mineAt(EXPENSIVE);
      }
      expect(recorded.size).toEqual(0);
      const { collectible } = getCollection();
      expect(collectible).toMatchObject({
        balances: { count: 0, amount: 0n },
        settlements: { count: 1, amount: 1_000n * AZTEC },
      });
      expect(collectible!.gasCost).toBeGreaterThan(collectible!.value);

      await expect(collect()).resolves.toMatchObject({
        state: 'finished',
        requests: { found: 1, left: 0 },
        blockers: [],
      });
      expect(countItems()).toEqual([1, 'collect']);
      await expect(isSettled(request)).resolves.toBe(true);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);

      await addRequest('proof-only');
      await prove();
      for (let i = 0; i < 6; i++) {
        await mineAt(EXPENSIVE);
      }
      expect(countItems()).toHaveLength(2);
      expect(getCollection().collectible).toMatchObject({ settlements: { count: 1 } });
    });

    it('sends as many batches as it takes, one after the other, and collects all of it once', async () => {
      await restart({ maxBatchItems: 4 });
      for (let i = 0; i < 15; i++) {
        await addRequest('proof-only', { latencyTip: AZTEC });
      }
      await prove();
      await mine(5);
      const { l1Block } = getCollection();
      await expect(collect()).resolves.toMatchObject({ state: 'finished', requests: { found: 15, left: 0 } });
      const items = countItems();
      expect(items).toEqual([4, 4, 4, 3, 'collect']);
      await expect(getTokens(l1, prover)).resolves.toEqual(15n * AZTEC);
      // It does not wait for a batch to be final to send the next one.
      expect(getCollection().l1Block!.number - l1Block!.number).toBeLessThan(BigInt(2 * items.length));
    });

    it('settles a request that also has a tip, and counts what it pays once at each step', async () => {
      await addExecuted({ latencyTip: 500n * AZTEC });
      await mine();
      expect(getCollection()).toMatchObject({ completion: 'pending', collectible: { amount: 0n } });
      const { estimate, ...waiting } = getWaiting()['not-proven'];
      expect(waiting).toEqual({ count: 1, amount: 0n, unknownCount: 0 });

      await prove();
      await mine(5);
      const { collectible, beneficiaries } = getCollection();
      const total = collectible!.amount;
      // The tip was not won when it waited.
      expect(total).toEqual(estimate + 500n * AZTEC);
      expect(beneficiaries).toEqual([
        { address: payee, balance: 0n, settlements: total - 500n * AZTEC },
        { address: prover, balance: 0n, settlements: 500n * AZTEC },
      ]);

      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      expect(getCollection()).toMatchObject({ collectible: { amount: 0n } });
      expect(getWaiting()).toEqual({
        'transaction-pending': { count: 1, amount: total, estimate: 0n, unknownCount: 0 },
      });
      await mineOnly();
      await stack.worker.sync();
      const { completion } = getCollection();
      expect(completion).not.toEqual('done');
      await expect(finishRun()).resolves.toMatchObject({ state: 'finished' });
      await expect(getTokens(l1, payee)).resolves.toEqual(total - 500n * AZTEC);
      await expect(getTokens(l1, prover)).resolves.toEqual(500n * AZTEC);

      // It is only done once no reorg can undo it.
      expect(getCollection()).toMatchObject({ completion: 'pending', collectible: { amount: 0n } });
      await passTime(60);
      await passTime(60);
      expect(getCollection()).toMatchObject({ completion: 'done', isComplete: true, waiting: [] });
    });

    it('collects a balance that someone else left, however small', async () => {
      const request = await addRequest('proof-only', { latencyTip: 10n });
      await prove();
      await settleFromOthers(request);
      await mine(5);
      // Worth less than a wei.
      expect(getCollection()).toMatchObject({
        completion: 'pending',
        collectible: { balances: { count: 1, amount: 10n }, settlements: { count: 0 }, amount: 10n, value: 0n },
      });
      await expect(collect()).resolves.toMatchObject({ state: 'finished', requests: { found: 0, left: 0 } });
      expect(countItems()).toEqual(['collect']);
      await expect(getTokens(l1, prover)).resolves.toEqual(10n);
    });

    it('notices when someone else settles what it could', async () => {
      const [first, second] = [await addExecuted(), await addExecuted()];
      await prove();
      await mine(5);
      expect(getCollection()).toMatchObject({ collectible: { settlements: { count: 2 } } });
      await settleFromOthers(first);
      await act();
      expect(getCollection()).toMatchObject({ collectible: { settlements: { count: 1 } } });
      expect(getWaiting()).toEqual({ 'not-final': { count: 1, amount: 0n, estimate: 0n, unknownCount: 0 } });
      await collect();
      await expect(isSettled(second)).resolves.toBe(true);
      expect(countItems()).toEqual([1]);
    });

    it('runs once for calls at the same time, and does not run for nothing', async () => {
      await mine();
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'nothing-to-collect' });
      await addRequest('proof-only');
      await prove();
      await mine(5);
      const results = await Promise.all([1, 2, 3].map(() => stack.worker.collectPending()));
      expect(results.map(({ status }) => status)).toEqual(['accepted', 'already-running', 'already-running']);
      await act();
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'already-running' });
      await finishRun();
      expect(countItems()).toEqual([1, 'collect']);
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'nothing-to-collect' });
    });

    it('settles the rest if the vault refuses some, and says so', async () => {
      const [refused, other] = [await addRequest('execution'), await addExecuted()];
      await markExecuted(refused);
      await prove();
      await mine(5);
      expect(getWaiting()).toEqual({ refused: { count: 1, amount: 0n, estimate: 0n, unknownCount: 1 } });
      const run = await collect();
      await expect(isSettled(other)).resolves.toBe(true);
      expect(run).toMatchObject({ state: 'finished', requests: { found: 1, left: 0 } });
      expect(getCollection().completion).toEqual('pending');
    });

    it('sends again what no block has, and follows each transaction', async () => {
      await addRequest('proof-only');
      await prove();
      await mine(5);
      dropsTransactions = true;
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      await mine();
      dropsTransactions = false;
      await expect(finishRun()).resolves.toMatchObject({ state: 'finished' });
      const { transactions } = getCollection().run!;
      expect(transactions.map(({ action, state }) => [action, state])).toContainEqual(['collect', 'included']);
      expect(transactions.filter(({ state }) => state === 'included')).toHaveLength(2);
      expect(transactions.length).toBeGreaterThan(2);
      await passTime(60);
      expect(getCollection().run!.transactions.filter(({ isFinal }) => isFinal)).toHaveLength(transactions.length);
    });

    it('does not pay more than the node does for any transaction, and gives up after some time', async () => {
      await restart({ maxGwei: 50 });
      await addRequest('proof-only');
      await prove();
      for (let i = 0; i < 5; i++) {
        await mineAt(EXPENSIVE);
      }
      expect(getCollection()).toMatchObject({ collectible: { amount: 0n } });
      expect(getWaiting()).toMatchObject({ 'gas-price-limit': { count: 1, amount: 1_000n * AZTEC } });
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await mineAt(EXPENSIVE);
      expect(getCollection().run).toMatchObject({ state: 'running', blockers: [expect.any(String)] });
      dateProvider.setTime(dateProvider.now() + HOUR_S * 1000);
      await stack.worker.sync();
      await l1.cheatCodes.warp((await getL1Time()) + HOUR_S, { silent: true, resetBlockInterval: true });
      await mineAt(EXPENSIVE);
      expect(getCollection().run).toMatchObject({ state: 'incomplete', requests: { found: 1, left: 1 } });
      // Nothing is left of the collection once gas is cheap.
      await mine(20);
      expect(recorded.size).toEqual(0);
    });

    it('does not go on by itself after a restart, nor sends again what it already sent', async () => {
      const [first, second] = [await addRequest('proof-only'), await addExecuted()];
      await prove();
      await mine(5);
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      expect(countItems()).toEqual([2]);
      await restart();
      expect(getCollection().run).toMatchObject({ state: 'interrupted' });
      await act();
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await finishRun();
      await expect(isSettled(first)).resolves.toBe(true);
      await expect(isSettled(second)).resolves.toBe(true);
      expect(countItems()).toEqual([2, 'collect']);

      await restart();
      expect(getCollection().run).toMatchObject({ state: 'finished' });
    });

    it('sends nothing more after a long time without L1', async () => {
      await addRequest('proof-only');
      await prove();
      await mine(5);
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      isFailing = () => true;
      await stack.worker.sync();
      expect(recorded.size).toEqual(0);
      await l1.cheatCodes.warp((await getL1Time()) + HOUR_S, { silent: true, resetBlockInterval: true });
      isFailing = () => false;
      await mine(3);
      expect(getCollection().run).toMatchObject({ state: 'incomplete' });
      expect(recorded.size).toEqual(0);
    });

    it('gives up if no block takes its transactions', async () => {
      await addRequest('proof-only');
      await prove();
      await mine(5);
      dropsTransactions = true;
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      for (let i = 0; i < 8; i++) {
        await l1.cheatCodes.warp((await getL1Time()) + 5 * 60, { silent: true, resetBlockInterval: true });
        await mine();
      }
      expect(recorded.size).toBeGreaterThan(1);
      expect(getCollection().run).toMatchObject({ state: 'incomplete', requests: { found: 1, left: 1 } });
    });

    it('does not say that it still runs once the relayer stops', async () => {
      await addRequest('proof-only');
      await prove();
      await mine(5);
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      await stack.worker.stop();
      expect(getCollection().run).toMatchObject({ state: 'interrupted' });
    });

    it('does not start if it cannot save that', async () => {
      await addRequest('proof-only');
      await prove();
      await mine(5);
      jest.spyOn(stack.store, 'setCollectionRun').mockRejectedValueOnce(new Error('disk full'));
      await expect(stack.worker.collectPending()).rejects.toThrow('disk full');
      await mine(3);
      expect(recorded.size).toEqual(0);
      await expect(collect()).resolves.toMatchObject({ state: 'finished' });
    });

    it('settles again what an L1 reorg undoes while it runs', async () => {
      const request = await addRequest('proof-only');
      await prove();
      await mine(5);
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      await mine();
      await expect(isSettled(request)).resolves.toBe(true);
      await l1.cheatCodes.reorg(1);
      await l1.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      await mineOnly();
      await expect(isSettled(request)).resolves.toBe(false);
      await mine();
      await expect(finishRun()).resolves.toMatchObject({ state: 'finished' });
      await expect(isSettled(request)).resolves.toBe(true);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
    });

    it('goes on with the next batch as soon as a block has one that it had to send again', async () => {
      await restart({ maxBatchItems: 1 });
      const [first, second] = [await addRequest('proof-only'), await addRequest('proof-only')];
      await prove();
      await mine(5);
      dropsTransactions = true;
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      await mine();
      dropsTransactions = false;
      await mine(4);
      const isFirstMined = getCollection().run!.transactions.some(
        ({ state, isFinal }) => state === 'included' && !isFinal,
      );
      expect(isFirstMined).toBe(true);
      await expect(Promise.all([first, second].map(isSettled))).resolves.toEqual([true, true]);
    });

    it('starts although the operator asks in the middle of a pass', async () => {
      await addRequest('proof-only');
      await prove();
      await mine(5);
      let started: Promise<unknown> | undefined;
      isFailing = ({ method }) => {
        started ??= method === 'eth_getBalance' || method === 'eth_call' ? stack.worker.collectPending() : undefined;
        return false;
      };
      await mine();
      await expect(started).resolves.toEqual({ status: 'accepted' });
      await stack.worker.sync();
      expect(recorded.size).toEqual(1);
    });

    it('runs once however close the calls are', async () => {
      await addRequest('proof-only');
      await prove();
      await mine(5);
      jest.spyOn(stack.store, 'setCollectionRun').mockResolvedValue();
      const calls: ReturnType<SettlementWorker['collectPending']>[] = [];
      for (let i = 0; i < 20; i++) {
        calls.push(stack.worker.collectPending());
        await Promise.resolve();
      }
      const accepted = (await Promise.all(calls)).filter(({ status }) => status === 'accepted');
      expect(accepted).toHaveLength(1);
    });

    it('remembers after a restart that it gave up while L1 was down', async () => {
      await addRequest('proof-only');
      await prove();
      await mine(5);
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      isFailing = () => true;
      await stack.worker.sync();
      dateProvider.setTime(dateProvider.now() + HOUR_S * 1000);
      await stack.worker.sync();
      isFailing = () => false;
      await restart();
      expect(getCollection().run).toMatchObject({ state: 'incomplete', endedAt: expect.any(Number) });
    });

    it('says again what is owed if an L1 reorg undoes a collection', async () => {
      const request = await addRequest('proof-only');
      await prove();
      await mine(5);
      const before = await l1.publicClient.getBlockNumber({ cacheTime: 0 });
      await collect();
      expect(getCollection()).toMatchObject({ completion: 'pending', collectible: { amount: 0n } });
      const depth = Number((await l1.publicClient.getBlockNumber({ cacheTime: 0 })) - before);
      await l1.cheatCodes.reorg(depth);
      await l1.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      for (let i = 0; i < depth + 1; i++) {
        await mineOnly();
      }
      await passTime(60);
      await expect(isSettled(request)).resolves.toBe(false);
      expect(getCollection()).toMatchObject({ completion: 'pending', collectible: { amount: 1_000n * AZTEC } });
      await expect(collect()).resolves.toMatchObject({ state: 'finished' });
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
    });

    /** Lets someone else settle a tip of the operator. */
    const addSettledTip = async () => {
      const request = await addRequest('proof-only', { latencyTip: AZTEC });
      await prove();
      await settleFromOthers(request);
    };

    it('collects once from each beneficiary, whatever others settle for it in the meantime', async () => {
      await addSettledTip();
      await mine(5);
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      for (let i = 0; i < 4; i++) {
        await addSettledTip();
        await act();
      }
      await expect(finishRun()).resolves.toMatchObject({ state: 'finished' });
      expect(countItems()).toEqual(['collect']);
      await expect(getTokens(l1, prover)).resolves.toEqual(AZTEC);
      await expect(getClaimable(prover)).resolves.toEqual(4n * AZTEC);
    });

    it('does not collect again if it learns in the middle of a pass that it already did', async () => {
      await addSettledTip();
      await mine(5);
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      expect(countItems()).toEqual(['collect']);
      const before = stack.pool.attempts.getAttempts().map(attempt => ({ ...attempt }));
      await addSettledTip();
      const { number } = await l1.publicClient.getBlock();
      await retryFastUntil(() => (stack.pool.getHeadNumber() ?? 0n) >= number, 'the pool to see the block');
      jest.spyOn(stack.pool.attempts, 'getAttempts').mockReturnValueOnce(before);
      await act();
      await expect(finishRun()).resolves.toMatchObject({ state: 'finished' });
      expect(countItems()).toEqual(['collect']);
    });

    /** Mines what the relayer sent in a block in which the vault always reverts. */
    const revertPending = async () => {
      const vault = l1.contracts.vault;
      const code = await l1.publicClient.getCode({ address: vault.toString() });
      await l1.cheatCodes.etch(vault, '0x5f5ffd');
      await mineOnly();
      await l1.cheatCodes.etch(vault, code!);
      await mineOnly();
    };

    it('gives up on the settlements that keep reverting, and collects the rest', async () => {
      const [request, other] = [await addRequest('proof-only'), await addRequest('proof-only', { latencyTip: AZTEC })];
      await prove();
      await settleFromOthers(other);
      await mine(5);
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      const countReverted = () =>
        getCollection().run!.transactions.filter(({ action, state }) => action === 'settle' && state === 'reverted')
          .length;
      for (let i = 0; i < 12 && countReverted() < 5; i++) {
        await act();
        await revertPending();
        await stack.worker.sync();
      }
      await finishRun();
      const { run } = getCollection();
      expect(countReverted()).toEqual(5);
      expect(run).toMatchObject({ state: 'incomplete', requests: { found: 1, left: 1 } });
      expect(run!.blockers).toContainEqual(expect.stringContaining('5 settlements reverted'));
      await expect(isSettled(request)).resolves.toBe(false);
      await expect(getTokens(l1, prover)).resolves.toEqual(AZTEC);
    });

    it('collects the rest if it cannot read a block again, and says which one', async () => {
      await restart({ maxRequests: 1 });
      const lost = await addRequest('proof-only', { latencyTip: 900n * AZTEC });
      const kept = await addRequest('proof-only');
      await prove();
      brokenBlocks = [1];
      await mine(5);
      expect(getCollection()).toMatchObject({
        completion: 'unknown',
        problems: [expect.stringContaining('Cannot read L2 block 1')],
        collectible: { settlements: { count: 1 } },
      });
      await expect(collect()).resolves.toMatchObject({
        state: 'incomplete',
        blockers: [expect.stringContaining('Cannot read L2 block 1')],
      });
      await expect(isSettled(kept)).resolves.toBe(true);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);

      brokenBlocks = [];
      await passTime(60);
      await passTime(60);
      await expect(collect()).resolves.toMatchObject({ state: 'finished' });
      await expect(isSettled(lost)).resolves.toBe(true);
    });

    it('says that an account cannot pay for a batch', async () => {
      for (let i = 0; i < 4; i++) {
        await addRequest('proof-only');
      }
      await prove();
      await mine(5);
      const { baseFeePerGas } = await l1.publicClient.getBlock();
      await l1.cheatCodes.setBalance(accounts[0], 500_000n * (baseFeePerGas! * 2n + parseGwei('2')));
      await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
      await act();
      expect(getCollection().run).toMatchObject({
        state: 'running',
        blockers: [expect.stringMatching(/enough ETH|cannot pay/)],
      });
      dateProvider.setTime(dateProvider.now() + 2 * HOUR_S * 1000);
      await l1.cheatCodes.warp((await getL1Time()) + 2 * HOUR_S, { silent: true, resetBlockInterval: true });
      await mine();
      expect(getCollection().run!.state).toEqual('incomplete');
      expect(getCollection().run!.blockers).toContainEqual(expect.stringMatching(/enough ETH|cannot pay/));
    });

    it('does not settle what the screening refuses', async () => {
      const [refused, stranger] = [EthAddress.random(), EthAddress.random()];
      await restart({ screening: { maxAddresses: 20, denylist: new Set([refused.toString()]) } });
      const requests = [
        await addRequest('execution', { latencyTip: 500n * AZTEC }),
        await addRequest('execution', { latencyTip: 500n * AZTEC }),
      ];
      await execute(requests[0], refused);
      await execute(requests[1], stranger);
      await prove();
      await mine(5);
      expect(getWaiting()).toMatchObject({ screening: { count: 1, amount: 500n * AZTEC } });
      await expect(collect()).resolves.toMatchObject({ state: 'incomplete', requests: { found: 2, left: 1 } });
      await expect(isSettled(requests[0])).resolves.toBe(false);
      await expect(isSettled(requests[1])).resolves.toBe(true);
      await expect(getTokens(l1, refused)).resolves.toEqual(0n);
      await expect(getTokens(l1, prover)).resolves.toEqual(500n * AZTEC);
    });

    describe('with more tips than the store has room for', () => {
      const VALUABLE = 1_000n * AZTEC;

      /** Adds many tips that are worth less than their gas, and some that are not. The store has room for four. */
      const addFlood = async () => {
        await restart({ maxRequests: 8, minAmountWei: 0n, maxAgeS: 0 });
        const requests: CapturedRequest[] = [];
        for (let i = 0; i < 14; i++) {
          requests.push(await addRequest('proof-only', { latencyTip: i % 7 === 3 ? VALUABLE : 1n }));
        }
        await stack.store.commitToProof({
          prover,
          fromCheckpoint: CheckpointNumber(1),
          toCheckpoint: CheckpointNumber(chain.length),
        });
        return requests;
      };

      it('settles the valuable ones by itself, and executions go on', async () => {
        const requests = await addFlood();
        const execution = await addRequest('execution');
        expect(stack.store.isFull).toBe(false);
        await expect(stack.store.retain(execution.id, { needsRoom: true })).resolves.toMatchObject({ attempted: true });
        await stack.store.release(execution.id);
        await prove();
        await mine(12);
        const settled = await Promise.all(requests.map(isSettled));
        expect(settled).toEqual(requests.map((_, i) => i % 7 === 3));
        await expect(getTokens(l1, prover)).resolves.toEqual(2n * VALUABLE);
        await passTime(60);
        const { completion, isComplete } = getCollection();
        expect({ completion, isComplete }).toEqual({ completion: 'pending', isComplete: true });
        expect(getWaiting().deferred.unknownCount).toBeGreaterThan(5);
        const { 'aztec.relayer.settlement.tip_count': tips } = await metrics.collect();
        const deferred = tips.find(({ attributes }) => attributes[Attributes.STATUS] === 'won_deferred')!;
        expect(deferred.value).toEqual(getWaiting().deferred.count);
        expect(stack.store.isFull).toBe(false);
      });

      it('finds all of them again in a collection, also if a restart interrupts it', async () => {
        const requests = await addFlood();
        await prove();
        await mine(6);
        await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
        await act();
        await mine(6);
        const { count } = getWaiting().deferred;
        await restart();
        expect(getCollection().run).toMatchObject({ state: 'interrupted' });
        await act();
        expect(getWaiting().deferred.count).toEqual(count);
        await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
        for (let i = 0; i < 40 && getCollection().run?.state === 'running'; i++) {
          await mine();
          expect((await stack.store.getSize()).tipRequests).toBeLessThanOrEqual(4);
        }
        expect(getCollection().run).toMatchObject({ state: 'finished', blockers: [] });
        await expect(Promise.all(requests.map(isSettled))).resolves.toEqual(requests.map(() => true));
        await expect(getTokens(l1, prover)).resolves.toEqual(2n * VALUABLE + 12n);
        await passTime(60);
        await passTime(60);
        expect(getCollection()).toMatchObject({ completion: 'done' });
      });

      it('also settles the tips that take the room of the ones that it has to find again', async () => {
        const requests = await addFlood();
        await prove();
        await mine(8);
        const first = chain.length + 1;
        for (let i = 0; i < 4; i++) {
          requests.push(await addRequest('proof-only', { latencyTip: 2n }));
        }
        await stack.store.commitToProof({
          prover,
          fromCheckpoint: CheckpointNumber(first),
          toCheckpoint: CheckpointNumber(chain.length),
        });
        await stack.store.markTips();
        expect(stack.store.hasRoomForTips).toBe(false);
        // They are not proven when it starts.
        await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
        await mine(2);
        await prove();
        await expect(finishRun()).resolves.toMatchObject({ state: 'finished' });
        await expect(Promise.all(requests.map(isSettled))).resolves.toEqual(requests.map(() => true));
      });

      it('finds the others again if it cannot read one of their blocks', async () => {
        const requests = await addFlood();
        await prove();
        await mine(8);
        const [broken] = await stack.store.getDeferredBlocks(1);
        brokenBlocks = [broken.blockNumber];
        const run = await collect();
        expect(run).toMatchObject({ state: 'incomplete' });
        expect(run!.blockers).toContainEqual(expect.stringContaining(`Cannot read L2 block ${broken.blockNumber}`));
        const settled = await Promise.all(requests.map(isSettled));
        expect(settled).toEqual(requests.map((_, i) => i !== broken.blockNumber - 1));
      });

      it('leaves for another time the tips that take the room after it starts', async () => {
        await addFlood();
        await prove();
        await mine(8);
        await expect(stack.worker.collectPending()).resolves.toEqual({ status: 'accepted' });
        await act();
        const late: CapturedRequest[] = [];
        for (let i = 0; i < 8; i++) {
          late.push(await addRequest('proof-only', { latencyTip: 5n }));
        }
        await prove();
        // They leave no room for the ones that it still has to find, so it goes on for a while.
        await finishRun();
        await passTime(HOUR_S / 2);
        await expect(finishRun()).resolves.toMatchObject({ state: 'incomplete' });
        await expect(Promise.all(late.map(isSettled))).resolves.toEqual(late.map(() => false));
        expect(getCollection().run!.transactions.filter(({ action }) => action === 'collect')).toHaveLength(1);
      });

      it('says that the node does not have their blocks, and tries again the next time', async () => {
        const requests = await addFlood();
        await prove();
        await mine(8);
        hasOldBlocks = false;
        await expect(collect()).resolves.toMatchObject({ state: 'incomplete', blockers: [expect.any(String)] });
        await passTime(60);
        await passTime(60);
        expect(getCollection().completion).toEqual('pending');
        expect(getWaiting()['block-missing'].count).toBeGreaterThan(5);
        hasOldBlocks = true;
        await expect(collect()).resolves.toMatchObject({ state: 'finished' });
        await expect(Promise.all(requests.map(isSettled))).resolves.toEqual(requests.map(() => true));
      });
    });

    describe('to say what is left', () => {
      it('knows nothing before it reads L1, nor after it stops or L1 fails, and does not say zero', async () => {
        await mine();
        expect(getCollection()).toMatchObject({ completion: 'done', collectible: { amount: 0n } });
        isFailing = ({ method }) => method === 'eth_getBlockByNumber';
        await mineOnly();
        await stack.worker.sync();
        expect(getCollection()).toMatchObject({ completion: 'unknown', isComplete: false });
        expect(getCollection().problems).not.toEqual([]);
        isFailing = () => false;
        await mine();
        expect(getCollection()).toMatchObject({ completion: 'done', problems: [] });

        dateProvider.setTime(dateProvider.now() + HOUR_S * 1000);
        expect(getCollection()).toMatchObject({ completion: 'unknown', isComplete: false });
        await stack.worker.stop();
        expect(getCollection()).toMatchObject({ completion: 'unknown', isComplete: false });
        expect(getCollection().collectible).toBeUndefined();
        await expect(stack.worker.collectPending()).rejects.toThrow('not running');
      });

      it('counts a tip as possible from the commitment to the proof until who won it is final', async () => {
        await addRequest('proof-only');
        await mine();
        expect(getCollection()).toMatchObject({ completion: 'done' });
        await stack.store.commitToProof({
          prover,
          fromCheckpoint: CheckpointNumber(1),
          toCheckpoint: CheckpointNumber(1),
        });
        await mine();
        const possible = { count: 1, amount: 0n, estimate: 1_000n * AZTEC, unknownCount: 0 };
        expect(getCollection()).toMatchObject({ completion: 'pending', collectible: { amount: 0n } });
        expect(getWaiting()).toEqual({ 'tip-undecided': possible });

        await prove(EthAddress.random());
        await act();
        expect(getWaiting()).toEqual({ 'tip-undecided': possible });
        await mine(5);
        expect(getCollection()).toMatchObject({ completion: 'done', waiting: [] });
      });

      it('counts the blocks of tips that it dropped, without an amount', async () => {
        await restart({ maxRequests: 1 });
        await addRequest('proof-only', { latencyTip: 900n * AZTEC });
        await addRequest('proof-only');
        await prove();
        await act();
        expect(getWaiting()).toEqual({
          'tip-undecided': { count: 2, amount: 0n, estimate: 1_000n * AZTEC, unknownCount: 1 },
        });
        await mine(5);
        expect(getWaiting()).toEqual({
          deferred: { count: 1, amount: 0n, estimate: 0n, unknownCount: 1 },
        });
      });

      it('does not say that it is done if the node does not have the blocks that its prover proved', async () => {
        await addRequest('proof-only');
        await prove();
        chain.provenBlock = 0;
        await act();
        expect(getCollection()).toMatchObject({ completion: 'unknown', isComplete: false });
        chain.provenBlock = chain.length;
        await mine();
        expect(getCollection()).toMatchObject({ completion: 'pending', isComplete: true });
      });

      it('never says that it is done while it finds again a tip that it dropped', async () => {
        await restart({ maxRequests: 1 });
        await addRequest('proof-only');
        await addRequest('execution', { relayTip: 5_000n * AZTEC });
        await prove();
        for (let i = 0; i < 6; i++) {
          await mineOnly();
          await retryFastUntil(async () => {
            await stack.worker.sync();
            expect(getCollection().completion).not.toEqual('done');
            return getCollection().l1Block?.number === (await l1.publicClient.getBlockNumber({ cacheTime: 0 }));
          }, 'the worker to see the block');
        }
        expect(getCollection()).toMatchObject({ collectible: { settlements: { count: 1 } } });
      });

      it('does not say that it is done if a prover committed to blocks that the relayer does not have yet', async () => {
        await addRequest('execution');
        await mine();
        expect(getCollection()).toMatchObject({ completion: 'done' });
        await stack.store.commitToProof({
          prover,
          fromCheckpoint: CheckpointNumber(1),
          toCheckpoint: CheckpointNumber(2),
        });
        await mine();
        expect(getCollection()).toMatchObject({ completion: 'unknown', isComplete: false });
      });

      it('is not done from the moment in which a prover commits to a proof, and looks again on the same L1 block', async () => {
        await restart({ maxRequests: 1 });
        await addRequest('proof-only', { latencyTip: 900n * AZTEC });
        await addRequest('proof-only');
        await mine();
        expect(getCollection()).toMatchObject({ completion: 'done' });
        await stack.store.commitToProof({
          prover,
          fromCheckpoint: CheckpointNumber(1),
          toCheckpoint: CheckpointNumber(1),
        });
        // The store dropped the only request of that proof.
        expect(getCollection().completion).toEqual('unknown');
        await stack.worker.sync();
        expect(getCollection().completion).toEqual('pending');
        expect(getWaiting()).toEqual({ 'tip-undecided': { count: 1, amount: 0n, estimate: 0n, unknownCount: 1 } });
      });

      it('counts once a tip that someone settled before its proof is final', async () => {
        const request = await addRequest('proof-only');
        // Without another block, since the proof is final soon after it.
        await chain.proveAs(prover, l1.rollupCheatCodes, rollup);
        await settleFromOthers(request);
        await act();
        expect(getCollection()).toMatchObject({ collectible: { balances: { count: 1, amount: 1_000n * AZTEC } } });
        expect(getWaiting()).toEqual({ 'not-final': { count: 1, amount: 0n, estimate: 0n, unknownCount: 0 } });
      });

      it('is not done from the moment in which there is something new', async () => {
        await mine();
        expect(getCollection()).toMatchObject({ completion: 'done' });
        await addExecuted();
        expect(getCollection().completion).not.toEqual('done');
      });

      it('says that an account cannot pay for the gas limit of a transaction', async () => {
        await addRequest('proof-only');
        await prove();
        await mine(5);
        const { baseFeePerGas } = await l1.publicClient.getBlock();
        await l1.cheatCodes.setBalance(accounts[0], 100_000n * (baseFeePerGas! + parseGwei('2')));
        await mine();
        expect(getWaiting()).toMatchObject({ 'no-funds': { count: 1 } });
      });

      it('says that no account can pay for a transaction', async () => {
        await addRequest('proof-only');
        await prove();
        await mine(5);
        await l1.cheatCodes.setBalance(accounts[0], 1n);
        await mine();
        expect(getCollection()).toMatchObject({ collectible: { amount: 0n } });
        expect(getWaiting()).toMatchObject({ 'no-funds': { count: 1, amount: 1_000n * AZTEC } });
      });
    });
  });

  describe('when others act first', () => {
    it('drops what someone else settled right before, and settles the rest', async () => {
      const [first, second] = [await addExecuted(), await addExecuted()];
      await prove();
      dropsTransactions = true;
      await act();
      expect(countItems()).toEqual([2]);
      await settleFromOthers(first);
      dropsTransactions = false;
      await mine(3);
      expect(countItems()).toEqual([2, 1]);
      await expect(isSettled(second)).resolves.toBe(true);
      const [before, after] = getSent();
      expect(after.nonce).toEqual(before.nonce);
      expect(after.maxFeePerGas).toBeGreaterThan(before.maxFeePerGas!);
    });

    it('does not send a batch if L1 has another block after its simulation', async () => {
      const [first, second] = [await addExecuted(), await addExecuted()];
      await prove();
      const items = [{ core: first.core, witness: await getWitness(first) }];
      onSimulate = async () => {
        onSimulate = undefined;
        await sendFromOthers(l1.contracts.vault.toString(), encodeSettle(items));
      };
      await stack.worker.sync();
      expect(recorded.size).toEqual(0);
      await mine(3);
      expect(countItems()).toEqual([1]);
      await expect(isSettled(second)).resolves.toBe(true);
    });

    it('collects what is left if someone else settled everything', async () => {
      const request = await addRequest('proof-only');
      await prove();
      await settleFromOthers(request);
      await expect(getClaimable(prover)).resolves.toEqual(1_000n * AZTEC);
      await mine(3);
      expect(countItems()).toEqual(['collect']);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
      await passTime(60);
      await mine(3);
      await expect(isStored(request)).resolves.toBe(false);
    });

    it('waits to collect until the balance is old, also across restarts', async () => {
      await restart({ minAmountWei: 10n ** 30n });
      const request = await addRequest('proof-only');
      await prove();
      await settleFromOthers(request);
      await mine(3);
      await passTime(6 * DAY_S);
      await restart();
      await act();
      expect(recorded.size).toEqual(0);
      await passTime(DAY_S);
      expect(countItems()).toEqual(['collect']);
    });
  });

  describe('after an L1 reorg', () => {
    it('settles again, and forgets the request only once that is final', async () => {
      const request = await addExecuted();
      await prove();
      await mine(2);
      await act();
      await mineOnly();
      await expect(isSettled(request)).resolves.toBe(true);
      await expect(isStored(request)).resolves.toBe(true);

      const { blockNumber } = await getSettlementBlock(request);
      const depth = Number((await l1.publicClient.getBlockNumber({ cacheTime: 0 })) - blockNumber + 1n);
      await l1.cheatCodes.reorg(depth);
      await l1.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      await expect(isSettled(request)).resolves.toBe(false);
      for (let i = 0; i < depth + 1; i++) {
        await mineOnly();
      }
      await passTime(60);
      await mine(4);
      await expect(isSettled(request)).resolves.toBe(true);
      await passTime(60);
      await mine(2);
      await expect(isStored(request)).resolves.toBe(false);
      const { blockNumber: settledAt } = await getSettlementBlock(request);
      expect((await l1.publicClient.getBlock({ blockTag: 'finalized' })).number).toBeGreaterThanOrEqual(settledAt);
    });

    const getSettlementBlock = async ({ id }: CapturedRequest) => {
      const logs = await l1.publicClient.getLogs({ address: l1.contracts.vault.toString(), fromBlock: 0n });
      const [event] = parseEventLogs({
        abi: RelayVaultAbi,
        eventName: 'RequestSettled',
        args: { requestId: id.toString() },
        logs,
      });
      return event;
    };
  });

  describe('with screening', () => {
    const stranger = EthAddress.random();
    let service: FakeScreeningService;

    beforeEach(async () => {
      service = await FakeScreeningService.start();
    });

    afterEach(async () => {
      await service.stop();
    });

    const useScreening = ({ denylist, hasService = true }: { denylist?: EthAddress[]; hasService?: boolean } = {}) =>
      restart({
        screening: {
          maxAddresses: 20,
          denylist: denylist && new Set(denylist.map(String)),
          service: hasService ? { url: new SecretValue(service.url) } : undefined,
        },
      });

    /** Adds a request that someone else executed, with a tip that our prover wins. */
    const addOfOthers = async (forPayee = stranger) => {
      const request = await addRequest('execution', { latencyTip: 500n * AZTEC });
      await execute(request, forPayee);
      return request;
    };

    /** Leaves the requests ready to be settled, with the tips won for good. */
    const proveAndPass = async (seconds = HOUR_S) => {
      await prove();
      await sendFromOthers(l1.contracts.vault.toString(), RECORD_PROOF);
      await passTime(seconds);
    };

    /** Gives time to the service to answer, and to the relayer to use what it said. */
    const mineUntil = (condition: () => Promise<boolean>) =>
      retryFastUntil(async () => {
        await mine();
        return await condition();
      }, 'the relayer to settle');

    it('leaves out the requests of others whose payee is refused, and settles the rest', async () => {
      await useScreening();
      const refused = EthAddress.random();
      service.refused.add(refused.toString());
      const [own, accepted, left] = [await addExecuted(), await addOfOthers(), await addOfOthers(refused)];
      await proveAndPass();
      await mineUntil(async () => (await isSettled(own)) && (await isSettled(accepted)));
      await mine(10);
      await expect(isSettled(left)).resolves.toBe(false);
      await expect(getTokens(l1, refused)).resolves.toEqual(0n);
      // Neither the payees of the operator nor any address twice.
      expect(new Set(service.asked)).toEqual(new Set([stranger.toString(), refused.toString()]));
      expect(service.asked).toHaveLength(2);
      expect(stack.worker.getHealth().isWorking).toBe(true);

      // Anyone can settle it, and then the operator collects its tip.
      await settleFromOthers(left);
      await mineUntil(async () => (await getTokens(l1, prover)) === 1_000n * AZTEC);
    });

    it('sends no address anywhere with only a list', async () => {
      await useScreening({ denylist: [stranger], hasService: false });
      const other = EthAddress.random();
      const [listed, accepted] = [await addOfOthers(), await addOfOthers(other)];
      await proveAndPass();
      await mine(3);
      await expect(isSettled(accepted)).resolves.toBe(true);
      await expect(isSettled(listed)).resolves.toBe(false);
      expect(service.requests).toEqual([]);
    });

    it('does not tell the service about a payee in the list', async () => {
      await useScreening({ denylist: [stranger] });
      const listed = await addOfOthers();
      await proveAndPass();
      await mine(5);
      await expect(isSettled(listed)).resolves.toBe(false);
      expect(service.requests).toEqual([]);
    });

    it('settles what is owed to the operator while the service does not answer', async () => {
      await useScreening();
      service.respond = () => {};
      const [own, ofOthers] = [await addExecuted(), await addOfOthers()];
      await proveAndPass();
      await mine(2);
      await expect(isSettled(own)).resolves.toBe(true);
      await expect(isSettled(ofOthers)).resolves.toBe(false);
      expect(stack.worker.getHealth().isWorking).toBe(true);
    });

    it('asks again a service that failed after some time, and not in every block', async () => {
      await useScreening();
      service.respond = res => res.writeHead(400).end();
      const ofOthers = await addOfOthers();
      await proveAndPass();
      await retryFastUntil(() => service.requests.length > 0, 'the first question');
      await mine(10);
      expect(service.requests).toHaveLength(1);
      expect(stack.worker.getHealth()).toMatchObject({ isWorking: true, lastError: undefined });

      service.respond = undefined;
      await passTime(HOUR_S);
      await mineUntil(() => isSettled(ofOthers));
      expect(service.requests).toHaveLength(2);
    });

    describe('when an answer gets too old during a pass', () => {
      /** Runs something after a simulation of a transaction for the vault. */
      const afterSimulation = async (run: () => void) => {
        let count = 0;
        onSimulate = () => {
          if (JSON.stringify(rpc.requests.at(-1)!.params).includes('maxFeePerGas')) {
            count++;
            run();
          }
          return Promise.resolve();
        };
        await retryFastUntil(async () => {
          await act();
          return count > 0;
        }, 'a simulation');
        onSimulate = undefined;
      };

      beforeEach(async () => {
        await useScreening();
        await restart({ minAmountWei: 10n ** 30n });
        isExecutionWaiting = true;
      });

      it('does not settle early what was in the same batch', async () => {
        const old = await addOfOthers();
        await proveAndPass(WEEK_S);
        const own = await addExecuted();
        await prove();
        isExecutionWaiting = false;
        await afterSimulation(() => dateProvider.advanceTime(HOUR_S));
        expect(getSent()).toEqual([]);

        await mineUntil(async () => (await isSettled(old)) && (await isSettled(own)));
        expect(countItems()[0]).toEqual(2);
      });

      it('does not sign if that happens after the last simulation', async () => {
        const request = await addOfOthers();
        await proveAndPass(WEEK_S);
        isExecutionWaiting = false;
        // The last thing that it asks L1 is whether there is another block.
        let isSimulated = false;
        isFailing = ({ method, params }) => {
          isSimulated ||= method === 'eth_simulateV1' && JSON.stringify(params).includes('maxFeePerGas');
          if (isSimulated && method === 'eth_getBlockByNumber') {
            dateProvider.advanceTime(HOUR_S);
          }
          return false;
        };
        await retryFastUntil(async () => {
          await act();
          return isSimulated;
        }, 'a simulation');
        expect(getSent()).toEqual([]);
        isFailing = () => false;
        await mineUntil(() => isSettled(request));
      });

      it('does not wait as if the vault had refused the batch', async () => {
        const request = await addOfOthers();
        await proveAndPass(WEEK_S);
        isExecutionWaiting = false;
        await afterSimulation(() => dateProvider.advanceTime(HOUR_S));
        expect(getSent()).toEqual([]);
        await mine(5);
        await expect(isSettled(request)).resolves.toBe(true);
      });
    });

    it('does not count what is held back in the amount that makes it time to settle', async () => {
      await useScreening({ denylist: [stranger], hasService: false });
      const own = await addExecuted();
      await prove();
      await restart({ minAmountWei: 10n ** 30n });
      await mine(2);
      const getOwed = async () => Number((await metrics.collect())['aztec.relayer.settlement.owed'][0].value);
      const ownValue = await getOwed();
      const listed = await addOfOthers();
      await proveAndPass(HOUR_S);
      const total = await getOwed();
      expect(total).toBeGreaterThan(ownValue);

      await restart({ minAmountWei: BigInt(Math.floor(((ownValue + total) / 2) * 1e18)) });
      await mine(5);
      expect(getSent()).toEqual([]);
      await restart({ minAmountWei: BigInt(Math.floor(ownValue * 0.99 * 1e18)) });
      await mine(2);
      await expect(isSettled(own)).resolves.toBe(true);
      await expect(isSettled(listed)).resolves.toBe(false);
    });

    it('does not settle the others early because of an old request that is held back', async () => {
      await useScreening({ denylist: [stranger], hasService: false });
      await restart({ minAmountWei: 10n ** 30n });
      const listed = await addOfOthers();
      await proveAndPass(WEEK_S);
      const own = await addExecuted();
      await prove();
      await mine(5);
      expect(getSent()).toEqual([]);
      await expect(isSettled(own)).resolves.toBe(false);
      await expect(isSettled(listed)).resolves.toBe(false);
    });
  });

  describe('of the accounts', () => {
    it('leaves them to the executions that wait for one', async () => {
      const request = await addExecuted();
      await prove();
      isExecutionWaiting = true;
      await mine(2);
      expect(recorded.size).toEqual(0);
      isExecutionWaiting = false;
      await mine(2);
      await expect(isSettled(request)).resolves.toBe(true);
    });

    it('does not wait forever for executions that are never sent, once it is overdue', async () => {
      const request = await addExecuted();
      isExecutionWaiting = true;
      await prove();
      await passTime(WEEK_S);
      await mine(2);
      expect(recorded.size).toEqual(0);
      await mine(30);
      await expect(isSettled(request)).resolves.toBe(true);
    });

    it('gives way to an execution that comes during the simulation', async () => {
      const request = await addExecuted();
      await prove();
      onSimulate = () => {
        // Only the simulations of a transaction with an account have fees.
        const { params } = rpc.requests.at(-1)!;
        isExecutionWaiting ||= JSON.stringify(params).includes('maxFeePerGas');
        return Promise.resolve();
      };
      await act();
      expect(isExecutionWaiting).toBe(true);
      expect(recorded.size).toEqual(0);
      onSimulate = undefined;
      isExecutionWaiting = false;
      // There is still time for the same block.
      await act();
      expect(recorded.size).toEqual(1);
      await mine();
      await expect(isSettled(request)).resolves.toBe(true);
    });

    it('does not take the nonce of a transaction with which an execution will be tried again', async () => {
      const request = await addExecuted();
      await prove();
      heldAccounts = [accounts[0]];
      await mine(2);
      expect(recorded.size).toEqual(0);

      await restart({ accounts: 2 });
      await mine(2);
      await expect(isSettled(request)).resolves.toBe(true);
      expect([...recorded.values()].map(({ sender }) => sender.toString())).toEqual([accounts[1].toString()]);
    });

    it('does not take the last free one', async () => {
      await restart({ accounts: 2 });
      const request = await addExecuted();
      await prove();
      await retryFastUntil(() => stack.pool.getFreeAccounts().length === 2, 'the accounts');
      const lease = await stack.pool.tryAcquireLease({
        requirement: { gasLimit: 100_000n, blobCount: 0 },
        expiresInMs: WEEK_S * 1000,
      });
      await mine(2);
      expect(recorded.size).toEqual(0);
      lease![Symbol.dispose]();
      await mine(2);
      await expect(isSettled(request)).resolves.toBe(true);
    });
  });

  describe('when an account stops working', () => {
    /** Leaves a settlement from the second account that no block has. */
    const missSettlement = async () => {
      const [other, sender] = accounts;
      await l1.cheatCodes.setBalance(other, 10n ** 18n);
      await restart({ accounts: 2 });
      await retryFastUntil(() => stack.pool.getFreeAccounts().length === 2, 'the accounts');
      const request = await addExecuted();
      await prove();
      dropsTransactions = true;
      await act();
      expect([...recorded.values()].map(attempt => attempt.sender.toString())).toEqual([sender.toString()]);
      return { request, sender, other };
    };

    it('settles with another one if someone else used its nonce', async () => {
      const { request, sender, other } = await missSettlement();
      const stranger = privateKeyToAccount(keys[1]);
      const serializedTransaction = await stranger.signTransaction({
        chainId: l1.deployment.l1ChainId,
        to: sender.toString(),
        nonce: getSent()[0].nonce,
        gas: 21_000n,
        maxFeePerGas: parseGwei('200'),
        maxPriorityFeePerGas: parseGwei('10'),
      });
      await l1.publicClient.sendRawTransaction({ serializedTransaction });
      dropsTransactions = false;
      await mine(6);
      await expect(isSettled(request)).resolves.toBe(true);
      expect([...recorded.values()].at(-1)!.sender.toString()).toEqual(other.toString());
    });

    it.each([
      ['has no ETH left', 1n],
      ['has too little ETH for the batch', 1_000_000n],
    ])('settles with another one if it %s', async (_, gas) => {
      const { request, sender } = await missSettlement();
      const { nextBlock } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
      await l1.cheatCodes.setBalance(sender, gas * nextBlock.baseFee);
      dropsTransactions = false;
      await mine(6);
      await expect(isSettled(request)).resolves.toBe(true);
    });

    it('settles with another one if it cannot pay for the priority fee', async () => {
      const { request, sender } = await missSettlement();
      dropsTransactions = false;
      const baseFee = parseGwei('0.01');
      await l1.cheatCodes.setBalance(sender, 20_000_000n * baseFee);
      for (let i = 0; i < 6; i++) {
        await l1.cheatCodes.setNextBlockBaseFeePerGas(baseFee);
        await mine();
      }
      await expect(isSettled(request)).resolves.toBe(true);
    });

    it('settles with another one if an execution has to use it again', async () => {
      const { request, sender, other } = await missSettlement();
      dropsTransactions = false;
      heldAccounts = [sender];
      await mine(6);
      await expect(isSettled(request)).resolves.toBe(true);
      expect([...recorded.values()].at(-1)!.sender.toString()).toEqual(other.toString());
    });

    it('settles with another one if the operator removed it', async () => {
      const { request, other } = await missSettlement();
      dropsTransactions = false;
      await restart({ accounts: 1 });
      await mine(6);
      await expect(isSettled(request)).resolves.toBe(true);
      expect([...recorded.values()].at(-1)!.sender.toString()).toEqual(other.toString());
    });

    it('does not blame a request for an account without enough ETH', async () => {
      const request = await addExecuted();
      await prove();
      const { nextBlock } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
      await l1.cheatCodes.setBalance(accounts[0], 60_000n * (nextBlock.baseFee + parseGwei('2')));
      await mine();
      expect(recorded.size).toEqual(0);
      await l1.cheatCodes.setBalance(accounts[0], 10n ** 18n);
      await mine(2);
      await expect(isSettled(request)).resolves.toBe(true);
    });
  });

  describe('when it cannot know', () => {
    const isConsumedSelector = toFunctionSelector('hasMessageBeenConsumedAtEpoch(uint256,uint256)');
    const provenSelector = toFunctionSelector('getProvenCheckpointNumber()');

    it.each([
      ['all calls fail', 'eth_call'],
      ['the simulations fail', 'eth_simulateV1'],
      ['no block can be read', 'eth_getBlockByNumber'],
      ['it cannot tell what is settled', isConsumedSelector],
    ])('does not send nor forget anything while %s', async (_, failing) => {
      const settled = await addExecuted();
      const open = await addExecuted();
      await prove();
      await settleFromOthers(settled);
      isFailing = ({ method, params }) => method === failing || JSON.stringify(params).includes(failing);
      await mineOnly();
      await stack.worker.sync();
      await passWithoutPool(2 * DAY_S);
      await stack.worker.sync();
      expect(recorded.size).toEqual(0);
      await expect(isStored(settled)).resolves.toBe(true);
      await expect(isStored(open)).resolves.toBe(true);
      expect(stack.worker.getHealth()).toMatchObject({ isWorking: false });
      expect(JSON.stringify(stack.worker.getHealth())).not.toContain(rpc.url);

      isFailing = () => false;
      await passTime(60);
      await mine(3);
      await expect(isSettled(open)).resolves.toBe(true);
      await expect(isStored(settled)).resolves.toBe(false);
      expect(stack.worker.getHealth()).toMatchObject({ isWorking: true });
    });

    it('does not miss a won tip because it could not read who proved it', async () => {
      const request = await addRequest('proof-only');
      await prove();
      isFailing = ({ params }) => JSON.stringify(params).includes(provenSelector);
      await mine(4);
      expect(recorded.size).toEqual(0);
      isFailing = () => false;
      await mine(3);
      await expect(isSettled(request)).resolves.toBe(true);
    });

    const passWithoutPool = async (seconds: number) => {
      await l1.cheatCodes.warp((await getL1Time()) + seconds, { silent: true, resetBlockInterval: true });
      await mineOnly();
    };
  });

  describe('of a request that owes nothing', () => {
    it('forgets it once its deadline is final, unless one of its transactions is in the journal', async () => {
      const failed = await addRequest('execution');
      const reverted = await addRequest('execution');
      await stack.store.retain(failed.id);
      await stack.store.retain(reverted.id);
      histories.set(reverted.id.toString(), { attempts: 1, publicAttempts: 1, isPending: false, wasMined: true });
      await prove();
      await mine(3);
      await expect(isStored(failed)).resolves.toBe(true);
      await passTime(13 * HOUR_S);
      await passTime(120);
      await expect(isStored(failed)).resolves.toBe(false);
      await expect(isStored(reverted)).resolves.toBe(true);

      histories.clear();
      await passTime(120);
      await passTime(120);
      await expect(isStored(reverted)).resolves.toBe(false);
      expect(recorded.size).toEqual(0);
    });

    it('does not settle a request while an execution of the relayer can still change', async () => {
      const request = await addExecuted();
      await prove();
      histories.set(request.id.toString(), { attempts: 1, publicAttempts: 1, isPending: true, wasMined: false });
      await passTime(60);
      expect(recorded.size).toEqual(0);
      histories.clear();
      await passTime(60);
      await expect(isSettled(request)).resolves.toBe(true);
    });

    it('forgets a pruned request once no block can include it again', async () => {
      const request = await addRequest('execution');
      await stack.store.retain(request.id);
      const block = { number: BlockNumber.ZERO, hash: genesisHash.toString() };
      const checkpoint = { number: CheckpointNumber.ZERO, hash: GENESIS_CHECKPOINT_HEADER_HASH.toString() };
      const genesis = { block, checkpoint };
      await stack.store.prune({ type: 'chain-pruned', block, checkpointed: genesis, proven: genesis });
      const finalizeAt = (seconds: number) =>
        stack.store.finalize({ type: 'chain-finalized', block, checkpoint }, BigInt(seconds));
      const start = await getL1Time();
      await finalizeAt(start + DAY_S);
      await restart();
      await passTime(DAY_S);
      await expect(isStored(request)).resolves.toBe(true);
      await finalizeAt(start + 2 * DAY_S);
      await passTime(DAY_S);
      await expect(isStored(request)).resolves.toBe(false);
    });
  });

  it('still settles and collects for a payee that the operator replaced', async () => {
    const request = await addExecuted();
    await prove();
    await restart({ payee: EthAddress.random() });
    await mine(3);
    await expect(isSettled(request)).resolves.toBe(true);
    await expect(getTokens(l1, payee)).resolves.toBeGreaterThan(0n);
  });

  describe('of the tips of proofs that others record', () => {
    // Nothing is due for a while, so that a settlement does not tell the vault about the proof.
    beforeEach(() => restart({ minAmountWei: 10n ** 30n }));

    it('sends nothing for a proof that the vault does not know, however much it pays', async () => {
      const request = await addRequest('proof-only', { latencyTip: 100_000n * AZTEC });
      await prove();
      await mine(6);
      await restart();
      await mine(6);
      await proveLater();
      await mine(6);
      expect(recorded.size).toEqual(0);
      await expect(isSettled(request)).resolves.toBe(false);
    });

    it('settles and collects a tip long after the proof forwarder recorded the proof', async () => {
      const forwarder = await deployRecordingForwarder(l1);
      const request = await addRequest('proof-only');
      await prove();
      const { proven } = await rollup.getTips();
      await sendFromOthers(forwarder.toString(), encodeProofSubmission(proven));
      await proveLater();
      await mine(4);
      expect(recorded.size).toEqual(0);
      await passTime(WEEK_S);
      await mine(3);
      await expect(isSettled(request)).resolves.toBe(true);
      await expect(getTokens(l1, prover)).resolves.toEqual(1_000n * AZTEC);
      expect(countItems()).toEqual([1, 'collect']);
    });
  });

  describe('with a transaction of an earlier version that records a proof', () => {
    /** Leaves in the journal a transaction that an earlier version signed, and returns it. */
    const signRecord = async () => {
      await retryFastUntil(() => stack.pool.getFreeAccounts().length > 0, 'the account');
      const block = await l1.publicClient.getBlock();
      const maxFeePerGas = parseGwei('50');
      using lease = await stack.pool.tryAcquireLease({
        requirement: { gasLimit: 700_000n, blobCount: 0 },
        expiresInMs: 60_000,
      });
      const { attempt, serializedTransaction } = await lease!.signForMempool({
        to: l1.contracts.vault.toString(),
        data: RECORD_PROOF,
        gasLimit: 700_000n,
        maxFeePerGas,
        maxPriorityFeePerGas: parseGwei('1'),
        target: { blockNumber: block.number + 1n, parentHash: block.hash },
        role: 'vault',
        work: [{ key: `record-proof:${chain.length}@${accounts[0]}` }],
      });
      return { ...attempt, serializedTransaction };
    };

    beforeEach(async () => {
      await restart({ minAmountWei: 10n ** 30n });
      await addRequest('proof-only');
      await prove();
    });

    it('does not send it again, and settles with its nonce if no block has it', async () => {
      const { nonce, maxFeePerGas, hash } = await signRecord();
      await restart();
      await mine(6);
      expect(getSent()).toEqual([]);
      expect(stack.pool.attempts.getAttempts()).toMatchObject([{ hash, state: { type: 'missed' } }]);

      await restart({ minAmountWei: 0n });
      await mine(2);
      expect(countItems()).toEqual([1, 'collect']);
      const [settlement] = getSent();
      expect(settlement.nonce).toEqual(nonce);
      expect(settlement.maxFeePerGas! * 10n).toBeGreaterThanOrEqual(maxFeePerGas * 11n);
      await passTime(60);
      await passTime(60);
      expect(countItems()).toEqual([1, 'collect']);
      expect(stack.pool.attempts.getAttempts()).toEqual([]);
      recorded.delete(hash);
    });

    it('goes on with the next nonce if a block has it', async () => {
      const { nonce, hash, serializedTransaction } = await signRecord();
      await stack.stop();
      await l1.publicClient.sendRawTransaction({ serializedTransaction });
      await mineOnly();
      await expect(l1.publicClient.getTransactionReceipt({ hash })).resolves.toMatchObject({ status: 'success' });
      stack = await start();
      await mine(4);
      expect(getSent()).toEqual([]);
      expect(stack.pool.attempts.getAttempts()).toEqual([]);

      await restart({ minAmountWei: 0n });
      await mine(2);
      expect(countItems()).toEqual([1, 'collect']);
      expect(getSent()[0].nonce).toEqual(nonce + 1);
      recorded.delete(hash);
    });
  });
});

/** Calldata of `recordProvenCheckpoint()`. */
const RECORD_PROOF = keccak256(new TextEncoder().encode('recordProvenCheckpoint()')).slice(0, 10) as Hex;
