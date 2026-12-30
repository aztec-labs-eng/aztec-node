import { type IL1AttemptStore, type L1Attempt, L1AttemptJournal } from '@aztec-labs/ethereum/l1-attempts';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { type PromiseWithResolvers, promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import {
  type ExecutionPayload,
  RelayCodecError,
  type RelayDeployment,
  RelayFlag,
  RelayPayloadType,
  type RelayTerms,
  computeMaxTotalGasLimit,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  BlockHash,
  type BlockQuery,
  GENESIS_CHECKPOINT_HEADER_HASH,
  L2Block,
  type L2TipId,
} from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { Attributes } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { setImmediate } from 'timers/promises';
import { type Hex, parseGwei } from 'viem';

import { AllowedApps } from './allowed-apps.js';
import { AllowedHosts } from './allowed-hosts.js';
import type { ArgsHandler, ArgsHandlerLimits, ArgsLookup, FoundArgs } from './args-handler.js';
import { ArgsLookups } from './args-lookups.js';
import { type RelayCall, RelayCallAssembler } from './call-assembler.js';
import { type RelayCallScreener, RelayCallSimulator } from './call-simulator.js';
import type { ExecutionPolicy } from './execution-policy.js';
import type { ExpectedProof } from './expected-proofs.js';
import { CanonicalL1State } from './l1-state.js';
import { RelayRejectedError, type RelayRetry } from './rejection.js';
import { RelayWorker } from './relay-worker.js';
import { RequestReservations } from './request-reservations.js';
import { type CapturedRequest, RelayRequestStore, openRelayRequestDatabase } from './request-store.js';
import { FakeL1 } from './test/fake_l1.js';
import { FakeSender, type SendBehavior } from './test/fake_sender.js';
import { TestL2Chain } from './test/l2_chain.js';
import { makeExecutionPolicy } from './test/policy.js';
import { makeCapturedRequest, makeExecutionPayload, makeRelayCore } from './test/requests.js';
import { type RelayWorkerConfig, resolveRelayWorkerConfig } from './worker-config.js';

const SLOT_S = 12;
const HOUR_S = 3600;
/** An L1 block is final after this many. */
const FINALITY_BLOCKS = 5;

describe('RelayWorker', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 31337,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(0xa0),
  };
  const [accountA, accountB] = [EthAddress.fromNumber(0x1a), EthAddress.fromNumber(0x1b)];
  const genesisHash = BlockHash.random();

  let dataDirectory: string;
  let database: AztecAsyncKVStore;
  let dateProvider: ManualDateProvider;
  let l1: FakeL1;
  let chain: TestL2Chain;
  let checkpointedBlock: number;
  let attemptStore: MemoryAttemptStore;

  // What a restart replaces.
  let store: RelayRequestStore;
  let journal: L1AttemptJournal;
  let sender: FakeSender;
  let reservations: RequestReservations;
  const log = createLogger('relayer:test:worker');
  let worker: RelayWorker;
  let assembler: RelayCallAssembler;
  let lookups: ArgsLookups;
  let telemetry: InMemoryMetrics;
  let stopped: (() => Promise<void>)[];
  let argsHandler: FakeArgsHandler;
  let handledTypes: RelayPayloadType[];
  let policy: ExecutionPolicy;
  /** The relayer screens its calls if a test sets it before it starts. */
  let screen: RelayCallScreener['screen'] | undefined;

  const getTimestamp = () => BigInt(Math.floor(dateProvider.now() / 1000));

  const getBlockId = (number: number) => ({
    number: BlockNumber(number),
    hash: chain.getBlockHash(number) ?? genesisHash.toString(),
  });
  const getTipId = (number: number): L2TipId => ({
    block: getBlockId(number),
    checkpoint: { number: CheckpointNumber(number), hash: GENESIS_CHECKPOINT_HEADER_HASH.toString() },
  });
  const blockSource = {
    getL2Tips: () =>
      Promise.resolve({
        proposed: getBlockId(chain.length),
        checkpointed: getTipId(checkpointedBlock),
        proven: getTipId(chain.provenBlock),
        finalized: getTipId(chain.finalBlock),
      }),
    getBlockData: (query: BlockQuery) => chain.getBlockData(query),
  };

  /** Requests that the store can hold. */
  let maxRequests: number;

  /** Starts a worker with what is on disk, and leaves behind the one that was running, as a crash does. */
  const start = async (config: Partial<RelayWorkerConfig> = {}, accounts = [accountA]) => {
    store = new RelayRequestStore(database, {
      deployment,
      initialBlockHash: genesisHash,
      limits: { maxRequests, maxPayloadBytes: 50_000_000 },
      onChange: changes => worker?.onRequestsChanged(changes),
    });
    await store.load();
    const client = l1.client;
    journal = await L1AttemptJournal.open({ client, store: attemptStore, l1ChainId: 31337, senders: accounts });
    await journal.reconcile(l1.head);
    const tracker = { requests: store };
    sender = new FakeSender(accounts, journal, tracker, l1, deployment);
    reservations = new RequestReservations(tracker, { attempts: journal });
    assembler = new RelayCallAssembler(chain, EthAddress.random(), {
      ...deployment,
      rollupAddress: l1.contracts.rollup,
    });
    const handlers = Object.fromEntries(handledTypes.map(type => [type, argsHandler]));
    lookups = new ArgsLookups(handlers, policy, dateProvider, { hasEarlyLookups: true });
    worker = new RelayWorker({
      tracker,
      reservations,
      policy,
      sender,
      assembler,
      lookups,
      simulator: new RelayCallSimulator(screen && { screen: (...params) => screen!(...params) }),
      blockSource,
      getL1State: () => CanonicalL1State.latest(client, l1.contracts, SLOT_S),
      config: resolveRelayWorkerConfig(config),
      telemetry,
      dateProvider,
      log,
      // The tests say when to look for work.
      pollIntervalMs: 3_600_000,
    });
    const started = { worker, sender };
    stopped.push(async () => {
      started.sender.release();
      await started.worker.stop();
    });
    await worker.start();
  };

  beforeEach(async () => {
    maxRequests = 10_000;
    dataDirectory = await mkdtemp(join(tmpdir(), 'relay-worker-test-'));
    database = await openRelayRequestDatabase({ dataDirectory, dataStoreMapSizeKb: 100_000 });
    dateProvider = new ManualDateProvider();
    l1 = new FakeL1(deployment, getTimestamp());
    chain = new TestL2Chain({ getRoots: () => Promise.resolve(times(32, () => Fr.fromString(l1.outboxRoot))) });
    checkpointedBlock = 0;
    attemptStore = new MemoryAttemptStore();
    telemetry = new InMemoryMetrics();
    stopped = [];
    argsHandler = new FakeArgsHandler();
    handledTypes = [RelayPayloadType.L1_RESOLVER];
    policy = makeExecutionPolicy();
    screen = undefined;
    await start();
  });

  afterEach(async () => {
    await Promise.all(stopped.map(stop => stop()));
    await telemetry.stop();
    await database.close();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  /** Mines L1 blocks, and lets the worker act after each. */
  const mine = async (count = 1) => {
    for (let i = 0; i < count; i++) {
      l1.mine();
      if (l1.head.number > FINALITY_BLOCKS) {
        l1.finalizedNumber = l1.head.number - BigInt(FINALITY_BLOCKS);
      }
      dateProvider.advanceTime(SLOT_S);
      if (!l1.isDown) {
        await journal.reconcile(l1.head);
      }
      await worker.sync();
    }
  };

  const makePayload = (overrides: Partial<ExecutionPayload> = {}) => ({ ...makeExecutionPayload(), ...overrides });

  const makeRequest = (
    terms: Partial<RelayTerms> = {},
    payload = makePayload(),
    app?: AztecAddress,
  ): CapturedRequest => {
    const { fixedArgs, flags, messages } = payload;
    const maxArgsLen = 4096;
    const params = { maxArgsLen, fixedArgsLength: fixedArgs.length, flags, messageCount: messages.length };
    return makeCapturedRequest(deployment, {
      payload,
      app,
      anchorTimestamp: getTimestamp(),
      terms: {
        maxArgsLen,
        maxTotalGasLimit: computeMaxTotalGasLimit(params, 100_000),
        maxAztecPerGas: 10n ** 18n,
        maxPriorityAztecPerGas: 10n ** 18n,
        deadline: getTimestamp() + BigInt(12 * HOUR_S),
        ...terms,
      },
    });
  };

  /** Adds an L2 block with requests, the first of which has a transaction with the given messages too. */
  const include = async (requests: CapturedRequest[], messages: Fr[] = []) => {
    const number = BlockNumber(chain.length + 1);
    const block = await L2Block.random(number, { txsPerBlock: 0, timestamp: getTimestamp() });
    chain.addTx(
      [...requests.slice(0, 1).map(r => r.messageHash), ...messages],
      requests[0]?.txHash,
      await block.hash(),
    );
    await store.addBlock(block, requests);
  };

  const addRequest = async (terms?: Partial<RelayTerms>, payload?: ExecutionPayload, app?: AztecAddress) => {
    const request = makeRequest(terms, payload, app);
    await include([request]);
    return request;
  };

  const pruneTo = async (number: number) => {
    const { block, ...tip } = getTipId(number);
    chain.prune(number);
    await store.prune({ type: 'chain-pruned', block, checkpointed: { block, ...tip }, proven: { block, ...tip } });
  };

  /** Proves all the L2 blocks. L1 has the root from the next block on. */
  const prove = () => {
    l1.outboxRoot = chain.getRoot().toString();
    chain.provenBlock = chain.length;
  };

  /** Message hashes have 248 bits. */
  const randomMessage = () => sha256ToField([Fr.random()]);

  const getSends = ({ id }: { id: Fr }) => sender.calls.filter(call => call.id === id.toString());
  const isRetained = async ({ id }: { id: Fr }) => (await store.get(id))?.attempted;
  const getSimulations = (payload: ExecutionPayload) =>
    l1.simulatedTargets.filter(target => target === payload.target.toString()).length;

  const expectExecutedOnce = ({ id }: { id: Fr }) =>
    expect(l1.getTransactions(id).filter(({ reverts }) => !reverts)).toHaveLength(1);

  /** Returns how many times requests could not be executed, by the reasons that there were. */
  const getRejected = async () => {
    const { 'aztec.relayer.execution.rejected_count': points = [] } = await telemetry.collect();
    const counted = points.filter(({ value }) => value !== 0);
    return Object.fromEntries(counted.map(({ value, attributes }) => [attributes[Attributes.ERROR_TYPE], value]));
  };

  describe('timing', () => {
    it('executes a request as soon as an L2 block has it, and only once', async () => {
      const request = await addRequest();
      await mine();
      expect(getSends(request)).toHaveLength(1);
      await expect(isRetained(request)).resolves.toBe(true);

      await mine(FINALITY_BLOCKS * 3);
      expectExecutedOnce(request);
      expect(sender.calls).toHaveLength(1);
      // It is still there to settle it, but nobody can execute it any more.
      await expect(store.get(request.id)).resolves.toMatchObject({
        payload: { status: 'unavailable', reason: 'closed' },
        attempted: true,
      });
    });

    it('waits for the checkpoint to be on L1 only for the apps that say so', async () => {
      const early = AztecAddress.fromNumberUnsafe(50);
      policy = makeExecutionPolicy({
        timing: 'l1-checkpoint',
        timingByApp: new Map([[early.toString(), 'l2-block']]),
      });
      await start();
      const [first, second] = [await addRequest(), await addRequest()];
      const other = await addRequest({}, undefined, early);
      await mine();
      expect(sender.calls.map(({ id }) => id)).toEqual([other.id.toString()]);

      checkpointedBlock = 1;
      await mine(3);
      expectExecutedOnce(first);
      expect(getSends(second)).toEqual([]);
    });

    it.each([
      ['its own message', { flags: RelayFlag.REQUIRE_PROVEN }],
      ['a message that it needs', { flags: RelayFlag.WITNESSES, messages: [{ hash: randomMessage() }] }],
    ])('waits for the proof of %s without using L1, and executes it with the root', async (_, overrides) => {
      const request = makeRequest({}, makePayload(overrides));
      await include([request], 'messages' in overrides ? overrides.messages.map(({ hash }) => hash) : []);
      await mine();
      const { requestCount } = l1;
      await worker.sync();
      dateProvider.advanceTime(SLOT_S);
      await worker.sync();
      expect(l1.requestCount).toEqual(requestCount);
      expect(chain.witnessCount).toEqual(0);

      prove();
      await mine();
      expect(getSends(request)).toHaveLength(1);
      await mine();
      expectExecutedOnce(request);
    });

    it('looks again at a request that waits for a proof if its message moves to an earlier block', async () => {
      const hash = randomMessage();
      const txHash = TxHash.random();
      const payload = makePayload({ flags: RelayFlag.WITNESSES, messages: [{ hash, txHash }] });
      const request = await addRequest({}, payload);
      await include([]);
      chain.addTx([hash], txHash);
      await mine();
      expect(sender.calls).toEqual([]);

      // The request keeps its block, and the message takes the place of an empty one.
      await pruneTo(1);
      chain.addTx([hash], txHash);
      prove();
      chain.addTx([]);
      await mine();
      expect(getSends(request)).toHaveLength(1);
    });
  });

  describe('end of the work on a request', () => {
    it('does not try a request past its deadline', async () => {
      sender.behavior = 'misses';
      const request = await addRequest({ deadline: getTimestamp() + BigInt(SLOT_S * 4) });
      await mine(4);
      const sends = getSends(request).length;
      expect(sends).toBeGreaterThan(0);
      await mine(100);
      expect(getSends(request)).toHaveLength(sends);
    });

    it.each([
      { name: '24 hours by default', config: {}, isExecuted: false },
      { name: 'longer if the operator asks', config: { monitoringWindowS: 48 * HOUR_S }, isExecuted: true },
    ])('stops after the monitoring window, also after a restart: $name', async ({ config, isExecuted }) => {
      const request = await addRequest({ deadline: getTimestamp() + BigInt(72 * HOUR_S) }, makePayload());
      dateProvider.advanceTime(25 * HOUR_S);
      l1 = new FakeL1(deployment, getTimestamp());
      await start(config);
      await mine();
      expect(getSends(request)).toHaveLength(isExecuted ? 1 : 0);
    });

    it('closes a request that somebody else executed, once that is final', async () => {
      const request = await addRequest();
      const hash: Hex = `0x${'ab'.repeat(32)}`;
      l1.pending.push({ hash, sender: EthAddress.random(), nonce: 0, requestId: request.id });
      await mine();
      await expect(store.get(request.id)).resolves.toMatchObject({ payload: { status: 'available' } });
      await mine(FINALITY_BLOCKS * 3);
      await expect(store.get(request.id)).resolves.toMatchObject({ payload: { reason: 'closed' }, attempted: false });
      expect(sender.calls).toEqual([]);
    });

    it('closes a request that it tried before if somebody else executed it, even if it pays too little now', async () => {
      sender.behavior = 'misses';
      const request = await addRequest({ relayTip: 100n });
      await mine();
      expect(getSends(request)).toHaveLength(1);
      sender.minTip = 200n;
      l1.pending.push({ hash: TxHash.random().toString(), sender: accountB, nonce: 0, requestId: request.id });
      await mine(FINALITY_BLOCKS * 3);
      await expect(store.get(request.id)).resolves.toMatchObject({
        payload: { status: 'unavailable', reason: 'closed' },
      });
    });

    it('does not work on requests that this relayer cannot execute', async () => {
      await addRequest({ executionAuthorityId: 5 });
      const handlerData = Buffer.from('https://app.one.test');
      const resolved = { payloadType: RelayPayloadType.PLAIN_HTTP, flags: RelayFlag.RESOLVED_ARGS, handlerData };
      await addRequest({}, makePayload(resolved));
      await mine();
      const { requestCount } = l1;
      const proofOnly = makeCapturedRequest(deployment, { core: makeRelayCore(undefined) });
      await include([{ ...proofOnly, payload: { status: 'none' } }]);
      dateProvider.advanceTime(SLOT_S);
      await worker.sync();
      expect(l1.requestCount).toEqual(requestCount);
      expect(l1.simulatedTargets).toEqual([]);
      expect(sender.calls).toEqual([]);
    });
  });

  describe('with a list of apps', () => {
    const [listed, other] = [50, 51].map(AztecAddress.fromNumberUnsafe);

    beforeEach(() => {
      policy = makeExecutionPolicy({ apps: AllowedApps.fromSetting('RELAYER_ALLOWED_APPS', [listed]) });
    });

    it('ignores the requests of others without using L1, and executes them after a restart with another list', async () => {
      await start();
      const [ignored, request] = [await addRequest({}, undefined, other), await addRequest({}, undefined, listed)];
      await mine(3);
      expectExecutedOnce(request);
      expect(l1.simulatedTargets).toHaveLength(1);
      expect(getSends(ignored)).toEqual([]);

      policy = makeExecutionPolicy();
      await start();
      await mine(3);
      expectExecutedOnce(ignored);
      expectExecutedOnce(request);
    });

    it('counts the requests that it leaves out by the reason, and not again in each block', async () => {
      const payloadTypes = { [RelayPayloadType.VANILLA]: false };
      policy = makeExecutionPolicy({ apps: policy.rules.apps, payloadTypes });
      await start();
      await addRequest({}, undefined, other);
      await addRequest({}, undefined, listed);
      await mine(3);
      await expect(getRejected()).resolves.toEqual({ 'app-not-allowed': 1, 'payload-not-allowed': 1 });
    });

    it('does not let the others take the work of a block or a place in the queue', async () => {
      await start({ maxWorkPerL1Block: 1 });
      await include(times(50, () => makeRequest({ relayTip: 10n ** 20n }, undefined, other)));
      const request = await addRequest({ relayTip: 1n }, undefined, listed);
      await mine();
      expect(getSends(request)).toHaveLength(1);
      expect(sender.calls).toHaveLength(1);
    });

    it('does not look up the arguments of others, nor offers them for a proof', async () => {
      const lookup = {
        payloadType: RelayPayloadType.L1_RESOLVER,
        flags: RelayFlag.RESOLVED_ARGS,
        handlerData: EthAddress.random().toBuffer(),
      };
      await start();
      await addRequest({}, makePayload(lookup), other);
      await mine();
      expect(argsHandler.lookups).toEqual([]);

      const waits = { flags: RelayFlag.REQUIRE_PROVEN };
      await addRequest({}, makePayload(waits), other);
      const request = await addRequest({}, makePayload(waits), listed);
      await mine();
      expect(worker.getWaitingForProof().map(({ id }) => id)).toEqual([request.id]);
    });

    it('does not repeat a transaction of an app that leaves the list, and gives its account to others', async () => {
      const removed = await addRequest({}, undefined, other);
      sender.behavior = 'misses';
      await mine();
      expect(getSends(removed)).toHaveLength(1);

      await start();
      const request = await addRequest({}, undefined, listed);
      await mine(FINALITY_BLOCKS * 3);
      expect(getSends(removed)).toEqual([]);
      expect(getSends(request).map(({ account }) => account)).toEqual([accountA]);
      expectExecutedOnce(request);
    });

    it('takes the result of a transaction of an app that leaves the list', async () => {
      const removed = await addRequest({}, undefined, other);
      l1.mine();
      dateProvider.advanceTime(SLOT_S);
      await journal.reconcile(l1.head);
      await worker.sync();
      expect(getSends(removed)).toHaveLength(1);

      await start();
      await mine(FINALITY_BLOCKS * 3);
      expect(sender.calls).toEqual([]);
      expectExecutedOnce(removed);
      await expect(isRetained(removed)).resolves.toBe(true);
    });
  });

  describe('L2 reorgs', () => {
    it('stops with a request that leaves the chain, and starts over if another transaction brings it back', async () => {
      const payload = makePayload();
      l1.revertingTargets.add(payload.target.toString());
      const request = await addRequest({}, payload);
      await mine(20);
      const simulations = getSimulations(payload);

      await pruneTo(0);
      await mine(20);
      expect(getSimulations(payload)).toEqual(simulations);

      l1.revertingTargets.clear();
      await include([{ ...request, txHash: TxHash.random() }]);
      await mine();
      expect(getSends(request)).toHaveLength(1);
    });

    it('does not execute a request that the node no longer has, even if the store has it', async () => {
      const request = await addRequest();
      chain.prune(0);
      chain.addTx([]);
      await mine(3);
      expect(getSends(request)).toEqual([]);
    });

    it('does not send a request that leaves the chain while its call is simulated', async () => {
      const request = await addRequest();
      l1.onSimulate = () => pruneTo(0);
      await mine();
      expect(l1.simulatedTargets).toHaveLength(1);
      expect(sender.calls).toEqual([]);

      l1.onSimulate = undefined;
      await include([{ ...request, txHash: TxHash.random() }]);
      await expect(isRetained(request)).resolves.toBe(false);
      await mine();
      expect(getSends(request)).toHaveLength(1);
    });

    it('does not execute again a request that comes back while its transaction can land', async () => {
      await start({}, [accountA, accountB]);
      sender.behavior = 'misses';
      const request = await addRequest();
      await mine();
      const [{ hash, account }] = getSends(request);

      await pruneTo(0);
      await include([{ ...request, txHash: TxHash.random() }]);
      await worker.sync();
      expect(getSends(request)).toHaveLength(1);

      // The first transaction lands after its target, instead of the second one.
      l1.pending.push({ hash: hash!, sender: account, nonce: 0, requestId: request.id });
      await mine(FINALITY_BLOCKS * 3);
      expect(getSends(request)).toHaveLength(1);
      expectExecutedOnce(request);
    });
  });

  describe('L1 reorgs', () => {
    it('executes again a request whose execution was undone', async () => {
      const request = await addRequest();
      await mine(2);
      expectExecutedOnce(request);
      l1.reorg(1);
      expect(l1.getTransactions(request.id)).toEqual([]);
      await mine(4);
      expectExecutedOnce(request);
      expect(new Set(getSends(request).map(({ account }) => account.toString()))).toEqual(
        new Set([accountA.toString()]),
      );
    });
  });

  describe('errors', () => {
    it('waits while L1 is down, reports it, and goes on without a penalty for the requests', async () => {
      const request = await addRequest();
      l1.isDown = true;
      await mine(10);
      expect(worker.getHealth()).toMatchObject({
        isWorking: false,
        lastError: { message: expect.stringContaining('Cannot execute relay requests') },
      });

      l1.isDown = false;
      dateProvider.advanceTime(64);
      await mine();
      expect(getSends(request)).toHaveLength(1);
      expect(worker.getHealth()).toMatchObject({ isWorking: true, lastError: expect.anything() });
    });

    it.each(['when it finds a request', 'when it starts'])('tries again if the store fails %s', async when => {
      const read = jest.spyOn(RelayRequestStore.prototype, 'getExecutable');
      try {
        const request = await addRequest();
        read.mockRejectedValueOnce(new Error('The disk does not answer'));
        if (when === 'when it starts') {
          await start();
        }
        await mine(3);
        expectExecutedOnce(request);
        expect(worker.getHealth()).toMatchObject({
          isWorking: true,
          lastError: { message: expect.stringContaining('The disk does not answer') },
        });
        await expect(getRejected()).resolves.toEqual({});
      } finally {
        read.mockRestore();
      }
    });

    it('leaves out a request whose payload cannot be decoded, and executes the others', async () => {
      const [broken, other] = [makeRequest(), makeRequest()];
      const { getExecutable } = RelayRequestStore.prototype;
      const read = jest.spyOn(RelayRequestStore.prototype, 'getExecutable').mockImplementation(function (
        this: RelayRequestStore,
        id,
      ) {
        const isBroken = id.equals(broken.id);
        return isBroken
          ? Promise.reject(new RelayCodecError('payload_hash_mismatch', 'The payload is another one'))
          : getExecutable.call(this, id);
      });
      try {
        await include([broken, other]);
        await mine(3);
        expectExecutedOnce(other);
        expect(getSends(broken)).toEqual([]);
        expect(worker.getHealth()).toEqual({ isWorking: true });
        await expect(getRejected()).resolves.toEqual({ 'invalid-request': 1 });
      } finally {
        read.mockRestore();
      }
    });

    it('blames L1 and not the request if L1 goes down during a simulation', async () => {
      const request = await addRequest();
      l1.onSimulate = () => {
        l1.isDown = true;
        return Promise.reject(new Error('The connection was lost'));
      };
      await mine();
      expect(worker.getHealth().isWorking).toBe(false);

      l1.isDown = false;
      l1.onSimulate = undefined;
      dateProvider.advanceTime(1);
      await worker.sync();
      expect(getSends(request)).toHaveLength(1);
      expect(worker.getHealth().isWorking).toBe(true);
    });

    it('waits longer after each error of a request, up to a limit, and does not hold back others', async () => {
      const config = { initialRetryDelayMs: SLOT_S * 1000, maxRetryDelayMs: SLOT_S * 4000 };
      await start(config, [accountA, accountB]);
      const payload = makePayload();
      l1.failingTargets.add(payload.target.toString());
      const [failing, other] = [await addRequest({ relayTip: 900n }, payload), await addRequest()];

      const blocksWithTries: number[] = [];
      for (const block of times(20, i => i)) {
        const before = getSimulations(payload);
        await mine();
        if (getSimulations(payload) > before) {
          blocksWithTries.push(block);
        }
      }
      expect(blocksWithTries).toEqual([0, 1, 3, 7, 11, 15, 19]);
      expectExecutedOnce(other);
      expect(worker.getHealth().isWorking).toBe(true);

      l1.failingTargets.clear();
      await mine(4);
      expect(getSends(failing)).toHaveLength(1);
    });

    it('tries nothing until L1 can simulate, and lets others use the accounts in the meantime', async () => {
      l1.canSimulate = false;
      await start();
      const request = await addRequest();
      await mine(3);
      expect(sender.calls).toEqual([]);
      expect(worker.getHealth()).toMatchObject({ isWorking: false, lastError: expect.anything() });
      const state = await CanonicalL1State.latest(l1.client, l1.contracts, SLOT_S);
      expect(worker.isWaitingForAccount(state)).toBe(false);

      l1.canSimulate = true;
      await mine(3);
      expectExecutedOnce(request);
      expect(worker.getHealth().isWorking).toBe(true);
    });

    it('only holds back the requests that it cannot screen, and reports it without blaming L1', async () => {
      const payload = makePayload();
      const isUnclear = (call: RelayCall) => call.payload.target.equals(payload.target);
      screen = call =>
        isUnclear(call)
          ? Promise.reject(new Error('No answer from https://key@example.org'))
          : Promise.resolve({ status: 'accepted' });
      await start({ initialRetryDelayMs: SLOT_S * 1000, maxRetryDelayMs: SLOT_S * 1000 });
      const unclear = await addRequest({}, payload);
      await mine();
      const { isWorking, lastError } = worker.getHealth();
      expect(isWorking).toBe(false);
      expect(lastError?.message).toContain('Cannot screen');
      expect(lastError?.message).not.toContain('key@');

      const other = await addRequest();
      await mine(4);
      expectExecutedOnce(other);
      expect(getSends(unclear)).toEqual([]);
      await expect(isRetained(unclear)).resolves.toBe(false);

      screen = () => Promise.resolve({ status: 'accepted' });
      await mine(2);
      expectExecutedOnce(unclear);
      expect(worker.getHealth().isWorking).toBe(true);
    });

    it('does not report a screening that failed once its request is gone', async () => {
      screen = () => Promise.reject(new Error('No answer'));
      await start();
      await addRequest({ deadline: getTimestamp() + BigInt(SLOT_S * 3) });
      await mine();
      expect(worker.getHealth().isWorking).toBe(false);
      await mine(4);
      expect(worker.getHealth().isWorking).toBe(true);
    });

    it('does not try again a request that is refused for good', async () => {
      let count = 0;
      screen = () => {
        count++;
        return Promise.resolve({ status: 'refused', reason: 'listed', isFinal: true });
      };
      await start();
      const request = await addRequest();
      await mine(10);
      expect(count).toEqual(1);
      expect(getSends(request)).toEqual([]);
      expect(worker.getHealth().isWorking).toBe(true);
    });

    it('does not wait for the screener to stop', async () => {
      const started = promiseWithResolvers<void>();
      screen = (_call, _tx, _participants, signal) => {
        started.resolve();
        return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));
      };
      await start();
      const request = await addRequest();
      l1.mine();
      dateProvider.advanceTime(SLOT_S);
      const sync = worker.sync();
      await started.promise;
      await worker.stop();
      await sync;
      expect(getSends(request)).toEqual([]);
    });
  });

  describe('senders', () => {
    it.each<{ behavior: SendBehavior; when: string }>([
      { behavior: 'fails-before-signing', when: 'before' },
      { behavior: 'fails-after-signing', when: 'after' },
    ])('executes a request once if the sender fails $when it signs', async ({ behavior }) => {
      const request = await addRequest();
      sender.behavior = behavior;
      await mine();
      expect(getSends(request)).toHaveLength(1);
      await expect(isRetained(request)).resolves.toBe(behavior === 'fails-after-signing');

      sender.behavior = 'lands';
      await mine(FINALITY_BLOCKS * 3);
      expectExecutedOnce(request);
      expect(l1.getTransactions(request.id)).toHaveLength(1);
    });

    it('tries again with the same account after a transaction misses its block', async () => {
      await start({}, [accountA, accountB]);
      sender.behavior = 'misses';
      const request = await addRequest();
      await mine();
      const [{ account }] = getSends(request);
      // The other account is free all the time.
      await mine(10);
      sender.behavior = 'lands';
      await mine(10);
      expect(getSends(request).length).toBeGreaterThan(2);
      expect(getSends(request).every(send => send.account.equals(account))).toBe(true);
      expectExecutedOnce(request);
    });

    it('tries at once after each window that a private endpoint accepted, and also after a restart', async () => {
      sender.behavior = 'misses';
      sender.window = 3;
      const request = await addRequest();
      await mine(12);
      const count = getSends(request).length;
      expect(count).toBeGreaterThanOrEqual(4);

      await start();
      sender.behavior = 'misses';
      sender.window = 3;
      await mine(12);
      expect(getSends(request).length).toBeGreaterThanOrEqual(4);
      sender.behavior = 'lands';
      await mine(3);
      expectExecutedOnce(request);
    });

    it.each(['uncertain', 'not-sent', 'public'] as const)(
      'waits longer after each miss of a transaction that was %s',
      async outcome => {
        sender.behavior = 'misses';
        sender.outcome = outcome;
        const request = await addRequest();
        await mine(30);
        // After 1 + 2 + ... + 7 blocks.
        expect(getSends(request).length).toBeGreaterThan(4);
        expect(getSends(request).length).toBeLessThanOrEqual(8);
      },
    );

    it('does not try again a request whose transaction reverted', async () => {
      sender.behavior = 'reverts';
      const request = await addRequest();
      await mine(FINALITY_BLOCKS * 4);
      expect(getSends(request)).toHaveLength(1);
      await start();
      await mine(FINALITY_BLOCKS * 4);
      expect(getSends(request)).toEqual([]);
      expect(l1.getTransactions(request.id)).toHaveLength(1);
    });

    it('does not try again a request if it finds out during the simulation that its transaction reverted', async () => {
      sender.behavior = 'misses';
      const request = await addRequest();
      await mine();
      const [{ hash, account }] = getSends(request);
      l1.mine();
      await journal.reconcile(l1.head);

      // The transaction lands late, and is already final when the journal sees it.
      l1.pending.push({ hash: hash!, sender: account, nonce: 0, requestId: request.id, reverts: true });
      times(FINALITY_BLOCKS * 3, () => l1.mine());
      l1.finalizedNumber = l1.head.number - BigInt(FINALITY_BLOCKS);
      dateProvider.advanceTime(SLOT_S * FINALITY_BLOCKS * 3);
      l1.onSimulate = () => journal.reconcile(l1.head).then(() => {});
      await worker.sync();
      expect(l1.simulatedTargets).toHaveLength(2);

      await mine(5);
      expect(getSends(request)).toHaveLength(1);
    });

    it.each([
      { name: 'the first time', earlier: 0 },
      { name: 'after another transaction', earlier: 1 },
    ])('does not send again what the sender did not record: $name', async ({ earlier }) => {
      sender.behavior = 'misses';
      const request = await addRequest();
      await (earlier > 0 ? mine() : Promise.resolve());
      sender.behavior = 'forgets-to-record';
      await mine(8);
      expect(getSends(request)).toHaveLength(earlier + 1);
      await expect(isRetained(request)).resolves.toBe(true);
    });

    it('does not simulate what the sender does not want', async () => {
      sender.rejection = { code: 'screened-out', retry: 'new-state', message: 'It pays too little' };
      const request = await addRequest();
      await mine(3);
      expect(l1.simulatedTargets).toEqual([]);
      await expect(isRetained(request)).resolves.toBe(false);

      sender.rejection = undefined;
      await mine(3);
      expect(getSends(request)).toHaveLength(1);
    });

    it('warns once about each request that does not fit in the limit by itself', async () => {
      using warn = jest.spyOn(log, 'warn');
      const message = 'Up to 3 ETH would not fit';
      sender.rejection = { code: 'spend-limit', retry: 'new-state', message };
      const requests = [await addRequest(), await addRequest()];
      await mine(3);
      expect(warn).not.toHaveBeenCalled();

      sender.rejection = { ...sender.rejection, exceedsWholeLimit: true };
      await mine(20);
      const warnings = warn.mock.calls.map(([text]) => text);
      expect(warnings).toHaveLength(2);
      requests.forEach(({ id }) => expect(warnings).toContainEqual(expect.stringContaining(id.toString())));
      warnings.forEach(text => expect(text).toContain(message));
    });

    it('does not use L1 while all accounts are busy', async () => {
      sender.behavior = 'hangs-after-signing';
      await addRequest();
      l1.mine();
      dateProvider.advanceTime(SLOT_S);
      const sync = worker.sync();
      await sender.hanging.promise;
      await addRequest();
      const { requestCount } = l1;
      dateProvider.advanceTime(SLOT_S);
      const secondSync = worker.sync();
      for (let i = 0; i < 20; i++) {
        await setImmediate();
      }
      expect(l1.requestCount).toEqual(requestCount);
      sender.release();
      await Promise.all([sync, secondSync]);
    });

    it('leaves alone a request that another part of the relayer reserved', async () => {
      const request = await addRequest();
      const reservation = reservations.tryReserve(request.id)!;
      expect(reservations.tryReserve(request.id)).toBeUndefined();
      await mine(3);
      expect(sender.calls).toEqual([]);
      await reservation.end();
      await mine();
      expect(getSends(request)).toHaveLength(1);
    });

    it('simulates again with a shorter quote, skips screening on the first one, and counts retry work', async () => {
      const screenedFees: bigint[] = [];
      screen = (_call, tx) => {
        screenedFees.push(tx.maxFeePerGas);
        return Promise.resolve({ status: 'accepted' });
      };
      await start({ maxWorkPerL1Block: 2 }, [accountA, accountB]);
      const shorterFees = { maxFeePerGas: parseGwei('5'), maxPriorityFeePerGas: parseGwei('1') };
      sender.shorterFees = shorterFees;
      const first = await addRequest({ relayTip: 1000n });
      await mine();
      expect(l1.simulatedTargets).toHaveLength(2);
      expect(screenedFees).toEqual([shorterFees.maxFeePerGas]);
      expect(journal.getAttempts().map(({ maxFeePerGas }) => maxFeePerGas)).toEqual([shorterFees.maxFeePerGas]);
      expect(getSends(first)).toHaveLength(1);

      // The first request used one unit for net-tip pricing and one for the shorter retry, leaving none for this block.
      sender.shorterFees = undefined;
      const second = await addRequest({ relayTip: 500n });
      await worker.sync();
      expect(getSends(second)).toEqual([]);

      await mine(2);
      expect(getSends(second)).toHaveLength(1);
      expectExecutedOnce(first);
      expectExecutedOnce(second);
    });

    it('does not simulate a shorter quote after stopping', async () => {
      const started = promiseWithResolvers<void>();
      const gate = promiseWithResolvers<void>();
      l1.onSimulate = () => {
        started.resolve();
        return gate.promise;
      };
      sender.shorterFees = { maxFeePerGas: parseGwei('5'), maxPriorityFeePerGas: parseGwei('1') };
      const request = await addRequest();
      l1.mine();
      dateProvider.advanceTime(SLOT_S);
      const sync = worker.sync();
      await started.promise;
      const stopping = worker.stop();
      gate.resolve();
      await Promise.all([stopping, sync]);
      expect(l1.simulatedTargets).toHaveLength(1);
      expect(getSends(request)).toEqual([]);
    });
  });

  describe('priority for the accounts', () => {
    const isWaiting = async () =>
      worker.isWaitingForAccount(await CanonicalL1State.latest(l1.client, l1.contracts, SLOT_S));

    const getHeld = async (options?: { onlyForNextBlock: boolean }) =>
      worker.getHeldAccounts(await CanonicalL1State.latest(l1.client, l1.contracts, SLOT_S), options);

    /** Lets the worker do all that it can on a new L1 block, for which it needs one poll per try and account. */
    const mineAndPoll = async () => {
      await mine();
      for (let poll = 0; poll < 10; poll++) {
        dateProvider.advanceTime(1);
        await worker.sync();
      }
    };

    it('waits for one until it knows its requests', async () => {
      const state = await CanonicalL1State.latest(l1.client, l1.contracts, SLOT_S);
      await worker.stop();
      const starting = worker.start();
      expect(worker.isWaitingForAccount(state)).toBe(true);
      await starting;
      await mineAndPoll();
      await expect(isWaiting()).resolves.toBe(false);
    });

    it('waits for one while a request has none, and not once it is sent', async () => {
      await start({}, [accountA]);
      await mineAndPoll();
      sender.behavior = 'misses';
      const request = await addRequest();
      await expect(isWaiting()).resolves.toBe(true);
      await mineAndPoll();
      expect(getSends(request)).toHaveLength(1);
      await expect(isWaiting()).resolves.toBe(false);
      // Its transaction can be replaced in the next block.
      await mine(FINALITY_BLOCKS);
      sender.behavior = 'lands';
      await mine(FINALITY_BLOCKS);
      await expect(isWaiting()).resolves.toBe(false);
    });

    it('does not wait for one for a request without its proof, or that failed in this block', async () => {
      const bad = makePayload();
      l1.revertingTargets.add(bad.target.toString());
      await addRequest({}, bad);
      await addRequest({}, makePayload({ flags: RelayFlag.REQUIRE_PROVEN }));
      await expect(isWaiting()).resolves.toBe(true);
      await mineAndPoll();
      await expect(isWaiting()).resolves.toBe(false);
      prove();
      l1.mine();
      await expect(isWaiting()).resolves.toBe(true);
    });

    it('keeps the account of a transaction that missed its block, and does not wait for another one', async () => {
      await start({}, [accountA, accountB]);
      sender.behavior = 'misses';
      const request = await addRequest();
      await mineAndPoll();
      const [{ account }] = getSends(request);
      await mine(2);
      expect((await getHeld()).map(String)).toEqual([account.toString()]);

      // The request has to wait for that account, so the other one is free for anything else.
      sender.occupy(account);
      l1.mine();
      l1.mine();
      l1.mine();
      await expect(isWaiting()).resolves.toBe(false);
    });

    it('keeps the account until it knows whether the request can be tried again', async () => {
      sender.behavior = 'misses';
      await addRequest();
      await mineAndPoll();
      l1.mine();
      l1.mine();
      await journal.reconcile(l1.head);
      const state = await CanonicalL1State.latest(l1.client, l1.contracts, SLOT_S);
      await worker.stop();
      const starting = worker.start();
      expect(worker.getHeldAccounts(state, { onlyForNextBlock: true })).toHaveLength(1);
      await starting;
    });

    it('does not keep the account from what cannot wait if the request cannot be in the next block', async () => {
      const payload = makePayload();
      sender.behavior = 'misses';
      sender.outcome = 'public';
      await addRequest({}, payload);
      await mineAndPoll();
      l1.mine();
      l1.mine();
      await journal.reconcile(l1.head);
      await expect(getHeld()).resolves.toHaveLength(1);
      await expect(getHeld({ onlyForNextBlock: true })).resolves.toHaveLength(1);

      l1.revertingTargets.add(payload.target.toString());
      await mineAndPoll();
      await expect(getHeld()).resolves.toHaveLength(1);
      await expect(getHeld({ onlyForNextBlock: true })).resolves.toEqual([]);
      l1.mine();
      l1.mine();
      l1.mine();
      await expect(getHeld({ onlyForNextBlock: true })).resolves.toHaveLength(1);
    });

    it('does not keep the account from what cannot wait if a private endpoint accepted the transaction', async () => {
      sender.behavior = 'misses';
      await addRequest();
      await mineAndPoll();
      await mineAndPoll();
      await expect(getHeld()).resolves.toHaveLength(1);
      await expect(getHeld({ onlyForNextBlock: true })).resolves.toEqual([]);
    });

    it('does not keep the account of a request once it is too late to execute it', async () => {
      sender.behavior = 'misses';
      await addRequest({ deadline: getTimestamp() + 60n });
      await mineAndPoll();
      await mine(20);
      expect(await getHeld()).toEqual([]);
    });

    it('does not wait for one if the work of the block is done, although there is more', async () => {
      const bad = makePayload();
      l1.revertingTargets.add(bad.target.toString());
      await include(times(20, () => makeRequest({}, bad)));
      await start({ maxWorkPerL1Block: 8 });
      await mineAndPoll();
      await expect(isWaiting()).resolves.toBe(false);
      l1.mine();
      await expect(isWaiting()).resolves.toBe(true);
    });
  });

  describe('restarts', () => {
    /** Leaves the worker in the middle of a call, and starts another one on the same stores. */
    const crash = async (behavior: SendBehavior) => {
      sender.behavior = behavior;
      const { calls } = sender;
      l1.mine();
      dateProvider.advanceTime(SLOT_S);
      await journal.reconcile(l1.head);
      void worker.sync();
      await sender.hanging.promise;
      await start({}, [accountA, accountB]);
      return calls[0];
    };

    it('executes a request if it stopped before it signed the transaction', async () => {
      const request = await addRequest();
      await crash('hangs-before-signing');
      await expect(isRetained(request)).resolves.toBe(true);
      await mine(3);
      expect(getSends(request)).toHaveLength(1);
      expectExecutedOnce(request);
    });

    it.each(['hangs-before-signing', 'hangs-after-signing'] as const)(
      'goes on with a request that %s if the store has no room for others',
      async behavior => {
        maxRequests = 1;
        // Without a transaction it loses its mark before it is tried again, and then the store only keeps the highest tip.
        const request = await addRequest({ relayTip: 2n });
        const other = await addRequest({ relayTip: 1n });
        await crash(behavior);
        l1.pending = [];
        expect(store.isFull).toBe(true);
        await mine(4);
        expect(getSends(other)).toEqual([]);
        expect(getSends(request)).toHaveLength(1);
        expectExecutedOnce(request);
      },
    );

    it('takes back the mark of a request that it did not sign if it cannot be executed any more', async () => {
      const payload = makePayload();
      const request = await addRequest({}, payload);
      await crash('hangs-before-signing');
      l1.revertingTargets.add(payload.target.toString());
      await mine();
      await expect(isRetained(request)).resolves.toBe(false);
    });

    it('does not execute again a request whose transaction landed while it was down', async () => {
      const request = await addRequest();
      await crash('hangs-after-signing');
      await mine(FINALITY_BLOCKS * 3);
      expect(getSends(request)).toEqual([]);
      expectExecutedOnce(request);
      await expect(store.get(request.id)).resolves.toMatchObject({ payload: { reason: 'closed' }, attempted: true });
    });

    it('tries again with the same account if the transaction did not land', async () => {
      const request = await addRequest();
      const { account } = await crash('hangs-after-signing');
      l1.pending = [];
      await worker.sync();
      expect(getSends(request)).toEqual([]);

      await mine(4);
      expect(getSends(request).map(send => send.account.toString())).toEqual([account.toString()]);
      expectExecutedOnce(request);
    });

    it('waits for a call that is being sent when it stops, which cannot be signed after that', async () => {
      const request = await addRequest();
      sender.behavior = 'hangs-before-signing';
      l1.mine();
      dateProvider.advanceTime(SLOT_S);
      void worker.sync().catch(() => {});
      await sender.hanging.promise;

      let isStopped = false;
      const stopping = worker.stop().then(() => (isStopped = true));
      await setImmediate();
      expect(isStopped).toBe(false);
      sender.release();
      await stopping;
      expect(journal.getAttempts()).toEqual([]);
      await expect(isRetained(request)).resolves.toBe(false);

      await start();
      await mine(3);
      expectExecutedOnce(request);
    });
  });

  describe('many requests', () => {
    it('executes good requests among many with higher tips that always fail', async () => {
      const bad = makePayload();
      l1.revertingTargets.add(bad.target.toString());
      await include(times(300, () => makeRequest({ relayTip: 10n ** 6n, deadline: getTimestamp() + 7200n }, bad)));
      const good = times(5, () => makeRequest({ relayTip: 1n }));
      await include(good);
      await include(times(300, () => makeRequest({ relayTip: 10n ** 6n, deadline: getTimestamp() + 7200n }, bad)));
      await start({ maxWorkPerL1Block: 8, monitoringWindowS: 7 * 24 * HOUR_S }, [accountA, accountB]);

      // One turn in four is for the ones that wait the longest, so 300 requests take at most 150 blocks.
      await mine(160);
      good.forEach(expectExecutedOnce);
    });

    it('does not spend the work of an L1 block on requests that wait for their proof', async () => {
      const waiting = makePayload({ flags: RelayFlag.REQUIRE_PROVEN });
      await include(times(20, () => makeRequest({ relayTip: 900n }, waiting)));
      const good = await addRequest();
      await start({ maxWorkPerL1Block: 1 });
      await mine();
      expect(getSends(good)).toHaveLength(1);
    });

    it('does a limited amount of work per L1 block', async () => {
      const bad = makePayload();
      l1.revertingTargets.add(bad.target.toString());
      await include(times(100, () => makeRequest({}, bad)));
      await start({ maxWorkPerL1Block: 8 });
      for (const block of times(10, i => i + 1)) {
        await mine();
        for (let poll = 0; poll < 10; poll++) {
          dateProvider.advanceTime(1);
          await worker.sync();
        }
        expect(getSimulations(bad)).toEqual(8 * block);
      }
    });

    it.each([
      ['with the fee of the protocol', 99n],
      ['only without the fee of the protocol', 150n],
    ])('hardly reads L1 for many requests whose tip is too low %s', async (_, relayTip) => {
      l1.tipFeeBps = 5000;
      const deadline = getTimestamp() + BigInt(HOUR_S);
      await include(times(300, i => makeRequest({ relayTip, deadline: deadline + BigInt(i) })));
      await start({ maxWorkPerL1Block: 8 });
      sender.minTip = 100n;
      l1.mine();
      const { requestCount } = l1;
      for (let poll = 0; poll < 11; poll++) {
        await worker.sync();
        dateProvider.advanceTime(1);
      }
      expect(l1.requestCount - requestCount).toBeLessThan(40);
      expect(l1.simulatedTargets).toEqual([]);

      const good = await addRequest({ relayTip: 200n });
      await mine(2);
      expect(getSends(good)).toHaveLength(1);
    });

    it('tries a request that always fails less and less often', async () => {
      const bad = makePayload();
      l1.revertingTargets.add(bad.target.toString());
      await addRequest({}, bad);
      await mine(210);
      // After 1 + 2 + ... + 20 blocks.
      expect(getSimulations(bad)).toBeLessThanOrEqual(21);
      expect(getSimulations(bad)).toBeGreaterThan(15);
    });
  });

  describe('arguments to look up', () => {
    const makeResolverPayload = () =>
      makePayload({
        payloadType: RelayPayloadType.L1_RESOLVER,
        flags: RelayFlag.RESOLVED_ARGS,
        handlerData: EthAddress.random().toBuffer(),
      });
    const addLookup = (terms?: Partial<RelayTerms>) => addRequest(terms, makeResolverPayload());

    /** Lets the lookups with an answer end, and the worker act on them in the same L1 block. */
    const finishLookups = async () => {
      await setImmediate();
      await worker.sync();
    };

    /** Makes the lookups wait for the answers that this returns, in order. */
    const holdLookups = () => {
      const answers: PromiseWithResolvers<Buffer>[] = [];
      argsHandler.respond = () => {
        answers.push(promiseWithResolvers<Buffer>());
        return answers.at(-1)!.promise;
      };
      return answers;
    };

    const failLookups = (retry: RelayRetry, retryAfterMs?: number) => {
      argsHandler.respond = () =>
        Promise.reject(new RelayRejectedError('lookup-failed', retry, 'No arguments', { retryAfterMs }));
    };

    it('executes a request once it has its arguments, in the same L1 block', async () => {
      const request = await addLookup();
      await mine();
      expect(argsHandler.lookups).toHaveLength(1);
      expect(sender.calls).toEqual([]);
      await finishLookups();
      expect(getSends(request)).toHaveLength(1);
      await mine(FINALITY_BLOCKS * 3);
      expectExecutedOnce(request);
      expect(argsHandler.lookups).toHaveLength(1);
    });

    const proof: ExpectedProof = {
      key: 'proof',
      epoch: EpochNumber(3),
      fromCheckpoint: CheckpointNumber(1),
      toCheckpoint: CheckpointNumber(1),
      endArchiveRoot: Fr.random(),
      status: 'publishing-proof',
    };

    /** Starts the lookup that would have started before the proof, with the inputs that turned out to be right. */
    const lookUpEarly = async ({ id }: CapturedRequest) => {
      const candidate = (await store.getExecutable(id))!;
      const state = await CanonicalL1State.latest(l1.client, l1.contracts, SLOT_S);
      const prepared = await assembler.prepareLookup(candidate, state);
      if (prepared.status === 'rejected') {
        throw new Error(prepared.rejection.message);
      }
      const { inputs } = prepared.value;
      const lookup = { request: candidate.request, inputs, state, signal: new AbortController().signal };
      return { ended: lookups.runEarly(lookup, proof) };
    };

    describe('that wait for a proof', () => {
      let request: CapturedRequest;

      beforeEach(async () => {
        const flags = RelayFlag.RESOLVED_ARGS | RelayFlag.REQUIRE_PROVEN;
        request = await addRequest({}, { ...makeResolverPayload(), flags });
        await mine();
        expect(worker.getWaitingForProof().map(({ id }) => id)).toEqual([request.id]);
        prove();
        l1.mine();
        dateProvider.advanceTime(SLOT_S);
      });

      const getLookupsAtProof = async () => {
        const { 'aztec.relayer.lookup.at_proof_count': points } = await telemetry.collect();
        const counts = points.map(({ value, attributes }) => [attributes['aztec.status'], value]);
        return Object.fromEntries(counts.filter(([, value]) => value !== 0));
      };

      it('executes one at once if its arguments were found before', async () => {
        await (
          await lookUpEarly(request)
        ).ended;
        await worker.sync();
        expect(getSends(request)).toHaveLength(1);
        expect(argsHandler.lookups).toHaveLength(1);
        await mine(3);
        await expect(getLookupsAtProof()).resolves.toEqual({ ready: 1 });
      });

      it('waits for a lookup that started before', async () => {
        const answers = holdLookups();
        const { ended } = await lookUpEarly(request);
        await worker.sync();
        expect(getSends(request)).toEqual([]);
        answers[0].resolve(Buffer.alloc(32));
        await ended;
        await finishLookups();
        expect(getSends(request)).toHaveLength(1);
        expect(argsHandler.lookups).toHaveLength(1);
        await expect(getLookupsAtProof()).resolves.toEqual({ running: 1 });
      });

      it('looks up the arguments then if nobody did before', async () => {
        await worker.sync();
        await finishLookups();
        expect(getSends(request)).toHaveLength(1);
        await expect(getLookupsAtProof()).resolves.toEqual({ missing: 1 });
      });
    });

    describe('from the hosts in a list', () => {
      const makeServerPayload = (host: string, overrides: Partial<ExecutionPayload> = {}) =>
        makePayload({
          payloadType: RelayPayloadType.PLAIN_HTTP,
          flags: RelayFlag.RESOLVED_ARGS,
          handlerData: Buffer.from(`https://${host}/`),
          ...overrides,
        });

      beforeEach(async () => {
        handledTypes = [RelayPayloadType.PLAIN_HTTP, RelayPayloadType.OXIDE_WITHDRAWAL];
        policy = makeExecutionPolicy({
          hosts: AllowedHosts.fromSetting('RELAYER_ALLOWED_HTTP_HOSTS', ['listed.example']),
          timing: 'l1-checkpoint',
        });
        await start();
      });

      it('gives no turn to requests that need others, however many there are', async () => {
        await include(times(100, () => makeRequest({ relayTip: 10n ** 20n }, makeServerPayload('other.example'))));
        const request = await addRequest({ relayTip: 1n, deadline: getTimestamp() + BigInt(13 * HOUR_S) });
        checkpointedBlock = 2;
        await mine();
        expect(sender.calls.map(({ id }) => id)).toEqual([request.id.toString()]);
        expect(argsHandler.lookups).toEqual([]);
      });

      it('does not wait for the proof of requests that need others, until a restart with another list', async () => {
        const addExit = (host: string) =>
          addRequest({}, makeServerPayload(host, { flags: RelayFlag.RESOLVED_ARGS | RelayFlag.REQUIRE_PROVEN }));
        const [other, listed] = [await addExit('other.example'), await addExit('LISTED.example.')];
        checkpointedBlock = 2;
        await mine();
        expect(worker.getWaitingForProof().map(({ id }) => id)).toEqual([listed.id]);

        policy = makeExecutionPolicy();
        await start();
        await mine();
        expect(worker.getWaitingForProof().map(({ id }) => id)).toEqual([other.id, listed.id]);
      });

      it('does not stop an early lookup for a withdrawal that needs others', async () => {
        const answers = holdLookups();
        argsHandler.limits = { timeoutMs: 60_000, maxArgsAgeMs: 60_000, maxRunning: 2 };
        const running = await addRequest({}, makeServerPayload('listed.example'));
        const hash = randomMessage();
        const withdrawal = makeServerPayload('other.example', {
          payloadType: RelayPayloadType.OXIDE_WITHDRAWAL,
          flags: RelayFlag.WITNESSES | RelayFlag.RESOLVED_ARGS,
          messages: [{ hash }],
        });
        await include([makeRequest({}, withdrawal)], [hash]);
        prove();
        const early = await addRequest({}, makeServerPayload('listed.example'));
        l1.mine();
        dateProvider.advanceTime(SLOT_S);
        const { ended } = await lookUpEarly(early);

        // All but the last one, which the worker still leaves alone.
        checkpointedBlock = 2;
        await worker.sync();
        expect(argsHandler.lookups.map(({ request }) => request.id)).toEqual([early.id, running.id]);
        answers[0].resolve(Buffer.alloc(32));
        await expect(ended).resolves.toMatchObject({ status: 'ok' });
      });
    });

    it('does not hold back other requests while one waits for its arguments', async () => {
      const answers = holdLookups();
      const slow = await addLookup({ relayTip: 1000n });
      await mine();
      const healthy = await addRequest();
      await mine();
      expect(argsHandler.lookups).toHaveLength(1);
      expect(getSends(healthy)).toHaveLength(1);
      await mine(3);
      expect(getSends(slow)).toEqual([]);

      answers[0].resolve(Buffer.alloc(32));
      await finishLookups();
      expect(getSends(slow)).toHaveLength(1);
    });

    it('never executes a request without its arguments, nor blames L1 for it', async () => {
      failLookups('never');
      const request = await addLookup();
      await mine();
      await finishLookups();
      await mine(60);
      expect(argsHandler.lookups).toHaveLength(1);
      expect(getSends(request)).toEqual([]);
      expect(l1.simulatedTargets).toEqual([]);
      expect(worker.getHealth()).toEqual({ isWorking: true });
    });

    it('asks again if the arguments get too old while it prepares the call', async () => {
      let isSlow = true;
      argsHandler.isValidOn = () => {
        dateProvider.advanceTime(isSlow ? 60 : 0);
        isSlow = false;
        return Promise.resolve(true);
      };
      const request = await addLookup();
      await mine();
      await finishLookups();
      expect(isSlow).toBe(false);
      expect(getSends(request)).toEqual([]);
      expect(argsHandler.lookups).toHaveLength(2);
      await finishLookups();
      expect(getSends(request)).toHaveLength(1);
    });

    it('waits at least as long as the server asks for', async () => {
      failLookups('after-error', 600_000);
      const request = await addLookup();
      await mine();
      const { requestCount } = l1;
      await finishLookups();
      // It says nothing about L1.
      expect(l1.requestCount).toBe(requestCount);
      argsHandler.respond = () => Promise.resolve(Buffer.alloc(0));
      await mine(600 / SLOT_S - 1);
      expect(argsHandler.lookups).toHaveLength(1);
      await mine();
      await finishLookups();
      expect(getSends(request)).toHaveLength(1);
      expect(worker.getHealth()).toEqual({ isWorking: true });
    });

    it('does not use the arguments that it asked for when the request was in another block', async () => {
      const answers = holdLookups();
      const request = await addLookup();
      await mine();
      const [{ inputs: first }] = argsHandler.lookups;

      await pruneTo(0);
      await include([]);
      await include([{ ...request, txHash: TxHash.random() }]);
      await mine();
      expect(argsHandler.lookups[0].signal.aborted).toBe(true);
      answers[0].resolve(Buffer.alloc(32, 1));
      await finishLookups();
      expect(sender.calls).toEqual([]);

      const { inputs: second } = argsHandler.lookups[1];
      expect(second.context.requestTx.blockNumber).toBe(2);
      expect(second.context.requestTx.blockHash).not.toEqual(first.context.requestTx.blockHash);
      answers[1].resolve(Buffer.alloc(32, 2));
      await finishLookups();
      expect(getSends(request)).toHaveLength(1);
      expect(argsHandler.lookups).toHaveLength(2);
    });

    it('asks again if the request moves to another block after the lookup', async () => {
      const request = await addLookup();
      await mine();
      await setImmediate();
      const [{ inputs: first }] = argsHandler.lookups;
      await pruneTo(0);
      await include([request]);
      await worker.sync();
      expect(sender.calls).toEqual([]);
      expect(argsHandler.lookups).toHaveLength(2);
      const { inputs: second } = argsHandler.lookups[1];
      expect(second.context.requestTx.blockHash).not.toEqual(first.context.requestTx.blockHash);
      await finishLookups();
      expect(getSends(request)).toHaveLength(1);
    });

    it('uses the same arguments again only for a minute', async () => {
      sender.behavior = 'misses';
      const request = await addLookup();
      await mine();
      await finishLookups();
      expect(getSends(request)).toHaveLength(1);
      dateProvider.advanceTime(30 - SLOT_S);
      await mine();
      expect(getSends(request)).toHaveLength(2);
      expect(argsHandler.lookups).toHaveLength(1);
      dateProvider.advanceTime(30);
      await mine(2);
      await finishLookups();
      expect(getSends(request)).toHaveLength(3);
      expect(argsHandler.lookups).toHaveLength(2);
    });

    it('asks again after a restart', async () => {
      const request = await addLookup();
      await mine();
      await setImmediate();
      await start();
      await worker.sync();
      expect(argsHandler.lookups).toHaveLength(2);
      await finishLookups();
      expect(getSends(request)).toHaveLength(1);
    });

    it('runs a limited number of lookups, and still executes other requests', async () => {
      holdLookups();
      for (let i = 0; i < 40; i++) {
        await addLookup({ relayTip: 1000n });
      }
      await mine(5);
      expect(argsHandler.lookups).toHaveLength(32);
      const healthy = await addRequest({ relayTip: 1n });
      await mine();
      expect(getSends(healthy)).toHaveLength(1);
    });

    it('goes on with the requests that waited for others once these end', async () => {
      const answers = holdLookups();
      for (let i = 0; i < 40; i++) {
        await addLookup();
      }
      await mine(3);
      answers.forEach(({ reject }) => reject(new RelayRejectedError('lookup-failed', 'never', 'No arguments')));
      await finishLookups();
      await mine(2);
      expect(argsHandler.lookups).toHaveLength(40);
    });

    it('stops without waiting for a lookup', async () => {
      holdLookups();
      await addLookup();
      await mine();
      await worker.stop();
      expect(argsHandler.lookups[0].signal.aborted).toBe(true);
    });

    it('stops for a while if L1 goes down during a lookup, and then tries again', async () => {
      const answers = holdLookups();
      const request = await addLookup();
      await mine();
      l1.isDown = true;
      answers[0].reject(new Error('L1 is down'));
      await finishLookups();
      expect(worker.getHealth()).toMatchObject({ isWorking: false });

      l1.isDown = false;
      argsHandler.respond = () => Promise.resolve(Buffer.alloc(0));
      await mine(2);
      await finishLookups();
      expect(getSends(request)).toHaveLength(1);
      expect(worker.getHealth()).toMatchObject({ isWorking: true });
    });
  });
});

