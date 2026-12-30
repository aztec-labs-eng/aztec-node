import { getPublicClient } from '@aztec-labs/ethereum/client';
import { OutboxContract } from '@aztec-labs/ethereum/contracts';
import type { IL1AttemptStore, L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { createPrivateBundleTransport } from '@aztec-labs/ethereum/private-bundles';
import {
  type BuilderAnswer,
  type BundleRequest,
  FakeBundleBuilder,
  FakePrivateEndpoint,
  type RecordingRpcServer,
  describeWithAnvil,
  startRecordingRpcServer,
} from '@aztec-labs/ethereum/test';
import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { inspect } from '@aztec-labs/foundation/inspect';
import { createLogger } from '@aztec-labs/foundation/log';
import { type PromiseWithResolvers, promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { hexToBuffer } from '@aztec-labs/foundation/string';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import {
  OxidePortalMockAbi,
  RelayExecutorAbi,
  RelayResolverMockAbi,
  RelayResolverMockBytecode,
  RelayTargetMockAbi,
  RelayTargetMockBytecode,
  RelayVaultAbi,
} from '@aztec-labs/l1-contracts.js';
import { type EthPrivateKey, KeystoreManager } from '@aztec-labs/node-keystore';
import { createL1AttemptStore, createRelayerL1TxStore } from '@aztec-labs/node-lib/factories';
import {
  type ExecutionPayload,
  RelayFlag,
  RelayPayloadType,
  type RelayTerms,
  computeMaxTotalGasLimit,
  encodeSettle,
  toOutboxWitness,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { BlockHash, type BlockQuery, GENESIS_CHECKPOINT_HEADER_HASH, L2Block } from '@aztec-labs/stdlib/block';
import { Attributes } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { mkdtemp, rm } from 'fs/promises';
import type { RequestListener } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  type Hex,
  type TransactionSerializedEIP1559,
  bytesToBigInt,
  bytesToHex,
  decodeAbiParameters,
  encodeFunctionData,
  keccak256,
  numberToHex,
  parseAbiParameters,
  parseEventLogs,
  parseGwei,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry, mainnet } from 'viem/chains';

import { AccountClaims } from './account-claims.js';
import { AllowedHosts } from './allowed-hosts.js';
import { ArgsLookups } from './args-lookups.js';
import { RelayCallAssembler } from './call-assembler.js';
import { RelayCallSimulator } from './call-simulator.js';
import { ExecutionFollower, getAccountUsage } from './execution-follower.js';
import { createScreening } from './factory.js';
import { HttpHandler } from './http-handler.js';
import { L1RelaySender, type RelaySpendLimit, type RiskedTransaction } from './l1-relay-sender.js';
import { CanonicalL1State } from './l1-state.js';
import { RelaySenderMetrics } from './metrics.js';
import { OutboundClient } from './outbound-client.js';
import { DEFAULT_OXIDE_LOOKUP_CONFIG } from './oxide-config.js';
import { OxideHandler } from './oxide-handler.js';
import { RelayPublisherPool } from './publisher-pool.js';
import { RelayRejectedError } from './rejection.js';
import { MempoolTransport, type RelayTransport, createRelayTransport } from './relay-transport.js';
import { RelayWorker } from './relay-worker.js';
import { RequestReservations } from './request-reservations.js';
import { type CapturedRequest, RelayRequestStore, openRelayRequestDatabase } from './request-store.js';
import { L1ResolverHandler } from './resolver-handler.js';
import type { RelayScreeningConfig } from './screening-config.js';
import type { RelayRoute } from './sender-config.js';
import { burnGasCode } from './test/bytecode.js';
import { FakeAppServer, createTestConnector } from './test/fake_app_server.js';
import { FakeScreeningService } from './test/fake_screening_service.js';
import { TestL2Chain } from './test/l2_chain.js';
import { TestOxideChain, TestOxideDeployment, deployOxideAdapter } from './test/oxide_deployment.js';
import { type TestRules, makeExecutionPolicy } from './test/policy.js';
import { type RelayL1, getTokens, setVaultFunds, startRelayL1 } from './test/relay_l1.js';
import { makeCapturedRequest, makeExecutionPayload } from './test/requests.js';
import { VaultSender } from './vault-sender.js';
import { SETTLEMENT_TASK, getExecutionWorkKey } from './work-keys.js';
import { resolveRelayWorkerConfig } from './worker-config.js';

const MNEMONIC = 'test test test test test test test test test test test junk';
const SLOT_S = 12;
const HOUR_S = 3600;
const AZTEC = 10n ** 18n;
const REVERT: Hex = '0x5f5ffd';
/** What a request without messages pays for if nothing says otherwise. */
const DEFAULT_GAS_LIMIT = computeMaxTotalGasLimit(
  { maxArgsLen: 4096, fixedArgsLength: 32, flags: 0, messageCount: 0 },
  300_000,
);

/**
 * What becomes of a transaction that is sent on the route of the relayer:
 * - `includes`: it can be mined in the next block.
 * - `includes-without-answer`: the same, but there is no answer.
 * - `drops`: the endpoint accepts it, and nothing else.
 * - `refuses`, `fails`: the endpoint answers with an error, and does nothing else.
 */
type Behavior = 'includes' | 'includes-without-answer' | 'drops' | 'refuses' | 'fails';

type SignedCall = ReturnType<typeof parseTransaction<TransactionSerializedEIP1559>> & { hash: Hex; from: Hex };

const NO_SPEND_LIMIT: RelaySpendLimit = {
  refresh: () => Promise.resolve(),
  hasRoomFor: () => true,
  check: () => {},
  reserve: () => Promise.resolve(),
};

/** What a restart replaces. */
type Stack = {
  database: AztecAsyncKVStore;
  store: RelayRequestStore;
  pool: RelayPublisherPool;
  follower: ExecutionFollower;
  worker: RelayWorker;
  /** Sends to the vault with the same accounts, but not through the RPC that is recorded. */
  vaultSender: VaultSender;
  stop: () => Promise<void>;
};

describeWithAnvil('execution of relay requests by the relayer', () => {
  jest.setTimeout(120_000);

  const log = createLogger('relayer:test:execution');
  const workerLog = createLogger('relayer:test:execution:worker');
  const genesisHash = BlockHash.random();
  const payee = EthAddress.fromNumber(0xfee);
  const keys = [2, 3].map(addressIndex =>
    bytesToHex(mnemonicToAccount(MNEMONIC, { addressIndex }).getHdKey().privateKey!),
  ) as EthPrivateKey[];

  describe.each([
    { route: 'private' as const, chainId: mainnet.id },
    { route: 'builders' as const, chainId: mainnet.id },
    { route: 'ordinary' as const, chainId: foundry.id },
  ])('on the $route route of chain $chainId', ({ route, chainId }) => {
    const dateProvider = new ManualDateProvider();
    let l1: RelayL1;
    let target: EthAddress;
    let resolver: EthAddress;
    let snapshot: Hex;

    /** The RPC of the node, which is public. */
    let rpc: RecordingRpcServer;
    let endpoint: FakePrivateEndpoint;
    /** The builder of that route. */
    let builder: FakeBundleBuilder;
    /** What the builders behind the private endpoint have. They only include it until the last block that it asks for. */
    let bundles: { tx: Hex; maxBlockNumber: bigint }[];
    /** How many of the next blocks are of other builders. */
    let otherBlocks: number;
    /** Base fee of all the blocks, if they have the same. */
    let fixedBaseFee: bigint | undefined;
    let publicBehavior: Behavior;
    let publicAnswer: PromiseWithResolvers<void>;
    let publicReceived: PromiseWithResolvers<void>;

    /** Has the arguments of some requests. It is also the gateway of the resolver. */
    let appServer: FakeAppServer;
    /** The servers of other hosts. */
    let servers: Record<string, FakeAppServer>;

    let dataDirectory: string;
    let chain: TestL2Chain;
    /** Last L2 block whose checkpoint is on L1. Unset if all are. */
    let checkpointedBlock: number | undefined;
    let oxideChain: TestOxideChain;
    let metrics: InMemoryMetrics;
    let options: {
      accounts: number;
      minProfitWei: bigint;
      /** Settlements cost nothing unless a test sets it. */
      maxSettlementGasPrice?: bigint;
      /** The base fee that settlements wait for. Not known unless a test sets it. */
      lowBaseFee?: bigint;
      spendLimit?: RelaySpendLimit;
      maxGwei?: number;
      signTimeoutMs?: number;
      screening?: RelayScreeningConfig;
      /** What the relayer executes. Everything unless a test sets it. */
      rules?: TestRules;
      /** The same for the sender alone. */
      senderRules?: TestRules;
      /** In how many blocks in a row the private endpoint can include each transaction. */
      maxBlocks: number;
    };
    /** All that was signed, even if it was not sent. */
    let recorded: Map<Hex, L1Attempt>;
    /** The same as it was first saved, once for each time that it was signed, since that can give the same transaction. */
    let signed: L1Attempt[];
    /** Holds the answers of the signer. */
    let signerGate: Promise<void> | undefined;
    /** Number of transactions that the signer was asked for. */
    let signCount: number;
    /** Called after each simulation. */
    let onSimulated: (() => void) | undefined;
    /** Gas that the simulations add to what each call uses, for the first check of its profit. */
    let extraGas: bigint;
    let onSave: ((attempts: L1Attempt[], save: () => Promise<void>) => Promise<void>) | undefined;
    let stack: Stack;

    beforeAll(async () => {
      l1 = await startRelayL1({ chainId, dateProvider });
      const { client } = l1;
      const getContract = async (hash: Hex) =>
        EthAddress.fromString((await client.waitForTransactionReceipt({ hash })).contractAddress!);
      target = await getContract(
        await client.deployContract({ abi: RelayTargetMockAbi, bytecode: RelayTargetMockBytecode }),
      );
      resolver = await getContract(
        await client.deployContract({ abi: RelayResolverMockAbi, bytecode: RelayResolverMockBytecode }),
      );
      await l1.cheatCodes.setAutomine(false);
      snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
    });

    afterAll(async () => {
      await l1?.anvil.stop();
    });

    beforeEach(async () => {
      dateProvider.setTime(Number((await l1.publicClient.getBlock()).timestamp) * 1000);
      bundles = [];
      otherBlocks = 0;
      fixedBaseFee = undefined;
      endpoint = await FakePrivateEndpoint.start(tx => {
        const { maxBlockNumber } = endpoint.requests.at(-1)!.params[0];
        bundles.push({ tx, maxBlockNumber: BigInt(maxBlockNumber) });
        return Promise.resolve();
      });
      builder = await FakeBundleBuilder.start();
      builder.answer = answerAsBuilder;
      publicBehavior = 'includes';
      publicAnswer = promiseWithResolvers<void>();
      publicReceived = promiseWithResolvers<void>();
      rpc = await startRecordingRpcServer({ forwardTo: l1.rpcUrl, answer: answerPublicly });
      appServer = await FakeAppServer.start();
      servers = {};
      dataDirectory = await mkdtemp(join(tmpdir(), 'relay-execution-test-'));
      chain = new TestL2Chain(new OutboxContract(l1.publicClient, l1.contracts.outbox));
      checkpointedBlock = undefined;
      oxideChain = new TestOxideChain(chain);
      metrics = new InMemoryMetrics();
      options = { accounts: 2, minProfitWei: 0n, maxBlocks: 1 };
      recorded = new Map();
      signed = [];
      onSimulated = undefined;
      extraGas = 0n;
      onSave = undefined;
      signerGate = undefined;
      signCount = 0;
      stack = await start();
    });

    afterEach(async () => {
      publicAnswer.resolve();
      await stack.stop();
      await metrics.stop();
      await endpoint.stop();
      await builder.stop();
      await Promise.all([appServer, ...Object.values(servers)].map(server => server.stop()));
      await rpc.close();
      await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
      await l1.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
      snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
    });

    const answerPublicly = async (method: string, forward: () => Promise<unknown>) => {
      if (method !== 'eth_sendRawTransaction') {
        return forward();
      }
      const tx = rpc.requests.filter(request => request.method === method).at(-1)!.params[0] as Hex;
      if (publicBehavior === 'drops') {
        return keccak256(tx);
      } else if (publicBehavior === 'refuses' || publicBehavior === 'fails') {
        throw new Error(`cannot take ${tx}`);
      }
      const hash = await forward();
      if (publicBehavior === 'includes-without-answer') {
        publicReceived.resolve();
        await publicAnswer.promise;
      }
      return hash;
    };

    /** Does the same as the private endpoint, for a single block. */
    const answerAsBuilder = ({ id, params: [{ txs, blockNumber }] }: BundleRequest): BuilderAnswer => {
      const { behavior } = endpoint;
      if (behavior.startsWith('includes')) {
        bundles.push(...txs.map(tx => ({ tx, maxBlockNumber: BigInt(blockNumber) })));
      }
      switch (behavior) {
        case 'refuses':
          return { body: { jsonrpc: '2.0', id, error: { code: -32602, message: `cannot take ${txs[0]}` } } };
        case 'fails':
          return { status: 503, body: 'busy' };
        case 'includes-without-answer':
          publicReceived.resolve();
          return undefined;
        default:
          return { body: { jsonrpc: '2.0', id, result: { bundleHash: keccak256(txs[0]) } } };
      }
    };

    const setBehavior = (behavior: Behavior) => {
      endpoint.behavior = behavior;
      publicBehavior = behavior;
    };

    /** Waits for a transaction that the endpoint does not answer. */
    const waitUntilUnanswered = () => (route === 'private' ? endpoint.unanswered : publicReceived.promise);

    /** Builds the relayer from what is on disk, as `createRelayer` does. The tests say when each part acts. */
    const start = async (): Promise<Stack> => {
      const { deployment, contracts } = l1;
      const client = getPublicClient({ l1RpcUrls: [rpc.url], l1ChainId: chainId, viemPollingIntervalMS: 20 });
      const keyStore = new KeystoreManager({
        schemaVersion: 1,
        relayer: { payee, publisher: keys.slice(0, options.accounts) },
      });
      const storeConfig = { dataDirectory, dataStoreMapSizeKb: 10_000 };
      const database = await openRelayRequestDatabase(storeConfig);
      const store = new RelayRequestStore(database, {
        deployment,
        initialBlockHash: genesisHash,
        limits: { maxRequests: 100, maxPayloadBytes: 1_000_000 },
        onChange: changes => worker.onRequestsChanged(changes),
      });
      const tracker = { requests: store };
      const senderMetrics = new RelaySenderMetrics(metrics, () => getAccountUsage(pool));
      const attemptStore = await createL1AttemptStore(storeConfig);
      const pool: RelayPublisherPool = new RelayPublisherPool({
        client,
        signers: keyStore.createRelayerSigners()!.signers,
        payee,
        config: { ethereumSlotDuration: SLOT_S, maxGwei: options.maxGwei },
        attemptStore: hookSaves(attemptStore),
        openTxStore: () => createRelayerL1TxStore(storeConfig, log),
        balanceMetrics: senderMetrics,
        dateProvider,
        log,
      });
      const getL1State = () => CanonicalL1State.latest(client, contracts, SLOT_S);
      const reservations = new RequestReservations(tracker, pool);
      const pollIntervalMs = 24 * HOUR_S * 1000;
      const follower = new ExecutionFollower({
        pool,
        reservations,
        tracker,
        inFlight: { recordOutcomes: () => Promise.resolve() },
        getL1State,
        metrics: senderMetrics,
        dateProvider,
        log,
        pollIntervalMs,
      });
      const createBuilders = () =>
        createPrivateBundleTransport({
          builders: [builder.getSettings()],
          accounts: [],
          // Mainnet would need an endpoint with TLS.
          l1ChainId: foundry.id,
          l1RpcUrls: [rpc.url],
          dateProvider,
        });
      const routes: Record<typeof route, () => RelayRoute> = {
        private: () => ({
          type: 'protect',
          url: new SecretValue(endpoint.url),
          fast: false,
          maxBlocks: options.maxBlocks,
        }),
        builders: () => ({ type: 'builders', transport: createBuilders() }),
        ordinary: () => ({ type: 'public' }),
      };
      const transport = createRelayTransport(routes[route](), { client, slotDurationS: SLOT_S, dateProvider });
      const blockSource = { getL2Tips, getBlockData: (query: BlockQuery) => chain.getBlockData(query) };
      const claims = new AccountClaims();
      const vaultSender = new VaultSender({
        pool,
        claims,
        accounts: keys.slice(0, options.accounts).map(key => EthAddress.fromString(privateKeyToAccount(key).address)),
        transport: new MempoolTransport(l1.publicClient),
        vault: contracts.vault,
        executions: {
          isWaitingForAccount: state => worker.isWaitingForAccount(state),
          getHeldAccounts: (state, options) => worker.getHeldAccounts(state, options),
        },
        log,
      });
      vaultSender.start(deployment);
      const sender = new L1RelaySender({
        pool,
        claims,
        tracker,
        policy: makeExecutionPolicy(options.senderRules ?? options.rules),
        checkpoints: blockSource,
        transport: hookSigner(transport),
        privateWindow: route !== 'ordinary' ? { maxBlocks: options.maxBlocks, slotDurationS: SLOT_S } : undefined,
        signTimeoutMs: options.signTimeoutMs,
        minProfitWei: options.minProfitWei,
        maxSettlementGasPrice: options.maxSettlementGasPrice ?? 0n,
        baseFees: { peekLowBaseFee: () => options.lowBaseFee },
        spendLimit: options.spendLimit ?? NO_SPEND_LIMIT,
        metrics: senderMetrics,
        dateProvider,
        log,
      });
      const outboundClient = new OutboundClient({
        tracker,
        allowedHosts: AllowedHosts.ALL,
        connect: createTestConnector(hostname => servers[hostname] ?? appServer),
      });
      const handlers = {
        [RelayPayloadType.L1_RESOLVER]: new L1ResolverHandler(outboundClient),
        [RelayPayloadType.PLAIN_HTTP]: new HttpHandler(outboundClient),
        [RelayPayloadType.OXIDE_WITHDRAWAL]: new OxideHandler({
          client: outboundClient,
          chain: oxideChain,
          outbox: contracts.outbox,
          getL1State,
          config: DEFAULT_OXIDE_LOOKUP_CONFIG,
        }),
      };
      const simulator = new RelayCallSimulator(
        options.screening && createScreening(options.screening, { dateProvider, log }).calls,
      );
      const policy = makeExecutionPolicy(options.rules);
      const worker: RelayWorker = new RelayWorker({
        tracker,
        reservations,
        policy,
        sender,
        assembler: new RelayCallAssembler(chain, payee, { ...deployment, rollupAddress: contracts.rollup }),
        lookups: new ArgsLookups(handlers, policy, dateProvider),
        simulator: {
          check: (...args) => simulator.check(...args),
          simulate: async (call, sender, fees, { checkPrice, ...options } = {}) => {
            const result = await simulator.simulate(call, sender, fees, {
              ...options,
              checkPrice: price =>
                checkPrice?.({
                  ...price,
                  gasUsed: price.gasUsed + extraGas,
                  cost: price.cost + extraGas * price.gasPrice,
                }),
            });
            onSimulated?.();
            return result;
          },
        },
        blockSource,
        getL1State,
        config: resolveRelayWorkerConfig(),
        telemetry: metrics,
        dateProvider,
        log: workerLog,
        pollIntervalMs,
      });
      await pool.start(deployment);
      await follower.start(deployment);
      await worker.start();
      const stop = async () => {
        await worker.stop();
        await follower.stop();
        await pool.stop();
        await attemptStore.close();
        await database.close();
      };
      return { database, store, pool, follower, worker, vaultSender, stop };
    };

    const restart = async () => {
      await stack.stop();
      stack = await start();
    };

    const getL2Tips = () => {
      const getTip = (number: number) => ({
        block: { number: BlockNumber(number), hash: chain.getBlockHash(number) ?? genesisHash.toString() },
        checkpoint: { number: CheckpointNumber(number), hash: GENESIS_CHECKPOINT_HEADER_HASH.toString() },
      });
      return Promise.resolve({
        proposed: getTip(chain.length).block,
        checkpointed: getTip(checkpointedBlock ?? chain.length),
        proven: getTip(chain.provenBlock),
        finalized: getTip(0),
      });
    };

    const hookSaves = (store: IL1AttemptStore): IL1AttemptStore => ({
      saveAttempts: async attempts => {
        const save = async () => {
          await store.saveAttempts(attempts);
          signed.push(...attempts.filter(({ hash, generation }) => recorded.get(hash)?.generation !== generation));
          attempts.forEach(attempt => recorded.set(attempt.hash, attempt));
        };
        await (onSave ? onSave(attempts, save) : save());
      },
      loadAttempts: () => store.loadAttempts(),
      deleteAttempts: hashes => store.deleteAttempts(hashes),
      close: () => store.close(),
    });

    const hookSigner = (transport: RelayTransport): RelayTransport => ({
      sign: async (lease, tx, state) => {
        signCount++;
        await signerGate;
        return transport.sign(lease, tx, state);
      },
    });

    /** @param hashes - Messages of the transaction of the request, all of which it needs. */
    const addRequest = async (
      terms: Partial<RelayTerms> = {},
      hashes: Fr[] = [],
      overrides: Partial<ExecutionPayload> = {},
    ): Promise<CapturedRequest> => {
      const needsMessages = { flags: RelayFlag.WITNESSES, messages: hashes.map(hash => ({ hash })) };
      const payload = { ...makeExecutionPayload(), target, ...(hashes.length > 0 ? needsMessages : {}), ...overrides };
      const maxArgsLen = 4096;
      const { flags, fixedArgs, messages } = payload;
      const params = { maxArgsLen, fixedArgsLength: fixedArgs.length, flags, messageCount: messages.length };
      const timestamp = BigInt(Math.floor(dateProvider.now() / 1000));
      const request = makeCapturedRequest(l1.deployment, {
        payload,
        anchorTimestamp: timestamp,
        terms: {
          maxArgsLen,
          maxTotalGasLimit: computeMaxTotalGasLimit(params, 300_000),
          maxAztecPerGas: AZTEC,
          maxPriorityAztecPerGas: AZTEC,
          relayTip: 10n * AZTEC,
          deadline: timestamp + BigInt(12 * HOUR_S),
          ...terms,
        },
      });
      await include(request, hashes);
      return request;
    };

    /** Adds an L2 block with a request, whose transaction also sends some messages. */
    const include = async (request: CapturedRequest, hashes: Fr[] = []) => {
      const timestamp = BigInt(Math.floor(dateProvider.now() / 1000));
      const block = await L2Block.random(BlockNumber(chain.length + 1), { txsPerBlock: 0, timestamp });
      chain.addTx([request.messageHash, ...hashes], request.txHash, await block.hash());
      await stack.store.addBlock(block, [request]);
    };

    /** Lets the relayer act on the last L1 block. */
    const act = async () => {
      const { number } = await l1.publicClient.getBlock();
      await retryFastUntil(() => (stack.pool.getHeadNumber() ?? 0n) >= number, 'the pool to see the block');
      await stack.follower.sync();
      await stack.worker.sync();
    };

    /** Mines a block with the transactions that the relayer sent, if their builders or the mempool have them. */
    const mineOnly = async () => {
      const next = (await l1.publicClient.getBlockNumber({ cacheTime: 0 })) + 1n;
      if (route !== 'ordinary') {
        bundles = bundles.filter(({ maxBlockNumber }) => maxBlockNumber >= next);
        for (const { tx } of otherBlocks > 0 ? [] : bundles) {
          // Builders leave out what cannot pay the base fee, or was already mined.
          await l1.publicClient.sendRawTransaction({ serializedTransaction: tx }).catch(() => {});
        }
        otherBlocks = Math.max(0, otherBlocks - 1);
      }
      if (fixedBaseFee !== undefined) {
        await l1.cheatCodes.setNextBlockBaseFeePerGas(fixedBaseFee);
      }
      await l1.cheatCodes.evmMine();
      if (route !== 'ordinary') {
        await l1.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      }
      dateProvider.advanceTime(SLOT_S);
    };

    const mine = async (count = 1) => {
      for (let i = 0; i < count; i++) {
        await mineOnly();
        await act();
      }
    };

    /** The signed transactions that left the process, whoever got them. */
    const getSent = (): Hex[] => [
      ...endpoint.transactions,
      ...builder.bundles.flatMap(({ txs }) => txs),
      ...rpc.requests.filter(({ method }) => method === 'eth_sendRawTransaction').map(({ params }) => params[0] as Hex),
    ];

    const parse = async (serializedTransaction: Hex): Promise<SignedCall> => ({
      ...parseTransaction(serializedTransaction as TransactionSerializedEIP1559),
      hash: keccak256(serializedTransaction),
      from: await recoverTransactionAddress({
        serializedTransaction: serializedTransaction as TransactionSerializedEIP1559,
      }),
    });

    const getSentCalls = () => Promise.all(getSent().map(parse));

    const getExecutions = async ({ id }: { id: Fr }) => {
      const events = await l1.publicClient.getContractEvents({
        address: l1.executor,
        abi: RelayExecutorAbi,
        eventName: 'CallExecuted',
        args: { requestId: id.toString() },
        fromBlock: 0n,
      });
      return events.map(({ transactionHash }) => transactionHash);
    };

    const getAttempts = () => stack.pool.attempts.getAttempts();

    const getOutcomes = async () => {
      const { 'aztec.relayer.execution.outcome_count': points = [] } = await metrics.collect();
      return Object.fromEntries(
        points
          .filter(({ value }) => value !== 0)
          .map(({ value, attributes }) => [attributes[Attributes.STATUS], value]),
      );
    };

    /** Returns how many times requests could not be executed, by the reasons that there were. */
    const getRejected = async () => {
      const { 'aztec.relayer.execution.rejected_count': points = [] } = await metrics.collect();
      return Object.fromEntries(
        points
          .filter(({ value }) => value !== 0)
          .map(({ value, attributes }) => [attributes[Attributes.ERROR_TYPE], value]),
      );
    };

    const isClosed = async ({ id }: { id: Fr }) => {
      const payload = (await stack.store.get(id))?.payload;
      return payload?.status === 'unavailable' && payload.reason === 'closed';
    };

    /** Mines until the executions are final, and checks that each request was executed once and that nothing is left. */
    const expectFinished = async (...requests: CapturedRequest[]) => {
      for (let i = 0; i < 30 && !(await Promise.all(requests.map(isClosed))).every(Boolean); i++) {
        await mine();
      }
      for (const request of requests) {
        await expect(getExecutions(request)).resolves.toHaveLength(1);
        await expect(isClosed(request)).resolves.toBe(true);
      }
      const sent = getSent().length;
      await mine(3);
      expect(getAttempts()).toEqual([]);
      expect(getSent()).toHaveLength(sent);
    };

    // The two rules without exceptions, which hold whatever each test does.
    afterEach(async () => {
      // Nobody but the endpoint of the route gets a transaction, and only until the last block in the journal.
      if (route !== 'ordinary') {
        expect(rpc.methods.filter(method => /send|bundle/i.test(method))).toEqual([]);
        expect(route === 'private' ? builder.requests : endpoint.requests).toEqual([]);
        for (const { txs, blockNumber, ...others } of builder.bundles) {
          expect(txs).toHaveLength(1);
          expect(getTargets(keccak256(txs[0]))).toContain(BigInt(blockNumber));
          expect(others).toEqual({});
        }
        for (const { method, params } of endpoint.requests) {
          expect(method).toEqual('eth_sendPrivateTransaction');
          const targets = getTargets(keccak256(params[0].tx));
          expect(targets).toContain(BigInt(params[0].maxBlockNumber));
        }
      } else {
        expect([...endpoint.requests, ...builder.requests]).toEqual([]);
      }

      const simulations = rpc.requests
        .filter(({ method }) => method === 'eth_simulateV1')
        .map(({ params }) => JSON.stringify(params).toLowerCase());
      for (const call of await getSentCalls()) {
        const { hash, from, to, data, gas, maxFeePerGas, maxPriorityFeePerGas, nonce, chainId: signedChainId } = call;
        // It was in the journal before it left.
        const attempt = recorded.get(hash)!;
        expect(attempt).toMatchObject({ nonce, gasLimit: gas, maxFeePerGas });
        expect(signedChainId).toEqual(chainId);
        // The same transaction was simulated on the block before the first one that could have it.
        const parts = [
          from.toLowerCase(),
          to!.toLowerCase(),
          data!,
          `"gas":"0x${gas!.toString(16)}"`,
          `"maxfeepergas":"0x${maxFeePerGas!.toString(16)}"`,
          `"maxpriorityfeepergas":"0x${maxPriorityFeePerGas!.toString(16)}"`,
        ];
        const suffixes = getTargets(hash).flatMap(target =>
          times(options.maxBlocks, i => `"0x${(target - 1n - BigInt(i)).toString(16)}"]`),
        );
        expect(
          simulations.some(s => suffixes.some(suffix => s.endsWith(suffix)) && parts.every(part => s.includes(part))),
        ).toBe(true);
      }

      // Whatever was signed for a request, at most one transaction can be mined.
      const nonces = new Map<string, Set<string>>();
      for (const { work, sender, nonce } of recorded.values()) {
        nonces.set(work[0].key, (nonces.get(work[0].key) ?? new Set()).add(`${sender}:${nonce}`));
      }
      expect([...nonces.values()].filter(({ size }) => size > 1)).toEqual([]);
    });

    /** Returns the last block of each time that a transaction was signed. */
    const getTargets = (hash: Hex) =>
      signed.filter(attempt => attempt.hash === hash).map(({ target }) => target.blockNumber);

    const getHead = () => l1.publicClient.getBlockNumber({ cacheTime: 0 });

    /** Acts on this L1 block and on some more, and returns the last block in each request sent, counted from this one. */
    const getTargetsOf = async (blocks: number): Promise<number[]> => {
      const start = await getHead();
      const count = endpoint.requests.length;
      await act();
      await mine(blocks);
      return endpoint.requests.slice(count).map(({ params }) => Number(BigInt(params[0].maxBlockNumber) - start));
    };

    /** Checks that at most one of the transactions could have been mined, whatever anyone did with them. */
    const expectSameNonce = (count: number) => {
      expect(signed).toHaveLength(count);
      expect(new Set(signed.map(({ sender, nonce }) => `${sender}:${nonce}`)).size).toEqual(1);
    };

    it('executes a request once and reports what it cost and earned', async () => {
      const request = await addRequest();
      await act();
      expect(getSent()).toHaveLength(1);
      await mine();
      await expect(getExecutions(request)).resolves.toHaveLength(1);
      await expect(getOutcomes()).resolves.toEqual({});
      await expect(isClosed(request)).resolves.toBe(false);

      await expectFinished(request);
      expect(getSent()).toHaveLength(1);
      await expect(getOutcomes()).resolves.toEqual({ included: 1 });
      const {
        'aztec.relayer.execution.cost': cost,
        'aztec.relayer.execution.income': income,
        'aztec.l1_publisher.required_balance': required,
      } = await metrics.collect();
      expect(required).toEqual([{ value: expect.any(Number), attributes: { [Attributes.L1_TX_SCOPE]: 'relayer' } }]);
      expect(required[0].value).toBeGreaterThan(0);
      const paid = cost.find(({ attributes }) => attributes[Attributes.STATUS] === 'included')!.value;
      expect(paid).toBeGreaterThan(0);
      expect(income[0].value).toBeGreaterThan(paid as number);
      await expect(stack.store.get(request.id)).resolves.toMatchObject({ attempted: true });
    });

    it.each<Behavior>(['drops', 'refuses', 'fails'])(
      'offers it again for the next block, with the same nonce, if the endpoint %s',
      async behavior => {
        setBehavior(behavior);
        const request = await addRequest();
        await act();
        await mine(3);
        const count = getSent().length;
        expect(count).toBeGreaterThan(1);
        expectSameNonce(count);

        setBehavior('includes');
        await expectFinished(request);
        expectSameNonce(getSent().length);
      },
    );

    it('does not take the lack of an answer for an answer', async () => {
      setBehavior('includes-without-answer');
      const request = await addRequest();
      await act();
      await mine();
      await expect(getExecutions(request)).resolves.toHaveLength(1);
      await expectFinished(request);
      expectSameNonce(1);
    });

    it('executes only once if a transaction that it gave up on is mined late', async () => {
      setBehavior('drops');
      const request = await addRequest();
      await act();
      await mine(2);
      const [first, ...others] = getSent();
      expect(others.length).toBeGreaterThan(0);
      await l1.publicClient.sendRawTransaction({ serializedTransaction: first });
      await expectFinished(request);
      await expect(getExecutions(request)).resolves.toEqual([keccak256(first)]);
      expectSameNonce(getSent().length);
    });

    it('uses an account without a transaction in the mempool that could be mined instead', async () => {
      const lease = await stack.pool.tryAcquireLease({
        requirement: { gasLimit: 100_000n, blobCount: 0 },
        expiresInMs: HOUR_S * 1000,
      });
      const { number } = await l1.publicClient.getBlock();
      const { attempt } = await lease!.signForMempool({
        to: l1.contracts.vault.toString(),
        data: '0x',
        gasLimit: 100_000n,
        maxFeePerGas: 10n ** 11n,
        maxPriorityFeePerGas: 1n,
        target: { blockNumber: number + 1n },
        role: 'vault',
        work: [{ key: SETTLEMENT_TASK }],
      });
      lease![Symbol.dispose]();
      await mine(2);
      const request = await addRequest();
      await act();
      const [{ from }] = await getSentCalls();
      expect(from.toLowerCase()).not.toEqual(attempt.sender.toString());
      await mine();
      await expect(getExecutions(request)).resolves.toHaveLength(1);
    });

    describe('after a restart', () => {
      it('starts over if it stopped before the journal had the transaction, which nobody got', async () => {
        onSave = () => Promise.reject(new Error('The disk is full'));
        const request = await addRequest();
        await act();
        expect(getSent()).toEqual([]);

        onSave = undefined;
        await restart();
        await act();
        await expectFinished(request);
        expect(getSent()).toHaveLength(1);
      });

      it('waits for the target if it stopped between the journal and the endpoint', async () => {
        let stopping: Promise<void> | undefined;
        onSave = async (_, save) => {
          await save();
          stopping ??= stack.stop();
        };
        const request = await addRequest();
        await act().catch(() => {});
        await stopping;
        expect(getSent()).toEqual([]);
        expect(recorded.size).toEqual(1);

        onSave = undefined;
        stack = await start();
        await act();
        expect(getSent()).toEqual([]);
        await expectFinished(request);
        expectSameNonce(2);
      });

      it('does not send again what the endpoint did not answer', async () => {
        setBehavior('includes-without-answer');
        const received = waitUntilUnanswered();
        const request = await addRequest();
        const acting = act();
        await received;
        await restart();
        await acting;
        await act();
        expect(getSent()).toHaveLength(1);
        await expectFinished(request);
        expectSameNonce(1);
        await expect(getOutcomes()).resolves.toEqual({ included: 1 });
      });

      it('uses the same nonce for a transaction that was not mined', async () => {
        setBehavior('drops');
        const request = await addRequest();
        await act();
        await mineOnly();
        await restart();
        await act();
        expectSameNonce(2);
        setBehavior('includes');
        await expectFinished(request);
        expectSameNonce(getSent().length);
      });

      it('waits for the outcome to be final', async () => {
        const request = await addRequest();
        await act();
        await mine();
        await restart();
        await act();
        await expect(getOutcomes()).resolves.toEqual({});
        await expectFinished(request);
        expectSameNonce(1);
        await expect(getOutcomes()).resolves.toEqual({ included: 1 });
      });
    });

    it('does not repeat a call that failed on L1, and counts it once', async () => {
      const code = await l1.cheatCodes.getBytecode(target);
      const request = await addRequest({ deadline: BigInt(Math.floor(dateProvider.now() / 1000) + HOUR_S) });
      await act();
      await l1.cheatCodes.etch(target, REVERT);
      await mine();
      await l1.cheatCodes.etch(target, code);
      await mine(5);
      expectSameNonce(1);
      await expect(getOutcomes()).resolves.toEqual({ reverted: 1 });

      await restart();
      await mine(2);
      expectSameNonce(1);
      expect(getAttempts()).toHaveLength(1);
      await expect(getOutcomes()).resolves.toEqual({ reverted: 1 });
      await expect(getExecutions(request)).resolves.toEqual([]);

      // Nobody needs the transaction once the store gives up on the request.
      await stack.store.closeExecution([request.id]);
      await mine();
      expect(getAttempts()).toEqual([]);
      await expect(getOutcomes()).resolves.toEqual({ reverted: 1 });
    });

    it('waits for a signer that is late before it asks another account to sign', async () => {
      options.signTimeoutMs = 200;
      await restart();
      const gate = promiseWithResolvers<void>();
      signerGate = gate.promise;
      const request = await addRequest();
      await act();
      expect(signCount).toEqual(1);
      // Long enough for the worker to try again after the error.
      dateProvider.advanceTime(60);
      await mine(3);
      expect(signCount).toEqual(1);
      expect(getSent()).toEqual([]);

      gate.resolve();
      signerGate = undefined;
      dateProvider.advanceTime(60);
      await retryFastUntil(() => stack.pool.getFreeAccounts().length > 0, 'the accounts to be free');
      await expectFinished(request);
    });

    it('does not send a transaction if L1 has another block once it is signed', async () => {
      await mine(2);
      const gate = promiseWithResolvers<void>();
      signerGate = gate.promise;
      const request = await addRequest();
      const acting = act();
      await retryFastUntil(() => signCount === 1, 'the signer');
      // Another block at the same height, so the target is still ahead.
      await l1.cheatCodes.reorgWithReplacement(1);
      gate.resolve();
      signerGate = undefined;
      await acting;
      expect(recorded.size).toEqual(1);
      expect(getSent()).toEqual([]);
      await expectFinished(request);
    });

    describe('if the block of the request leaves the checkpoints on L1', () => {
      const changes: [string, (request: CapturedRequest) => void][] = [
        ['its checkpoint is pruned and its block is only proposed', () => (checkpointedBlock = 0)],
        ['its transaction is in another block', ({ txHash }) => chain.reincludeTx(txHash)],
      ];

      beforeEach(async () => {
        options.rules = { ...options.rules, timing: 'l1-checkpoint' };
        await restart();
      });

      it.each(changes)('signs nothing if %s after the simulation', async (_, change) => {
        const request = await addRequest();
        onSimulated = () => change(request);
        await act();
        expect(signCount).toEqual(0);
        expect(getSent()).toEqual([]);
      });

      it.each(changes)('sends nothing if %s while it is signed', async (_, change) => {
        const gate = promiseWithResolvers<void>();
        signerGate = gate.promise;
        const request = await addRequest();
        const acting = act();
        await retryFastUntil(() => signCount === 1, 'the signer');
        change(request);
        gate.resolve();
        signerGate = undefined;
        await acting;
        expect(recorded.size).toEqual(1);
        expect(getSent()).toEqual([]);
      });
    });

    it('sends nothing if it stops while the signer is working', async () => {
      const gate = promiseWithResolvers<void>();
      signerGate = gate.promise;
      const request = await addRequest();
      const acting = act();
      await retryFastUntil(() => signCount === 1, 'the signer');
      await stack.stop();
      gate.resolve();
      signerGate = undefined;
      await acting.catch(() => {});
      await sleep(50);
      expect(getSent()).toEqual([]);
      expect(recorded.size).toEqual(0);

      stack = await start();
      await act();
      await expectFinished(request);
    });

    it('closes the request and forgets the transaction even if the store fails at first', async () => {
      const request = await addRequest();
      await act();
      const close = jest.spyOn(stack.store, 'closeExecution').mockRejectedValue(new Error('The disk is full'));
      await mine(6);
      expect(close).toHaveBeenCalled();
      expect(stack.follower.getHealth()).toMatchObject({ isWorking: false });
      await expect(getOutcomes()).resolves.toEqual({});

      close.mockRestore();
      await expectFinished(request);
      expect(stack.follower.getHealth()).toMatchObject({ isWorking: true });
      await expect(getOutcomes()).resolves.toEqual({ included: 1 });
    });

    it('executes again after an L1 reorg takes the execution away, with the same nonce', async () => {
      const request = await addRequest();
      await act();
      await mine();
      await expect(getExecutions(request)).resolves.toHaveLength(1);
      await l1.cheatCodes.reorg(1);
      await l1.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      bundles = [];
      await expect(getExecutions(request)).resolves.toEqual([]);

      await expectFinished(request);
      expectSameNonce(2);
      await expect(getOutcomes()).resolves.toEqual({ included: 1, missed: 1 });
    });

    it('reports accounts that wait for a transaction, also while an L1 reorg leaves it without a head', async () => {
      const getUsage = async () => {
        const { 'aztec.relayer.account.free_count': free, 'aztec.relayer.account.unresolved_age': age } =
          await metrics.collect();
        return { free: free[0].value, age: age[0].value };
      };
      await expect(getUsage()).resolves.toEqual({ free: 2, age: 0 });
      setBehavior('drops');
      await addRequest();
      await act();
      await expect(getUsage()).resolves.toMatchObject({ free: 1 });
      await mine(3);
      const { age } = await getUsage();
      expect(age).toBeGreaterThan(0);

      await l1.cheatCodes.reorg(2);
      await retryFastUntil(async () => (await getUsage()).age === 0, 'the pool to see the reorg');
      // It takes a head again once there is one above the last that it saw.
      await mineOnly();
      await mineOnly();
      await mine();
      expect((await getUsage()).age).toBeGreaterThan(0);
    });

    describe('when someone else executes the request first', () => {
      /** Sends the call of the relayer from another account and for a higher fee, as whoever sees it can do. */
      const compete = async () => {
        const [{ to, data, gas, maxFeePerGas, maxPriorityFeePerGas }] = await getSentCalls();
        return l1.client.sendTransaction({
          to: to!,
          data,
          gas,
          maxFeePerGas: 2n * maxFeePerGas!,
          maxPriorityFeePerGas: 2n * maxPriorityFeePerGas!,
        });
      };

      it('loses its fee if it is in the same block, and does not try again', async () => {
        const request = await addRequest();
        await act();
        const winner = await compete();
        await mine();
        await expect(getExecutions(request)).resolves.toEqual([winner]);
        await expectFinished(request);
        expectSameNonce(1);
        await expect(getOutcomes()).resolves.toEqual({ lost: 1 });
        const { 'aztec.relayer.execution.cost': cost } = await metrics.collect();
        expect(cost.find(({ attributes }) => attributes[Attributes.STATUS] === 'lost')!.value).toBeGreaterThan(0);
      });

      it('loses nothing if its transaction is not mined, and uses the nonce for the next request', async () => {
        options.accounts = 1;
        await restart();
        setBehavior('drops');
        const request = await addRequest();
        await act();
        await compete();
        await mine(4);
        await expect(getExecutions(request)).resolves.toHaveLength(1);
        expect(getSent()).toHaveLength(1);
        await expect(getOutcomes()).resolves.toEqual({});

        setBehavior('includes');
        const next = await addRequest();
        await act();
        await expectFinished(request, next);
        expectSameNonce(2);
        await expect(getOutcomes()).resolves.toEqual({ lost: 1, included: 1 });
      });
    });

    it('does not use an account twice at once, nor a busy one', async () => {
      options.accounts = 1;
      await restart();
      const requests = [await addRequest(), await addRequest(), await addRequest()];
      await act();
      expect(getSent()).toHaveLength(1);
      await act();
      expect(getSent()).toHaveLength(1);
      await expectFinished(...requests);
      const nonces = (await getSentCalls()).map(({ nonce }) => nonce);
      expect(new Set(nonces).size).toEqual(3);
    });

    it('uses several accounts at once', async () => {
      const requests = [await addRequest(), await addRequest()];
      await act();
      const calls = await getSentCalls();
      expect(new Set(calls.map(({ from }) => from)).size).toEqual(2);
      await expectFinished(...requests);
      expect(getSent()).toHaveLength(2);
    });

    it('signs nothing while its accounts cannot pay, and goes on once they can', async () => {
      const accounts = stack.pool.getFreeAccounts();
      await Promise.all(accounts.map(account => l1.cheatCodes.setBalance(account, 0n)));
      const request = await addRequest();
      await act();
      await mine(2);
      expect(recorded.size).toEqual(0);

      await Promise.all(accounts.map(account => l1.cheatCodes.setBalance(account, AZTEC)));
      await expectFinished(request);
    });

    it('does not sign a request past its deadline, even if a transaction for it was not mined', async () => {
      setBehavior('drops');
      const deadline = BigInt(Math.floor(dateProvider.now() / 1000) + 3 * SLOT_S);
      const request = await addRequest({ deadline });
      await act();
      const count = getSent().length;
      expect(count).toEqual(1);
      await l1.cheatCodes.warp(deadline + 1n, { silent: true });
      await act();
      await mine(3);
      expect(recorded.size).toEqual(count);
      await expect(getExecutions(request)).resolves.toEqual([]);
    });

    describe('with the fees of L1', () => {
      const setBaseFee = async (baseFee: bigint) => {
        await l1.cheatCodes.setNextBlockBaseFeePerGas(baseFee);
        await mineOnly();
      };

      it('waits while the request does not pay for the gas, and goes on as soon as it does', async () => {
        // Pays for about 20 gwei per gas, at the initial price of AZTEC.
        const { ethPerFeeAsset } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
        const maxAztecPerGas = (parseGwei('20') * 10n ** 12n) / ethPerFeeAsset;
        await setBaseFee(parseGwei('100'));
        const request = await addRequest({ maxAztecPerGas, maxPriorityAztecPerGas: maxAztecPerGas, relayTip: 0n });
        await act();
        expect(recorded.size).toEqual(0);
        const rejected = await getRejected();
        expect(Object.keys(rejected)).toEqual(['unprofitable']);
        await mine(3);
        expect(recorded.size).toEqual(0);
        await expectFinished(request);
      });

      it('rejects for good a request that pays for no gas, which can never run', async () => {
        options.maxSettlementGasPrice = parseGwei('100');
        await restart();
        await addRequest({ maxTotalGasLimit: 0 });
        await act();
        await mine(3);
        const rejected = await getRejected();
        expect(rejected).toEqual({ 'invalid-request': 1 });
        expect(recorded.size).toEqual(0);
      });

      describe('and a request that only pays a tip', () => {
        const BASE_FEE = parseGwei('20');

        /**
         * Adds a request whose tip is worth some gas in the next L1 block.
         * @param percent - Part of the gas that the request pays for.
         * @param extraGas - Added to that.
         */
        const addTipOnly = async (percent: bigint, extraGas = 0n) => {
          const { ethPerFeeAsset, nextBlock } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
          const { executionPriorityFee } = await stack.pool.getFeeMarket();
          const gasPrice = nextBlock.baseFee + executionPriorityFee;
          const wei = gasPrice * ((BigInt(DEFAULT_GAS_LIMIT) * percent) / 100n + extraGas);
          const relayTip = (wei * 10n ** 12n) / ethPerFeeAsset;
          return addRequest({ maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n, relayTip });
        };

        it('waits while its tip only pays for the gas of the simulation', async () => {
          await setBaseFee(BASE_FEE);
          const request = await addTipOnly(80n);
          await act();
          expect(recorded.size).toEqual(0);
          const rejected = await getRejected();
          expect(Object.keys(rejected)).toEqual(['unprofitable']);
          await setBaseFee(BASE_FEE / 2n);
          await act();
          expect(recorded.size).toEqual(1);
          await expectFinished(request);
          const [hash] = await getExecutions(request);
          const { gasUsed } = await l1.publicClient.getTransactionReceipt({ hash });
          expect(gasUsed).toBeLessThan((BigInt(DEFAULT_GAS_LIMIT) * 80n) / 100n);
        });

        it('loses nothing if the target uses all its gas once the transaction is signed', async () => {
          await setBaseFee(BASE_FEE);
          const request = await addTipOnly(101n);
          await act();
          expect(recorded.size).toEqual(1);
          await l1.cheatCodes.rpcCall('anvil_setCode', [target.toString(), burnGasCode(10_000)]);
          await mineOnly();
          const [hash] = await getExecutions(request);
          const { gasUsed, effectiveGasPrice } = await l1.publicClient.getTransactionReceipt({ hash });
          expect(gasUsed).toBeGreaterThan(280_000n);
          const { ethPerFeeAsset } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
          const { relayTip } = unpackRelayTerms(request.core);
          expect(gasUsed * effectiveGasPrice).toBeLessThan((relayTip * ethPerFeeAsset) / 10n ** 12n);
        });

        it('waits while its tip pays for the execution but not for its settlement', async () => {
          options.maxSettlementGasPrice = parseGwei('100');
          await restart();
          await setBaseFee(BASE_FEE);
          const request = await addTipOnly(101n, 30_000n);
          await act();
          expect(recorded.size).toEqual(0);
          await setBaseFee(BASE_FEE / 4n);
          await act();
          expect(recorded.size).toEqual(1);
          await expectFinished(request);
        });

        it('counts the settlement at the low base fee that it waits for, once it is known', async () => {
          options.maxSettlementGasPrice = parseGwei('100');
          await restart();
          await setBaseFee(BASE_FEE);
          const request = await addTipOnly(101n, 50_000n);
          await act();
          expect(recorded.size).toEqual(0);
          options.lowBaseFee = parseGwei('1');
          // The execution itself still pays the base fee of now.
          await setBaseFee(BASE_FEE);
          await act();
          expect(recorded.size).toEqual(1);
          await expectFinished(request);
        });

        it('counts the settlement at no more than what the operator pays for it', async () => {
          await setBaseFee(BASE_FEE);
          // About a tenth of the gas price of now, for the most that a settlement takes.
          options.maxSettlementGasPrice = parseGwei('2');
          await restart();
          const request = await addTipOnly(101n, 50_000n);
          await act();
          expect(recorded.size).toEqual(1);
          await expectFinished(request);
        });
      });

      it('does not wait any longer once the base fee is low enough', async () => {
        const { ethPerFeeAsset } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
        const maxAztecPerGas = (parseGwei('20') * 10n ** 12n) / ethPerFeeAsset;
        const request = await addRequest({ maxAztecPerGas, maxPriorityAztecPerGas: maxAztecPerGas, relayTip: 0n });
        // Enough blocks for the next try to be some blocks away.
        for (let i = 0; i < 8; i++) {
          await setBaseFee(parseGwei('100'));
          await act();
        }
        expect(recorded.size).toEqual(0);
        await setBaseFee(parseGwei('5'));
        await act();
        expect(recorded.size).toEqual(1);
        await expectFinished(request);
      });

      it('tries less and less often a request that never pays, even if the base fee keeps going down', async () => {
        await setBaseFee(parseGwei('100'));
        await addRequest({ maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n, relayTip: 0n });
        await act();
        await mine(10);
        const rejected = await getRejected();
        // After 1, 2, 3 and 4 blocks.
        expect(rejected).toEqual({ unprofitable: 5 });
      });

      it('makes a transaction again if the base fee rises before it is mined', async () => {
        const request = await addRequest();
        await act();
        const [first] = await getSentCalls();
        // Too high for the first transaction, and still higher than what it offers after the fall of an empty block.
        await setBaseFee(2n * first.maxFeePerGas!);
        await expect(getExecutions(request)).resolves.toEqual([]);
        await act();
        const [, second] = await getSentCalls();
        expect(second.maxFeePerGas).toBeGreaterThan(first.maxFeePerGas!);
        await expectFinished(request);
        expectSameNonce(2);
      });

      it('does not pay more than what the operator accepts', async () => {
        options.maxGwei = 30;
        await restart();
        await setBaseFee(parseGwei('50'));
        const request = await addRequest({ relayTip: 1_000_000n * AZTEC });
        await act();
        expect(recorded.size).toEqual(0);
        await expectFinished(request);
        const [{ maxFeePerGas }] = await getSentCalls();
        expect(maxFeePerGas).toBeLessThanOrEqual(parseGwei('30'));
      });
    });

    describe('with arguments from elsewhere', () => {
      const addLookup = (payloadType: RelayPayloadType, handlerData: Buffer) =>
        addRequest({ maxTotalGasLimit: 900_000 }, [], { payloadType, flags: RelayFlag.RESOLVED_ARGS, handlerData });
      const addServerRequest = (path = '/quote') =>
        addLookup(RelayPayloadType.PLAIN_HTTP, Buffer.from(`https://app.one.test${path}`));
      const addResolverRequest = () => addLookup(RelayPayloadType.L1_RESOLVER, resolver.toBuffer());

      const respondWith =
        (data: Hex): RequestListener =>
        (_, res) =>
          res.setHeader('content-type', 'application/json').end(JSON.stringify({ data }));

      const setGateways = async (urls: string[], lookups: number) => {
        await l1.client.writeContract({
          address: resolver.toString(),
          abi: RelayResolverMockAbi,
          functionName: 'setGateways',
          args: [urls, BigInt(lookups)],
        });
        await mine();
      };

      /** Lets the relayer act on the same L1 block until it has sent a number of transactions. */
      const actUntilSent = (count: number) =>
        retryFastUntil(async () => {
          await act();
          return getSent().length >= count;
        }, `${count} transactions sent`);

      /** Returns the arguments that the target of a request got from the relayer. */
      const getResolvedArgs = async ({ id }: { id: Fr }): Promise<Buffer> => {
        const [hash] = await getExecutions({ id });
        const { logs } = await l1.publicClient.getTransactionReceipt({ hash });
        const [{ args }] = parseEventLogs({ abi: RelayTargetMockAbi, logs });
        const { fixedArgs } = makeExecutionPayload();
        // They come after the selector and the fixed arguments, with their length first.
        const tail = hexToBuffer(args.data).subarray(4 + fixedArgs.length);
        return tail.subarray(32, 32 + Number(bytesToBigInt(tail.subarray(0, 32))));
      };

      /** Settles a request from another account, and returns what the relayer gets for it. */
      const settle = async ({ core, txHash, messageHash }: CapturedRequest): Promise<bigint> => {
        await setVaultFunds(l1, 1_000_000n * AZTEC);
        await chain.prove(l1.rollupCheatCodes);
        await l1.cheatCodes.evmMine();
        const witness = await chain.getL2ToL1MembershipWitness(txHash, messageHash, 0);
        const before = await getTokens(l1, payee);
        const data = encodeSettle([{ core, witness: toOutboxWitness(witness!) }]);
        const hash = await l1.client.sendTransaction({ to: l1.contracts.vault.toString(), data, gas: 1_000_000n });
        await l1.cheatCodes.evmMine();
        await expect(l1.publicClient.getTransactionReceipt({ hash })).resolves.toMatchObject({ status: 'success' });
        return (await getTokens(l1, payee)) - before;
      };

      it('executes a request with the response of its server, and gets paid for it', async () => {
        appServer.respond = respondWith('0xabcd');
        const request = await addServerRequest();
        await actUntilSent(1);
        await expectFinished(request);
        await expect(getResolvedArgs(request)).resolves.toEqual(Buffer.from('abcd', 'hex'));
        expect(appServer.requests).toHaveLength(1);
        expect(JSON.parse(appServer.requests[0].body).context.relayRequestId).toBe(request.id.toString());
        await expect(settle(request)).resolves.toBeGreaterThan(10n * AZTEC);
      });

      it('executes a request with what its resolver returns, and gets paid for it', async () => {
        const request = await addResolverRequest();
        const { number } = await l1.publicClient.getBlock();
        await actUntilSent(1);
        await expectFinished(request);
        const types = parseAbiParameters('uint256 blockNumber, bytes32 requestId, bytes32, bytes, uint256');
        const [blockNumber, requestId] = decodeAbiParameters(types, await getResolvedArgs(request));
        expect([blockNumber, requestId]).toEqual([number, request.id.toString()]);
        expect(appServer.requests).toEqual([]);
        await expect(settle(request)).resolves.toBeGreaterThan(10n * AZTEC);
      });

      it('executes a request with what its resolver returns for the data of a gateway, and gets paid for it', async () => {
        await setGateways(['https://gateway.two.test/{sender}'], 2);
        appServer.respond = respondWith('0xabcd');
        const request = await addResolverRequest();
        await actUntilSent(1);
        await expectFinished(request);
        const types = parseAbiParameters('uint256 blockNumber, bytes responses');
        const [, responses] = decodeAbiParameters(types, await getResolvedArgs(request));
        expect(responses).toBe('0xabcdabcd');
        await expect(settle(request)).resolves.toBeGreaterThan(10n * AZTEC);
      });

      describe('of the enclaves of Oxide', () => {
        const hosts = ['fleet.one.test', 'fleet.two.test'];
        let deployments: TestOxideDeployment[];

        const addWithdrawal = async (deployment: TestOxideDeployment, host: string) => {
          const { messageHash, payload } = deployment.makeWithdrawal(`https://${host}/`);
          const request = await addRequest({ maxTotalGasLimit: 2_000_000 }, [messageHash], payload);
          await deployment.authorize(chain, request.txHash, messageHash);
          return request;
        };

        /** Returns the payments of a portal. */
        const getWithdrawals = ({ domain }: TestOxideDeployment) =>
          l1.publicClient.getContractEvents({
            address: domain.l1Portal.toString(),
            abi: OxidePortalMockAbi,
            eventName: 'Withdrawn',
            fromBlock: 0n,
          });

        beforeEach(async () => {
          await deployOxideAdapter(l1);
          deployments = await timesAsync(2, () => TestOxideDeployment.deploy(l1));
          for (const [i, host] of hosts.entries()) {
            servers[host] = await FakeAppServer.start();
            servers[host].respond = deployments[i].createResponder(servers[host]);
          }
        });

        it('executes withdrawals from portals that it does not know, each with its own fleet', async () => {
          const requests = [
            await addWithdrawal(deployments[0], hosts[0]),
            await addWithdrawal(deployments[1], hosts[1]),
          ];
          await act();
          expect(getSent()).toEqual([]);
          await oxideChain.prove(l1);
          await mineOnly();
          await actUntilSent(2);
          await expectFinished(...requests);
          for (const deployment of deployments) {
            await expect(getWithdrawals(deployment)).resolves.toHaveLength(1);
          }
          expect(hosts.map(host => servers[host].requests.length)).toEqual([2, 2]);
        });

        it('sends nothing with the fleet of another portal, and executes the others', async () => {
          const wrong = await addWithdrawal(deployments[0], hosts[1]);
          const good = await addWithdrawal(deployments[1], hosts[1]);
          await oxideChain.prove(l1);
          await mineOnly();
          await actUntilSent(1);
          await expectFinished(good);
          await expect(getExecutions(wrong)).resolves.toEqual([]);
          await expect(getWithdrawals(deployments[0])).resolves.toEqual([]);
        });

        it('only executes those from a portal in the list, and asks nothing for the others', async () => {
          options.rules = { oxidePortals: [deployments[0].domain.l1Portal] };
          await restart();
          const others = [await addWithdrawal(deployments[1], hosts[1]), await addWithdrawal(deployments[1], hosts[0])];
          const listed = await addWithdrawal(deployments[0], hosts[0]);
          await oxideChain.prove(l1);
          await mineOnly();
          await actUntilSent(1);
          await expectFinished(listed);
          for (const other of others) {
            await expect(getExecutions(other)).resolves.toEqual([]);
          }
          expect(signCount).toBe(1);
          expect(hosts.map(host => servers[host].connectionCount > 0)).toEqual([true, false]);
        });

        it('signs nothing for those from another portal, whoever asks', async () => {
          options.senderRules = { oxidePortals: [deployments[0].domain.l1Portal] };
          await restart();
          const other = await addWithdrawal(deployments[1], hosts[1]);
          await oxideChain.prove(l1);
          await mineOnly();
          await retryFastUntil(async () => {
            await act();
            return servers[hosts[1]].requests.length === 2;
          }, 'the signature of the enclave');
          await mine(3);
          expect([signCount, recorded.size]).toEqual([0, 0]);
          await expect(getExecutions(other)).resolves.toEqual([]);
        });

        it('asks for another signature if the archive changes before it is used', async () => {
          const server = servers[hosts[0]];
          const { respond } = server;
          let isReplaced = false;
          server.respond = (req, res) => {
            const isFirstSignature = server.requests.length === 2 && !isReplaced;
            isReplaced ||= isFirstSignature;
            const replace = async () => {
              await oxideChain.replaceArchive(l1);
              await mineOnly();
            };
            void (isFirstSignature ? replace() : Promise.resolve()).then(() => respond(req, res));
          };
          const request = await addWithdrawal(deployments[0], hosts[0]);
          await oxideChain.prove(l1);
          await mineOnly();
          await actUntilSent(1);
          await expectFinished(request);
          expect(server.requests).toHaveLength(3);
        });
      });

      it('sends nothing for a request without a valid response', async () => {
        await setGateways(['https://gateway.two.test'], 1);
        appServer.respond = (_, res) => res.end('<html>');
        const requests = [await addServerRequest(), await addResolverRequest()];
        await act();
        await retryFastUntil(() => appServer.requests.length >= 2, 'the requests');
        await mine(10);
        expect(getSent()).toEqual([]);
        expect(recorded.size).toBe(0);
        for (const request of requests) {
          await expect(stack.store.get(request.id)).resolves.toMatchObject({ attempted: false });
        }
        expect(stack.worker.getHealth()).toEqual({ isWorking: true });
      });

      it('asks again after a restart, with the attempts that are left', async () => {
        appServer.respond = respondWith('0x01');
        const request = await addServerRequest();
        await act();
        await retryFastUntil(() => appServer.requests.length === 1, 'the first request');
        await restart();
        expect(getSent()).toEqual([]);

        appServer.respond = respondWith('0x02');
        await actUntilSent(1);
        await expect(stack.store.recordLookupAttempt(request.id, 8)).resolves.toBe(3);
        await expectFinished(request);
        await expect(getResolvedArgs(request)).resolves.toEqual(Buffer.from([2]));
        expect(appServer.requests).toHaveLength(2);
      });

      it('stops asking once it has no attempts left, also after a restart', async () => {
        const request = await addServerRequest();
        for (let i = 0; i < 8; i++) {
          await expect(stack.store.recordLookupAttempt(request.id, 8)).resolves.toBe(i + 1);
        }
        await restart();
        await mine(3);
        expect(appServer.requests).toEqual([]);
        expect(getSent()).toEqual([]);
      });

      it('executes other requests while a server does not answer', async () => {
        const slowAnswer = promiseWithResolvers<void>();
        appServer.respond = (req, res) =>
          void (req.url === '/slow' ? slowAnswer.promise : Promise.resolve()).then(() => respondWith('0x01')(req, res));
        const slow = await addServerRequest('/slow');
        const others = [await addServerRequest('/fast'), await addRequest()];
        await actUntilSent(2);
        await mine();
        await expect(Promise.all(others.map(getExecutions))).resolves.toEqual([
          [expect.anything()],
          [expect.anything()],
        ]);
        await expect(getExecutions(slow)).resolves.toEqual([]);

        slowAnswer.resolve();
        await actUntilSent(3);
        await expectFinished(slow, ...others);
      });

      it('throws away a response if the request moved to another block in the meantime', async () => {
        const firstAnswer = promiseWithResolvers<void>();
        appServer.respond = (req, res) => {
          const { blockNumber } = JSON.parse(appServer.requests.at(-1)!.body).context.requestTx;
          const answer = respondWith(numberToHex(blockNumber, { size: 1 }));
          void (blockNumber === 1 ? firstAnswer.promise : Promise.resolve()).then(() => answer(req, res));
        };
        const request = await addServerRequest();
        await act();
        await retryFastUntil(() => appServer.requests.length === 1, 'the first request');

        chain.prune(0);
        const genesis = { number: BlockNumber(0), hash: genesisHash.toString() };
        const tip = {
          block: genesis,
          checkpoint: { number: CheckpointNumber(0), hash: GENESIS_CHECKPOINT_HEADER_HASH.toString() },
        };
        await stack.store.prune({ type: 'chain-pruned', block: genesis, checkpointed: tip, proven: tip });
        chain.addTx([]);
        const empty = await L2Block.random(BlockNumber(1), { txsPerBlock: 0 });
        await stack.store.addBlock(empty, []);
        await include(request);
        firstAnswer.resolve();
        await actUntilSent(1);
        await expectFinished(request);
        await expect(getResolvedArgs(request)).resolves.toEqual(Buffer.from([2]));
      });
    });

    it('signs only what reaches the minimum profit', async () => {
      const { ethPerFeeAsset } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
      const toWei = (aztec: bigint) => (aztec * ethPerFeeAsset) / 10n ** 12n;
      options.minProfitWei = toWei(1000n * AZTEC);
      await restart();
      const [low, high] = [await addRequest({ relayTip: 400n * AZTEC }), await addRequest({ relayTip: 1000n * AZTEC })];
      await act();
      await expectFinished(high);
      expect(getSent()).toHaveLength(1);
      await expect(getExecutions(low)).resolves.toEqual([]);
    });

    it('executes a request that only pays for its gas if the operator asks for no profit', async () => {
      const request = await addRequest({ relayTip: 0n });
      await act();
      await expectFinished(request);
    });

    it('does not count on what the request pays for gas that may not be left over', async () => {
      // The simulation leaves more than this, since the executor charges for a bit more gas than what it uses.
      options.minProfitWei = parseGwei('1');
      await restart();
      await addRequest({ relayTip: 0n });
      await act();
      expect(recorded.size).toEqual(0);
    });

    it('does not let requests with many messages that pay nothing delay one that pays', async () => {
      // More than what fits in the work of an L1 block, with as many messages as a transaction can have.
      for (let i = 0; i < 8; i++) {
        await addRequest(
          { maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n, relayTip: 0n },
          times(7, () => sha256ToField([Fr.random()])),
        );
      }
      const good = await addRequest({ relayTip: 0n });
      await chain.prove(l1.rollupCheatCodes);
      await mineOnly();
      await act();
      expect([...recorded.values()].map(({ work }) => work[0].key)).toEqual([getExecutionWorkKey(good.id)]);
      expect(chain.witnessCount).toEqual(0);
      await expectFinished(good);
    });

    it('signs only what the spend limit allows', async () => {
      const reserved: RiskedTransaction[] = [];
      let isAllowed = false;
      const checkLimit = () => {
        if (!isAllowed) {
          throw new RelayRejectedError('spend-limit', 'new-state', 'Too much');
        }
      };
      options.spendLimit = {
        ...NO_SPEND_LIMIT,
        reserve: async (_, tx) => {
          expect(recorded.size).toEqual(0);
          await sleep(1);
          checkLimit();
          reserved.push(tx);
        },
      };
      await restart();
      const request = await addRequest();
      await act();
      expect(recorded.size).toEqual(0);

      isAllowed = true;
      await expectFinished(request);
      const [{ gas, maxFeePerGas }] = await getSentCalls();
      const [{ sender, nonce }] = [...recorded.values()];
      expect(reserved).toEqual([{ sender, nonce, maxSpend: gas! * maxFeePerGas! }]);
    });

    if (route === 'private') {
      describe('with several blocks for each transaction', () => {
        beforeEach(async () => {
          options.maxBlocks = 3;
          options.accounts = 1;
          await restart();
        });

        const setNextBaseFee = (baseFee: bigint) => l1.cheatCodes.setNextBlockBaseFeePerGas(baseFee);

        const getNextBaseFee = async () =>
          (await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S)).nextBlock.baseFee;

        /** The highest base fee after another one. */
        const raise = (baseFee: bigint) => baseFee + baseFee / 8n;

        const getState = () => getAttempts()[0]?.state.type;

        it.each([
          [0, false],
          [1, false],
          [2, false],
          [0, true],
          [1, true],
          [2, true],
        ])(
          'sees the execution at once if %d blocks are of others first, with one request (restart: %s)',
          async (others, restarts) => {
            otherBlocks = others;
            const start = await getHead();
            const request = await addRequest();
            await act();
            expect(getAttempts()[0].target).toEqual({ blockNumber: start + 3n });
            for (let i = 0; i < others; i++) {
              await mine();
              expect(getState()).toEqual('live');
            }
            if (restarts) {
              await restart();
              await act();
            }
            await mine();
            await expect(getExecutions(request)).resolves.toHaveLength(1);
            expect(getState()).toEqual('mined');
            expect(stack.pool.getFreeAccounts()).toHaveLength(1);
            expect(endpoint.requests).toHaveLength(1);
            await expectFinished(request);
          },
        );

        it.each([1, 3, 5])('leaves no block without a transaction if all windows of %d miss', async maxBlocks => {
          options.maxBlocks = maxBlocks;
          await restart();
          setBehavior('drops');
          const request = await addRequest();
          const targets = await getTargetsOf(3 * maxBlocks);
          expect(targets).toEqual([1, 2, 3, 4].map(i => i * maxBlocks));

          await restart();
          await mine(maxBlocks);
          expect(getSent()).toHaveLength(5);
          setBehavior('includes');
          await mine(maxBlocks + 1);
          await expect(getExecutions(request)).resolves.toHaveLength(1);
          await expectFinished(request);
          expectSameNonce(getSent().length);
        });

        it('offers the same transaction for each window if the fees do not change', async () => {
          fixedBaseFee = parseGwei('1');
          await mineOnly();
          setBehavior('drops');
          const request = await addRequest();
          await expect(getTargetsOf(9)).resolves.toEqual([3, 6, 9, 12]);
          expect(new Set(getSent()).size).toEqual(1);
          setBehavior('includes');
          await expectFinished(request);
          expectSameNonce(5);
        });

        it.each([1, 3])(
          'lets an overdue call to the vault have the only account after a window of %d, and then goes on',
          async maxBlocks => {
            options.maxBlocks = maxBlocks;
            await restart();
            setBehavior('drops');
            await addRequest();
            await act();
            /** Tries to call the vault as the worker that settles does, after the executions had their chance. */
            const callVault = async (): Promise<boolean> => {
              const { vaultSender } = stack;
              const state = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
              const maxGasPrice = parseGwei('1000');
              const slot = await vaultSender.openSlot(SETTLEMENT_TASK, state, {
                maxGasPrice,
                maxBaseFee: maxGasPrice,
                priority: 'overdue',
              });
              vaultSender.endPass();
              if (typeof slot === 'string') {
                return false;
              }
              using _ = slot;
              const call = await vaultSender.simulate(
                slot,
                encodeFunctionData({ abi: RelayVaultAbi, functionName: 'AZTEC' }),
              );
              return vaultSender.send(slot, call!, new AbortController().signal);
            };
            let blocks = 0;
            while (!(await callVault()) && blocks < 40) {
              await mine();
              blocks++;
            }
            // It waits for 10 executions or for 25 blocks, and for the end of the window.
            expect(blocks).toBeLessThanOrEqual(25 + maxBlocks);
            const calls = endpoint.requests.length;
            expect(calls).toBeGreaterThanOrEqual(Math.floor(blocks / maxBlocks));

            setBehavior('includes');
            const next = await addRequest();
            await mine();
            expect(endpoint.requests).toHaveLength(calls + 1);
            await expect(callVault()).resolves.toBe(false);
            await mine();
            await expect(getExecutions(next)).resolves.toHaveLength(1);
          },
        );

        it.each<Behavior>(['refuses', 'fails'])(
          'keeps the account for the whole window if the endpoint %s, and then waits longer each time',
          async behavior => {
            setBehavior(behavior);
            const request = await addRequest();
            await act();
            await mine(2);
            expect(stack.pool.getFreeAccounts()).toEqual([]);
            await restart();
            await act();
            expect(stack.pool.getFreeAccounts()).toEqual([]);
            expect(getSent()).toHaveLength(1);
            await mine();
            expect(getSent()).toHaveLength(2);
            const { number } = await l1.publicClient.getBlock();
            await mine(10);
            const blocks = signed.map(({ target }) => Number(target.blockNumber - number));
            expect(blocks).toEqual([0, 3, 6, 10]);
            setBehavior('includes');
            await expectFinished(request);
            expectSameNonce(getSent().length);
          },
        );

        it('does not take the lack of an answer for a miss, also after a restart', async () => {
          setBehavior('includes-without-answer');
          otherBlocks = 2;
          const request = await addRequest();
          const received = waitUntilUnanswered();
          const acting = act();
          await received;
          await restart();
          await acting;
          await act();
          await mine(3);
          await expect(getExecutions(request)).resolves.toHaveLength(1);
          await expectFinished(request);
          expectSameNonce(1);
        });

        it('finds a transaction that lands after its window, and executes only once', async () => {
          setBehavior('drops');
          const request = await addRequest();
          await act();
          await mine(3);
          const [first, second] = getSent();
          expect(second).toBeDefined();
          await l1.publicClient.sendRawTransaction({ serializedTransaction: first });
          await expectFinished(request);
          await expect(getExecutions(request)).resolves.toEqual([keccak256(first)]);
          expectSameNonce(2);
        });

        it('can still land in its window if an L1 reorg takes the execution away', async () => {
          const request = await addRequest();
          await act();
          await mine();
          await expect(getExecutions(request)).resolves.toHaveLength(1);
          await l1.cheatCodes.reorgWithReplacement(1);
          await expect(getExecutions(request)).resolves.toEqual([]);
          await retryFastUntil(() => getState() === 'live', 'the pool to see the reorg');
          await act();
          await mine();
          await expect(getExecutions(request)).resolves.toHaveLength(1);
          await expectFinished(request);
          expectSameNonce(1);
        });

        describe('with the fees of L1', () => {
          it('can pay the highest base fee of its last block, and no more', async () => {
            const baseFee = await getNextBaseFee();
            const highest = raise(raise(baseFee));
            otherBlocks = 2;
            const request = await addRequest();
            await act();
            await setNextBaseFee(baseFee);
            await mineOnly();
            await setNextBaseFee(raise(baseFee));
            await mineOnly();
            await setNextBaseFee(highest);
            await mineOnly();
            await expect(getExecutions(request)).resolves.toHaveLength(1);
            const [{ maxFeePerGas, maxPriorityFeePerGas }] = await getSentCalls();
            expect(maxFeePerGas! - maxPriorityFeePerGas!).toBeGreaterThanOrEqual(highest);
            // The projection rounds up in each block.
            expect(maxFeePerGas! - maxPriorityFeePerGas!).toBeLessThanOrEqual(highest + 4n);
            await act();
            await expectFinished(request);
          });

          it.each([1, 2, 3])(
            'asks for no more than the %d blocks that the limit of the operator allows',
            async blocks => {
              // The gas price that it accepts is in gwei with decimals.
              await setNextBaseFee(parseGwei('40'));
              await mineOnly();
              const baseFee = await getNextBaseFee();
              const { executionPriorityFee } = await stack.pool.getFeeMarket();
              const highest = times(blocks - 1, () => 0).reduce(fee => raise(fee) + 1n, baseFee);
              options.maxGwei = Number(highest + executionPriorityFee) / 1e9 + 0.01;
              await restart();
              const request = await addRequest();
              const [target] = await getTargetsOf(1);
              expect(target).toEqual(blocks);
              await expectFinished(request);
            },
          );

          it.each([1, 2, 3])(
            'asks for no more than the %d blocks that the tip of the request pays for',
            async blocks => {
              await setNextBaseFee(parseGwei('20'));
              await mineOnly();
              const { ethPerFeeAsset, nextBlock } = await CanonicalL1State.latest(
                l1.publicClient,
                l1.contracts,
                SLOT_S,
              );
              const { executionPriorityFee } = await stack.pool.getFeeMarket();
              const highest = times(blocks - 1, () => 0).reduce(fee => raise(fee) + 1n, nextBlock.baseFee);
              const wei = (highest + executionPriorityFee) * BigInt(DEFAULT_GAS_LIMIT);
              const relayTip = (((wei * 101n) / 100n) * 10n ** 12n) / ethPerFeeAsset;
              const request = await addRequest({ maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n, relayTip });
              const [target] = await getTargetsOf(1);
              expect(target).toEqual(blocks);
              await expectFinished(request);
            },
          );

          it.each([1, 2, 3])(
            'asks for the %d blocks that the gas of the simulation allows, after others',
            async blocks => {
              await setNextBaseFee(parseGwei('20'));
              await mineOnly();
              const { ethPerFeeAsset, nextBlock } = await CanonicalL1State.latest(
                l1.publicClient,
                l1.contracts,
                SLOT_S,
              );
              const { executionPriorityFee } = await stack.pool.getFeeMarket();
              const highest = times(blocks - 1, () => 0).reduce(fee => raise(fee) + 1n, nextBlock.baseFee);
              // Pays for much more gas than what it can use, and the simulations say that it uses almost all of that.
              const gas = 10n * BigInt(DEFAULT_GAS_LIMIT);
              const relayTip = ((highest + executionPriorityFee) * gas * 10n ** 12n) / ethPerFeeAsset;
              extraGas = 9n * BigInt(DEFAULT_GAS_LIMIT);
              const request = await addRequest({ maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n, relayTip });
              let simulations = 0;
              onSimulated = () => void simulations++;
              const [target] = await getTargetsOf(0);
              expect(target).toEqual(blocks);
              // One more for the fees that it signs, unless the first ones were good.
              expect(simulations).toEqual(blocks === 3 ? 1 : 2);
              extraGas = 0n;
              await expectFinished(request);
            },
          );

          it('asks for no more than the blocks that the account can pay for', async () => {
            options.maxBlocks = 25;
            await restart();
            setBehavior('drops');
            const request = await addRequest();
            await act();
            const [{ gas, from }] = await getSentCalls();
            const { executionPriorityFee } = await stack.pool.getFeeMarket();
            const baseFee = await getNextBaseFee();
            // Enough to use the account, but not for so many blocks.
            const balance = (4n * baseFee + 2n * executionPriorityFee) * gas!;
            await l1.cheatCodes.rpcCall('anvil_setBalance', [from, numberToHex(balance)]);
            for (let i = 0; i < 25; i++) {
              await setNextBaseFee(baseFee);
              await mineOnly();
            }
            const [blocks] = await getTargetsOf(0);
            expect(blocks).toBeGreaterThan(1);
            expect(blocks).toBeLessThan(25);
            const [, { maxFeePerGas }] = await getSentCalls();
            expect(gas! * maxFeePerGas!).toBeLessThanOrEqual(balance);
            expect(gas! * raise(maxFeePerGas!)).toBeGreaterThan(balance);
            await l1.cheatCodes.rpcCall('anvil_setBalance', [from, numberToHex(100n * AZTEC)]);
            setBehavior('includes');
            await expectFinished(request);
          });

          it('leases a clean account for the next block even when it can only fund a shorter window', async () => {
            options.accounts = 2;
            options.maxBlocks = 25;
            await restart();
            const [dirty, clean] = stack.pool.getFreeAccounts();
            const lease = await stack.pool.tryAcquireLease({
              requirement: { gasLimit: 100_000n, blobCount: 0 },
              expiresInMs: HOUR_S * 1000,
              filter: address => address.equals(dirty),
            });
            const { number } = await l1.publicClient.getBlock();
            const { attempt, serializedTransaction } = await lease!.signForMempool({
              to: l1.contracts.vault.toString(),
              data: '0x',
              gasLimit: 100_000n,
              maxFeePerGas: 10n ** 11n,
              maxPriorityFeePerGas: 1n,
              target: { blockNumber: number + 1n },
              role: 'vault',
              work: [{ key: SETTLEMENT_TASK }],
            });
            lease![Symbol.dispose]();
            await mine(2);

            await setNextBaseFee(parseGwei('20'));
            await mineOnly();
            const { executionPriorityFee } = await stack.pool.getFeeMarket();
            const baseFee = await getNextBaseFee();
            // Enough for the next block and a shorter window, but not for the 25 blocks that the dirty account can fund.
            const balance = (4n * baseFee + 2n * executionPriorityFee) * BigInt(DEFAULT_GAS_LIMIT);
            await l1.cheatCodes.rpcCall('anvil_setBalance', [clean.toString(), numberToHex(balance)]);
            const request = await addRequest();
            const [blocks] = await getTargetsOf(0);
            const [{ from }] = await getSentCalls();
            expect(from.toLowerCase()).toEqual(clean.toString());
            expect(blocks).toBeGreaterThan(1);
            expect(blocks).toBeLessThan(25);
            await l1.cheatCodes.rpcCall('anvil_setBalance', [clean.toString(), numberToHex(100n * AZTEC)]);
            // The fixture owns this signed vault attempt. Resolve its nonce before asking the journal to forget it.
            await l1.publicClient.sendRawTransaction({ serializedTransaction });
            await mine(3);
            expect(getAttempts().find(({ hash }) => hash === attempt.hash)?.state).toMatchObject({
              type: 'mined',
              irreversible: true,
            });
            await stack.pool.attempts.forget([attempt.hash]);
            await expectFinished(request);
          });
        });

        it.each([1, 2, 3])('asks for no more than the %d blocks that fit in what can be in flight', async blocks => {
          const spends: bigint[] = [];
          let limit = 0n;
          options.spendLimit = {
            ...NO_SPEND_LIMIT,
            hasRoomFor: (_, { maxSpend }) => maxSpend <= limit,
            check: (_, { maxSpend }) => {
              spends.push(maxSpend);
              if (maxSpend > limit) {
                throw new RelayRejectedError('spend-limit', 'new-state', 'Too much');
              }
            },
            reserve: () => Promise.resolve(),
          };
          await restart();
          const request = await addRequest();
          await act();
          expect(getSent()).toEqual([]);
          // From three blocks to one.
          expect(spends).toHaveLength(3);
          expect(spends[0]).toBeGreaterThan(spends[1]);
          expect(spends[1]).toBeGreaterThan(spends[2]);
          const start = await getHead();
          limit = spends[3 - blocks];
          // The same L1 block, so that the prices are those above.
          await restart();
          await act();
          const [attempt] = [...recorded.values()];
          expect(attempt.target.blockNumber - start).toEqual(BigInt(blocks));
          expect(attempt.maxSpend).toEqual(limit);
          limit *= 10n;
          await expectFinished(request);
        });

        it.each([
          [0, 1],
          [SLOT_S - 1, 1],
          [SLOT_S, 2],
          [2 * SLOT_S, 3],
          [10 * SLOT_S, 3],
        ])('is not for blocks past the deadline, %d seconds after the next block', async (seconds, blocks) => {
          await mineOnly();
          const { nextBlock } = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
          const next = Math.max(Number(nextBlock.timestamp), Math.floor(dateProvider.now() / 1000));
          await addRequest({ deadline: BigInt(next + seconds) });
          setBehavior('drops');
          await expect(getTargetsOf(0)).resolves.toEqual([blocks]);
        });

        it('counts from now and not from the last block if slots were missed', async () => {
          await mineOnly();
          dateProvider.setTime(Number((await l1.publicClient.getBlock()).timestamp) * 1000);
          dateProvider.advanceTime(4 * SLOT_S);
          await addRequest({ deadline: BigInt(Math.floor(dateProvider.now() / 1000) + SLOT_S) });
          setBehavior('drops');
          await expect(getTargetsOf(0)).resolves.toEqual([2]);
        });

        it('does not let a transaction land after its arguments get old, and asks for others then', async () => {
          appServer.respond = (_, res) =>
            res.setHeader('content-type', 'application/json').end(JSON.stringify({ data: '0xabcd' }));
          setBehavior('drops');
          const handlerData = Buffer.from('https://app.one.test/quote');
          const start = await getHead();
          await addRequest({ maxTotalGasLimit: 900_000 }, [], {
            payloadType: RelayPayloadType.PLAIN_HTTP,
            flags: RelayFlag.RESOLVED_ARGS,
            handlerData,
          });
          const actUntilSent = (count: number) =>
            retryFastUntil(async () => {
              await act();
              return getSent().length >= count;
            }, `${count} transactions sent`);
          await actUntilSent(1);
          await mine(5);
          await actUntilSent(3);
          // They hold for a minute, which is five blocks.
          const targets = signed.map(({ target }) => Number(target.blockNumber - start));
          expect(targets).toEqual([3, 5, 8]);
        });

        describe('that nobody got', () => {
          /** Lets the relayer sign a transaction that it cannot send, since there is another block by then. */
          const signTooLate = async () => {
            const gate = promiseWithResolvers<void>();
            signerGate = gate.promise;
            const acting = act();
            await retryFastUntil(() => signCount === 1, 'the signer');
            await mineOnly();
            gate.resolve();
            signerGate = undefined;
            await acting;
            expect(recorded.size).toEqual(1);
            expect(getSent()).toEqual([]);
          };

          it.each([false, true])(
            'frees its account for the next block, with the same nonce (restart: %s)',
            async restarts => {
              const request = await addRequest();
              await signTooLate();
              if (restarts) {
                await restart();
              }
              const start = await getHead();
              await mine();
              expect(getSent()).toHaveLength(1);
              expect(signed.at(-1)!.target.blockNumber).toBeLessThanOrEqual(start + 4n);
              await mine();
              await expect(getExecutions(request)).resolves.toHaveLength(1);
              await expectFinished(request);
              expectSameNonce(2);
            },
          );

          it('frees the account if the signature is ready once nobody waits for it', async () => {
            options.signTimeoutMs = 200;
            await restart();
            const gate = promiseWithResolvers<void>();
            onSave = async (_, save) => {
              await gate.promise;
              await save();
            };
            const request = await addRequest();
            await act();
            expect(recorded.size).toEqual(0);
            gate.resolve();
            await retryFastUntil(() => recorded.size === 1, 'the signature');
            await retryFastUntil(() => getAttempts()[0]?.target.parentHash !== undefined, 'the shorter target');
            const [late] = recorded.keys();
            await mine();
            expect(getState()).toEqual('missed');
            await expectFinished(request);
            expect(getSent().map(tx => keccak256(tx))).not.toContain(late);
            expectSameNonce(2);
          });

          it('keeps the account until the last block if the journal cannot be written, and sends nothing', async () => {
            let saves = 0;
            onSave = async (_, save) => {
              if (++saves === 2) {
                throw new Error('The disk is full');
              }
              await save();
            };
            const start = await getHead();
            const request = await addRequest();
            await signTooLate();
            expect(saves).toEqual(2);
            expect(getAttempts()[0].target).toEqual({ blockNumber: start + 3n });
            await mine();
            expect(stack.pool.getFreeAccounts()).toEqual([]);
            await mine();
            expect(getSent()).toHaveLength(1);
            await expectFinished(request);
            expectSameNonce(2);
          });
        });

        it.each([false, true])(
          'holds the account until the end if someone else executes the request (and then it reverts: %s)',
          async lands => {
            otherBlocks = lands ? 1 : 3;
            const request = await addRequest();
            await act();
            const [{ to, data, gas, maxFeePerGas }] = await getSentCalls();
            const winner = await l1.client.sendTransaction({ to: to!, data, gas, maxFeePerGas: 2n * maxFeePerGas! });
            await mine();
            await expect(getExecutions(request)).resolves.toEqual([winner]);
            expect(stack.pool.getFreeAccounts()).toEqual([]);
            await mine();
            expect(stack.pool.getFreeAccounts()).toHaveLength(lands ? 1 : 0);
            await mine();
            expect(stack.pool.getFreeAccounts()).toHaveLength(1);
            expect(endpoint.requests).toHaveLength(1);

            const next = await addRequest();
            await act();
            await expectFinished(request, next);
            expect(endpoint.requests).toHaveLength(2);
            await expect(getOutcomes()).resolves.toEqual({ lost: 1, included: 1 });
          },
        );
      });
    }

    describe('with screening', () => {
      const { URL_SECRET, API_KEY } = FakeScreeningService;
      let service: FakeScreeningService;
      let logged: unknown[];

      beforeEach(async () => {
        logged = [];
        for (const level of ['error', 'warn', 'info', 'verbose', 'debug', 'trace'] as const) {
          jest.spyOn(workerLog, level).mockImplementation((...args: unknown[]) => void logged.push(args));
        }
        service = await FakeScreeningService.start();
      });

      afterEach(async () => {
        const { host } = new URL(service.url);
        await service.stop();
        jest.restoreAllMocks();
        const exported = JSON.stringify(await metrics.collect());
        const printed = `${inspect(logged)} ${inspect(options)} ${JSON.stringify(options.screening)}`;
        expect(logged.length).toBeGreaterThan(0);
        expect(exported + printed).not.toMatch(new RegExp(`${URL_SECRET}|${API_KEY}|${host}`));
      });

      const useScreening = async (method: 'simulateV1' | 'trace', denylist: Hex[]) => {
        options.screening = {
          maxAddresses: 20,
          denylist: new Set(denylist),
          service: { url: new SecretValue(service.url), apiKey: new SecretValue(API_KEY) },
          tracer: method === 'trace' ? { rpcUrls: [l1.rpcUrl] } : undefined,
        };
        await restart();
      };

      it.each(['simulateV1', 'trace'] as const)(
        'executes a request that the list and the service accept with %s',
        async method => {
          await useScreening(method, [EthAddress.random().toString()]);
          const request = await addRequest();
          await act();
          expect(getSent()).toHaveLength(1);
          expect(service.asked).toContain(target.toString());
          await expectFinished(request);
        },
      );

      it('signs nothing while the service is broken, goes on with the rest, and recovers', async () => {
        await useScreening('simulateV1', [EthAddress.random().toString()]);
        service.respond = res => res.writeHead(503).end(`${service.url} ${API_KEY}`);
        const request = await addRequest();
        await act();
        await mine(3);
        expect(recorded.size).toEqual(0);
        expect(service.requests.length).toBeGreaterThan(0);
        const { isWorking, lastError } = stack.worker.getHealth();
        expect(isWorking).toBe(false);
        expect(lastError?.message).toContain('screening service');
        // The pool follows L1, and the accounts are free for what the vault owes.
        expect(stack.pool.getHeadNumber()).toEqual(await l1.publicClient.getBlockNumber({ cacheTime: 0 }));
        expect(stack.pool.getFreeAccounts()).toHaveLength(2);

        service.respond = undefined;
        await expectFinished(request);
        expect(stack.worker.getHealth().isWorking).toBe(true);
      });

      it('does not ask the service about a call that does not earn enough', async () => {
        const state = await CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);
        options.minProfitWei = (1000n * AZTEC * state.ethPerFeeAsset) / 10n ** 12n;
        await useScreening('simulateV1', []);
        const low = await addRequest({ relayTip: 900n * AZTEC });
        await act();
        await mine(3);
        await expect(getExecutions(low)).resolves.toEqual([]);
        expect(service.requests).toEqual([]);

        const high = await addRequest({ relayTip: 1000n * AZTEC });
        await act();
        await expectFinished(high);
        expect(service.requests.length).toBeGreaterThan(0);
      });

      it('signs nothing for a target that is in the list, and does not tell the service', async () => {
        await useScreening('simulateV1', [target.toString()]);
        await addRequest();
        await act();
        await mine(5);
        expect(recorded.size).toEqual(0);
        expect(service.requests).toEqual([]);
        expect(stack.worker.getHealth().isWorking).toBe(true);
      });

      if (route === 'private') {
        it('does not let a transaction land after the answers of the service get old', async () => {
          options.maxBlocks = 3;
          await useScreening('simulateV1', []);
          setBehavior('drops');
          await addRequest();
          const targets = await getTargetsOf(28);
          // The answers hold for 25 blocks, and after that it asks again.
          expect(targets).toEqual([3, 6, 9, 12, 15, 18, 21, 24, 25, 28, 31]);
        });
      }

      it('does not ask again about the same addresses when a transaction misses its block', async () => {
        await useScreening('simulateV1', []);
        setBehavior('drops');
        const request = await addRequest();
        await act();
        const { asked } = service;
        await mine(3);
        expect(getSent().length).toBeGreaterThan(1);
        expect(service.asked).toEqual(asked);
        setBehavior('includes');
        await expectFinished(request);
      });
    });
  });
});