/** Gives empty arguments to every request, unless a test says something else. */
class FakeArgsHandler implements ArgsHandler {
  public readonly earlyTiming = 'on-l1';
  public limits?: ArgsHandlerLimits;
  public readonly lookups: ArgsLookup[] = [];
  public respond: () => Promise<Buffer> = () => Promise.resolve(Buffer.alloc(0));
  public isValidOn?: FoundArgs['isValidOn'];

  public async lookUp(lookup: ArgsLookup): Promise<FoundArgs> {
    this.lookups.push(lookup);
    return { args: await this.respond(), isValidOn: this.isValidOn };
  }
}

/** Keeps attempts as a disk does. */
class MemoryAttemptStore implements IL1AttemptStore {
  private readonly attempts = new Map<Hex, L1Attempt>();

  public saveAttempts(attempts: L1Attempt[]): Promise<void> {
    attempts.forEach(attempt => this.attempts.set(attempt.hash, attempt));
    return Promise.resolve();
  }

  public loadAttempts(): Promise<L1Attempt[]> {
    return Promise.resolve([...this.attempts.values()]);
  }

  public deleteAttempts(hashes: Hex[]): Promise<void> {
    hashes.forEach(hash => this.attempts.delete(hash));
    return Promise.resolve();
  }

  public close(): Promise<void> {
    return Promise.resolve();
  }
}
