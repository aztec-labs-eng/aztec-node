import type { L1Attempt, L1AttemptState } from '@aztec-labs/ethereum/l1-attempts';
import { BlockNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { createLogger } from '@aztec-labs/foundation/log';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { type RelayDeployment, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, numberToHex, parseEther } from 'viem';

import type { RelayCall } from './call-assembler.js';
import { type ReleaseReason, openInFlightDatabase } from './in-flight-ledger.js';
import { InFlightTracker } from './in-flight-tracker.js';
import type { L1BlockId } from './l1-state.js';
import { InFlightMetrics } from './metrics.js';
import { RelayRejectedError } from './rejection.js';
import { type IncludedRelayRequest, type RelayRequest, getLastInclusionTime } from './request.js';
import { makeIncludedRequest } from './test/requests.js';
import { getExecutedRequestId, getExecutionWorkKey } from './work-keys.js';

describe('InFlightTracker', () => {
  const LIMIT = 100n;
  const RESERVED = 40n;
  /** What the transactions that are mined cost, which is less than what they could. */
  const COST = 12n;
  /** The L2 block of the requests. */
  const L2_BLOCK = 7;
  const deployment: RelayDeployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const sender = EthAddress.fromNumber(0xa1);
  const log = createLogger('relayer:test:in-flight-tracker');

  let dataDirectory: string;
  let tracker: InFlightTracker;
  let limit: bigint | undefined;
  let l1ChainId: number;
  let metrics: InMemoryMetrics;
  /** Why reservations stopped counting, in order, also before restarts. */
  let releases: ReleaseReason[];
  let openDatabase: () => Promise<AztecAsyncKVStore>;
  let dateProvider: ManualDateProvider;

  // What the rest of the relayer and both chains know.
  let attempts: L1Attempt[];
  let nonce: number;
  /** The first nonce that no final L1 block uses. */
  let finalNonce: number;
  let isWinnerUnknown: boolean;
  /** The last L1 block, and the one that the journal is at. */
  let l1Head: L1BlockId;
  let journalHead: L1BlockId | undefined;
  /** The root that each L1 block has for the epoch of the requests, by the hash of the block. */
  let roots: Map<Hex, Fr>;
  let finalRoot: Fr;
  let requests: Map<string, RelayRequest>;
  let finalTimestamp: bigint;
  let provenBlock: number;
  let isL1Down: boolean;
  /** The requests that a part of the relayer works on, and those that a signer does. */
  let reserved: Set<string>;
  let signing: Set<string>;

  let request: IncludedRelayRequest;

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'relay-in-flight-test-'));
    openDatabase = () => openInFlightDatabase({ dataDirectory, dataStoreMapSizeKb: 10_000 });
    limit = LIMIT;
    l1ChainId = deployment.l1ChainId;
    releases = [];
    dateProvider = new ManualDateProvider();
    attempts = [];
    nonce = 0;
    finalNonce = 0;
    isWinnerUnknown = false;
    roots = new Map();
    finalRoot = Fr.ZERO;
    l1Head = { number: 0n, hash: numberToHex(0, { size: 32 }) };
    mineL1();
    requests = new Map();
    finalTimestamp = 1000n;
    provenBlock = 0;
    isL1Down = false;
    reserved = new Set();
    signing = new Set();
    request = makeIncludedRequest(deployment, { blockNumber: L2_BLOCK });
    await start();
  });

  afterEach(async () => {
    await tracker.stop();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  const start = async () => {
    const readL1 = <T>(value: T) => (isL1Down ? Promise.reject(new Error('L1 is down')) : Promise.resolve(value));
    metrics = new InMemoryMetrics();
    const inFlightMetrics: InFlightMetrics = new InFlightMetrics(metrics, () => created.getStatus());
    const created: InFlightTracker = new InFlightTracker({
      openDatabase,
      limit,
      reservations: { isReserved: id => reserved.has(id.toString()), getAttemptsById: () => getExecutions() },
      pool: {
        getHead: () => journalHead,
        syncHead: async () => {
          await readL1(undefined);
          journalHead = l1Head;
        },
        attempts: {
          getSenderStatus: () =>
            isWinnerUnknown
              ? { type: 'fenced', reason: 'unknown-winner' }
              : attempts.some(({ state }) => state.type === 'live')
                ? { type: 'fenced', reason: 'live-attempt' }
                : { type: 'available', nonce },
        },
      },
      tracker: {
        requests: {
          get: id => Promise.resolve(requests.get(id.toString())),
          getFinalTimestamp: () => Promise.resolve(finalTimestamp),
        },
      },
      witnessFinder: {
        findPaymentWitness: async (_, state) => {
          if ((await state.getOutboxRoot(EpochNumber(1), 1)).isZero()) {
            throw new RelayRejectedError('not-proven', 'new-state', 'No root');
          }
          return { epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex: 0n, path: [] };
        },
      },
      blockSource: { getBlockNumber: () => Promise.resolve(BlockNumber(provenBlock)) },
      getL1View: ({ hash }) => ({ getOutboxRoot: () => readL1(roots.get(hash) ?? Fr.ZERO) }),
      getFinalL1View: () =>
        readL1({ getOutboxRoot: () => readL1(finalRoot), getTransactionCount: () => readL1(finalNonce) }),
      isSigning: id => signing.has(id.toString()),
      metrics: {
        recordBlocked: () => inFlightMetrics.recordBlocked(),
        recordReleased: reason => {
          releases.push(reason);
          inFlightMetrics.recordReleased(reason);
        },
      },
      dateProvider,
      log,
      pollIntervalMs: 3_600_000,
    });
    tracker = created;
    await tracker.start({ ...deployment, l1ChainId });
  };

  const restart = async () => {
    await tracker.stop();
    await start();
  };

  /** Mines an L1 block, on top of the last one or instead of the last ones. Has the last root unless it is given. */
  const mineL1 = ({ root, depth = 0 }: { root?: Fr; depth?: number } = {}) => {
    const hash = numberToHex(roots.size + 1, { size: 32 });
    roots.set(hash, root ?? roots.get(l1Head.hash) ?? Fr.ZERO);
    l1Head = { number: l1Head.number + 1n - BigInt(depth), hash };
  };

  const makeCall = (of: RelayRequest = request, isPending = true): RelayCall =>
    ({
      request: { id: of.id, txHash: of.txHash, app: of.core.app, inclusion: isPending ? undefined : of.inclusion },
      terms: unpackRelayTerms(of.core),
      state: { block: l1Head },
    }) as Partial<RelayCall> as RelayCall;

  const reserve = (maxSpend: bigint, { of = request, at = nonce, from = sender, isPending = true } = {}) =>
    tracker.reserve(makeCall(of, isPending), { sender: from, nonce: at, maxSpend });

  const getExecutions = () => Map.groupBy(attempts, ({ work }) => getExecutedRequestId(work[0].key)!);

  /** Records a transaction as the journal does. */
  const sign = ({ of = request as RelayRequest, maxSpend = RESERVED, from = sender, at = nonce } = {}) => {
    const attempt: Partial<L1Attempt> = {
      hash: numberToHex(attempts.length + 1, { size: 32 }),
      sender: from,
      nonce: at,
      maxSpend,
      state: { type: 'live' },
      work: [{ key: getExecutionWorkKey(of.id), retired: false }],
    };
    attempts.push(attempt as L1Attempt);
  };

  /** Sets the states of the transactions in the order in which they were signed, or the same one for all. */
  const setStates = (...states: L1AttemptState[]) =>
    (attempts = attempts.map((attempt, i) => ({ ...attempt, state: states[i] ?? states[0] })));

  const anyHash: Hex = numberToHex(1, { size: 32 });
  const live: L1AttemptState = { type: 'live' };
  const missed: L1AttemptState = { type: 'missed', targetBlockHash: anyHash };
  const displaced = (irreversible = false): L1AttemptState => ({ type: 'displaced', irreversible, winner: anyHash });
  const mined = ({
    status = 'success',
    irreversible = false,
    cost = COST,
  }: { status?: 'success' | 'reverted'; irreversible?: boolean; cost?: bigint } = {}): L1AttemptState => ({
    type: 'mined',
    irreversible,
    status,
    blockNumber: 1n,
    blockHash: anyHash,
    cost,
  });

  /** Forgets the transactions once they are final, as the follower does. */
  const forgetAttempts = async () => {
    for (const [id, final] of getExecutions()) {
      await tracker.recordOutcomes(Fr.fromHexString(id), final);
    }
    attempts = [];
  };

  const include = () => requests.set(request.id.toString(), request);
  const prune = () => requests.set(request.id.toString(), { ...request, inclusion: undefined });
  /** Mines the proof of the L2 block with the request in the next L1 block. */
  const prove = () => {
    include();
    provenBlock = L2_BLOCK;
    mineL1({ root: Fr.random() });
  };
  /** Replaces the L1 block that has the proof. */
  const orphanProof = () => mineL1({ root: Fr.ZERO, depth: 1 });
  const finalizeProof = () => (finalRoot = roots.get(l1Head.hash)!);
  const passLastInclusion = () => (finalTimestamp = getLastInclusionTime(unpackRelayTerms(request.core)) + 1n);

  const getCommitted = () => tracker.getStatus().committed;

  /** Returns the values of a metric, by the value of an attribute if it has one. */
  const getMetric = async (name: string, attribute?: string) => {
    const { [`aztec.relayer.${name}`]: points = [] } = await metrics.collect();
    return Object.fromEntries(
      points.map(({ attributes, value }) => [attribute ? attributes[attribute] : 'value', value]),
    );
  };

  it('allows 0.8 of 1 ETH after a revert that cost 0.2, and all of it once its request is proven', async () => {
    limit = parseEther('1');
    await restart();
    const cost = parseEther('0.2');
    await reserve(parseEther('0.5'));
    sign({ maxSpend: parseEther('0.5') });
    await tracker.sync();
    expect(tracker.getStatus().available).toEqual(parseEther('0.5'));

    setStates(mined({ status: 'reverted', cost }));
    mineL1();
    nonce++;
    await tracker.sync();
    expect(tracker.getStatus().available).toEqual(parseEther('0.8'));
    const other = makeIncludedRequest(deployment);
    await expect(reserve(parseEther('0.9'), { of: other })).rejects.toMatchObject({ code: 'spend-limit' });

    prove();
    await tracker.sync();
    expect(tracker.getStatus()).toMatchObject({ committed: 0n, available: limit });

    orphanProof();
    await tracker.sync();
    expect(tracker.getStatus()).toMatchObject({ committed: cost, available: parseEther('0.8') });
  });

  describe.each([
    ['without restarts', () => Promise.resolve()],
    ['with a restart after each step', () => restart()],
  ])('what becomes of a reservation %s', (_, afterStep) => {
    /** Changes something, and returns what counts after an L1 block. */
    const step = async (change?: () => unknown) => {
      await change?.();
      await afterStep();
      await tracker.sync();
      return getCommitted();
    };

    beforeEach(() => reserve(RESERVED));

    it.each(['success', 'reverted'] as const)(
      'counts the cost of one that is mined as %s, until its request is proven',
      async status => {
        expect(await step(() => sign())).toEqual(RESERVED);
        expect(await step(() => setStates(mined({ status })))).toEqual(COST);
        expect(await step(include)).toEqual(COST);
        expect(await step(prove)).toEqual(0n);
        expect(releases).toEqual(['proven']);
      },
    );

    it.each(['success', 'reverted'] as const)('is over if one is mined as %s after the proof', async status => {
      sign();
      expect(await step(prove)).toEqual(RESERVED);
      expect(await step(() => setStates(mined({ status })))).toEqual(0n);
    });

    it('is over at once if the execution and the proof are in the same block', async () => {
      expect(await step(() => sign())).toEqual(RESERVED);
      setStates(mined());
      expect(await step(prove)).toEqual(0n);
    });

    it('needs the proof of its request on L1, not only that the node says that its block is proven', async () => {
      sign();
      setStates(mined());
      include();
      expect(await step(() => (provenBlock = L2_BLOCK))).toEqual(COST);
      expect(await step(prove)).toEqual(0n);
    });

    it('counts in full while a transaction can be mined, even if its request is proven or cannot be included', async () => {
      sign();
      expect(await step(prove)).toEqual(RESERVED);
      expect(await step(() => setStates(missed))).toEqual(RESERVED);
      expect(await step(prune)).toEqual(RESERVED);
      expect(await step(passLastInclusion)).toEqual(RESERVED);
      expect(await step(() => dateProvider.advanceTime(30 * 24 * 3600))).toEqual(RESERVED);
      expect(releases).toEqual([]);
    });

    it('counts again if an L1 reorg removes only the proof', async () => {
      sign();
      setStates(mined());
      expect(await step(prove)).toEqual(0n);
      expect(await step(orphanProof)).toEqual(COST);
      // The proof that is mined instead covers other blocks, so it has another root.
      expect(await step(prove)).toEqual(0n);
      expect(await step(mineL1)).toEqual(0n);
    });

    it('counts in full again if an L1 reorg removes only the execution', async () => {
      sign();
      setStates(mined());
      expect(await step(prove)).toEqual(0n);
      expect(await step(() => setStates(missed))).toEqual(RESERVED);
      expect(await step(() => setStates(mined({ cost: COST + 1n })))).toEqual(0n);
    });

    it('counts in full again if an L1 reorg removes both, which can come back in the other order', async () => {
      sign();
      setStates(mined());
      expect(await step(prove)).toEqual(0n);
      setStates(live);
      expect(await step(orphanProof)).toEqual(RESERVED);
      expect(await step(prove)).toEqual(RESERVED);
      expect(await step(() => setStates(mined()))).toEqual(0n);
    });

    it('can be brought back by a reorg until the proof is final too, and is remembered until then', async () => {
      const isKnown = () => [tracker.has(request.id), tracker.wasFromMempool(request.id)];
      sign();
      setStates(mined());
      expect(await step(prove)).toEqual(0n);
      setStates(mined({ irreversible: true }));
      expect(await step(forgetAttempts)).toEqual(0n);
      expect(isKnown()).toEqual([true, true]);
      expect(await step(orphanProof)).toEqual(COST);
      expect(await step(prove)).toEqual(0n);
      expect(isKnown()).toEqual([true, true]);
      expect(await step(finalizeProof)).toEqual(0n);
      expect(isKnown()).toEqual([false, false]);
    });

    it('is over if no L2 block can have the request any more, once its transaction is mined', async () => {
      sign();
      setStates(mined({ status: 'reverted' }));
      expect(await step(prune)).toEqual(COST);
      finalTimestamp = getLastInclusionTime(unpackRelayTerms(request.core));
      expect(await step()).toEqual(COST);
      expect(await step(passLastInclusion)).toEqual(0n);
      expect(releases).toEqual(['impossible']);
    });

    it('goes on if an L2 reorg removes the request', async () => {
      sign();
      setStates(mined());
      expect(await step(include)).toEqual(COST);
      expect(await step(prune)).toEqual(COST);
      expect(await step(prove)).toEqual(0n);
    });

    it('is over while another transaction has the nonce', async () => {
      sign();
      expect(await step(() => setStates(displaced()))).toEqual(0n);
      expect(tracker.wasFromMempool(request.id)).toBe(true);
      expect(await step(() => setStates(missed))).toEqual(RESERVED);
      expect(await step(() => setStates(displaced(true)))).toEqual(0n);
      await forgetAttempts();
      expect(await step()).toEqual(0n);
      expect(tracker.has(request.id)).toBe(false);
    });

    it('waits for a final block if a transaction that nobody knows used the nonce', async () => {
      sign();
      isWinnerUnknown = true;
      expect(await step()).toEqual(RESERVED);
      expect(await step(() => finalNonce++)).toEqual(0n);
      // It was its own after all.
      isWinnerUnknown = false;
      expect(await step(() => setStates(mined()))).toEqual(COST);
    });

    it('is over once nothing can be signed for it', async () => {
      reserved.add(request.id.toString());
      expect(await step()).toEqual(RESERVED);
      signing.add(request.id.toString());
      reserved.clear();
      expect(await step()).toEqual(RESERVED);
      signing.clear();
      expect(await step()).toEqual(0n);
      expect(tracker.has(request.id)).toBe(false);
      expect(releases).toEqual(['unsigned']);
    });

    it('counts what was signed, if something more expensive was not in the end', async () => {
      sign();
      setStates(missed);
      await reserve(60n);
      reserved.add(request.id.toString());
      expect(await step()).toEqual(60n);
      expect(await step(() => reserved.clear())).toEqual(RESERVED);
    });

    it('counts several transactions with a nonce once, at the highest, and then what the mined one cost', async () => {
      const other = makeIncludedRequest(deployment);
      sign();
      await step(() => setStates(missed));
      await reserve(60n);
      sign({ maxSpend: 60n });
      await step(() => setStates(missed));
      await reserve(80n, { of: other });
      sign({ of: other, maxSpend: 80n });
      expect(await step(() => setStates(missed))).toEqual(80n);
      expect(await step(() => setStates(mined(), displaced(), displaced()))).toEqual(COST);
      expect(await step(prove)).toEqual(0n);
      expect(releases.toSorted()).toEqual(['displaced', 'proven']);
    });

    it('counts each time that it is over in the metrics, but not again after a restart', async () => {
      sign();
      setStates(mined());
      await step(prove);
      await step(orphanProof);
      await step(prove);
      await step();
      expect(releases).toEqual(['proven', 'proven']);
    });
  });

  describe('before anything is reserved', () => {
    it('compares what it has with the last L1 block, which can bring something back', async () => {
      await reserve(RESERVED);
      sign();
      setStates(mined());
      prove();
      await tracker.sync();
      nonce++;
      expect(getCommitted()).toEqual(0n);

      orphanProof();
      const other = makeIncludedRequest(deployment);
      const tooMuch = LIMIT - COST + 1n;
      await expect(reserve(tooMuch, { of: other })).rejects.toMatchObject({ code: 'spend-limit' });
      expect(getCommitted()).toEqual(COST);
      await reserve(tooMuch - 1n, { of: other });
    });

    it('compares it after a restart', async () => {
      await reserve(RESERVED);
      sign();
      setStates(mined());
      prove();
      await tracker.sync();
      await tracker.stop();
      nonce++;
      setStates(live);
      isL1Down = true;
      orphanProof();
      await start();
      const other = makeIncludedRequest(deployment);
      await expect(reserve(1n, { of: other })).rejects.toThrow('L1 is down');
      isL1Down = false;
      await expect(reserve(LIMIT, { of: other })).rejects.toMatchObject({ code: 'spend-limit' });
      expect(getCommitted()).toEqual(RESERVED);
    });

    it('waits while the journal cannot follow L1', async () => {
      const newer = { ...l1Head, number: l1Head.number + 5n, hash: numberToHex(99, { size: 32 }) };
      const call = { ...makeCall(), state: { block: newer } } as RelayCall;
      await expect(tracker.reserve(call, { sender, nonce, maxSpend: 1n })).rejects.toMatchObject({ code: 'stale' });
      expect(getCommitted()).toEqual(0n);
    });
  });

  it('never goes over the limit, however many ask at once', async () => {
    const others = times(10, i => ({ of: makeIncludedRequest(deployment), from: EthAddress.fromNumber(i + 1) }));
    others.forEach(({ of }) => reserved.add(of.id.toString()));
    const results = await Promise.allSettled(others.map(other => reserve(30n, other)));
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(3);
    expect(tracker.getStatus()).toMatchObject({ committed: 90n, available: 10n });
    await expect(reserve(11n)).rejects.toMatchObject({ code: 'spend-limit', retry: 'new-state' });
    await reserve(10n);
    expect(tracker.getStatus().available).toEqual(0n);
    await expect(getMetric('in_flight.blocked_count')).resolves.toEqual({ value: 8 });
  });

  it('counts the transactions with the same nonce once, at the highest, and adds up the others', async () => {
    await reserve(40n);
    await reserve(30n);
    expect(getCommitted()).toEqual(40n);
    await reserve(50n);
    expect(getCommitted()).toEqual(50n);
    await reserve(45n, { of: makeIncludedRequest(deployment) });
    expect(getCommitted()).toEqual(50n);
    await reserve(20n, { from: EthAddress.fromNumber(0xa2) });
    await reserve(20n, { at: nonce + 1 });
    expect(getCommitted()).toEqual(90n);
  });

  it('does not reserve again with a nonce that was used for good', async () => {
    await reserve(RESERVED);
    sign();
    setStates(mined({ irreversible: true }));
    await forgetAttempts();
    await expect(reserve(1n)).rejects.toMatchObject({ code: 'stale' });
    expect(getCommitted()).toEqual(COST);
  });

  describe('if the operator lowers the limit under what is committed', () => {
    beforeEach(async () => {
      await reserve(RESERVED);
      sign();
      setStates(missed);
      limit = 30n;
      await restart();
      await tracker.sync();
    });

    it('allows a replacement that does not cost more, and nothing else', async () => {
      expect(tracker.getStatus()).toMatchObject({ committed: RESERVED, available: 0n });
      await reserve(RESERVED);
      await reserve(RESERVED, { of: makeIncludedRequest(deployment) });
      await expect(reserve(RESERVED + 1n)).rejects.toMatchObject({ code: 'spend-limit' });
      await expect(reserve(1n, { at: nonce + 1 })).rejects.toMatchObject({ code: 'spend-limit' });
      await expect(getMetric('in_flight.committed')).resolves.toEqual({ value: Number(RESERVED) / 1e18 });
    });

    it('goes on by itself once that is over', async () => {
      setStates(mined());
      prove();
      await reserve(30n, { of: makeIncludedRequest(deployment), at: nonce + 1 });
      expect(getCommitted()).toEqual(30n);
    });
  });

  it('records everything without a limit, so that one that the operator adds later counts it', async () => {
    limit = undefined;
    await restart();
    await reserve(LIMIT * 5n);
    sign({ maxSpend: LIMIT * 5n });
    await tracker.sync();
    expect(tracker.getStatus()).toMatchObject({ isValid: true, committed: LIMIT * 5n });
    expect(tracker.getStatus().available).toBeUndefined();
    await expect(getMetric('in_flight.enabled')).resolves.toEqual({ value: 0 });
    await expect(getMetric('in_flight.limit')).resolves.toEqual({});

    limit = LIMIT;
    await restart();
    await expect(reserve(1n, { at: nonce + 1 })).rejects.toMatchObject({ code: 'spend-limit' });
    await tracker.sync();
    await expect(getMetric('in_flight.enabled')).resolves.toEqual({ value: 1 });
  });

  it('has room if some of the limit is left, or if an account can replace what takes it', async () => {
    expect(tracker.hasRoom()).toBe(true);
    await reserve(LIMIT);
    sign({ maxSpend: LIMIT });
    await tracker.sync();
    expect(tracker.hasRoom()).toBe(false);
    setStates(missed);
    await tracker.sync();
    expect(tracker.hasRoom()).toBe(true);
    setStates(mined({ cost: LIMIT }));
    nonce++;
    await tracker.sync();
    expect(tracker.hasRoom()).toBe(false);
  });

  it('knows which requests were executed from the mempool', async () => {
    await reserve(40n);
    const included = makeIncludedRequest(deployment);
    await reserve(40n, { of: included, isPending: false, at: nonce + 1 });
    expect([request.id, included.id, Fr.random()].map(id => [tracker.has(id), tracker.wasFromMempool(id)])).toEqual([
      [true, true],
      [true, false],
      [false, false],
    ]);
  });

  describe('with the record of an earlier version', () => {
    /** Writes a reservation as that version did. */
    const writeOld = async (
      of: RelayRequest,
      { at, amount, outcome, isLost = false }: { at: number; amount: bigint; outcome: string; isLost?: boolean },
    ) => {
      const database = await openDatabase();
      const lastInclusion = getLastInclusionTime(unpackRelayTerms(of.core));
      const old = { id: of.id, sender, nonce: at, amount, fromMempool: true, lastInclusion, outcome, isLost };
      await database.openMap<string, string>('reservations').set(`${sender}:${at}:${of.id}`, jsonStringify(old));
      await database.close();
    };

    beforeEach(() => tracker.stop());

    it('counts a reservation with a transaction that can be mined', async () => {
      await writeOld(request, { at: 0, amount: RESERVED, outcome: 'unknown' });
      sign();
      await start();
      await tracker.sync();
      expect(getCommitted()).toEqual(RESERVED);
      expect(tracker.wasFromMempool(request.id)).toBe(true);
      setStates(mined());
      await tracker.sync();
      expect(getCommitted()).toEqual(COST);
      prove();
      await tracker.sync();
      expect(getCommitted()).toEqual(0n);
    });

    it('does not count what was lost with a request that is proven, nor what was never signed', async () => {
      const [other, unsigned] = times(2, () => makeIncludedRequest(deployment));
      await writeOld(request, { at: 0, amount: COST, outcome: 'reverted', isLost: true });
      await writeOld(other, { at: 1, amount: 20n, outcome: 'included' });
      await writeOld(unsigned, { at: 2, amount: 30n, outcome: 'unsigned' });
      await start();
      expect(getCommitted()).toEqual(COST + 20n + 30n);
      await tracker.sync();
      expect(getCommitted()).toEqual(COST + 20n);
      prove();
      await restart();
      await tracker.sync();
      expect(getCommitted()).toEqual(20n);
    });

    it('counts what nobody remembers until its request is proven', async () => {
      await writeOld(request, { at: 0, amount: RESERVED, outcome: 'unknown' });
      await start();
      await tracker.sync();
      expect(getCommitted()).toEqual(RESERVED);
      prove();
      await tracker.sync();
      expect(getCommitted()).toEqual(0n);
    });
  });

  it('reserves what the journal has signed if there is no record of it', async () => {
    await tracker.stop();
    const other = makeIncludedRequest(deployment);
    sign({ maxSpend: 70n });
    sign({ of: other, from: EthAddress.fromNumber(0xa2), maxSpend: 50n });
    setStates(missed, mined());
    await start();
    expect(getCommitted()).toEqual(120n);
    await tracker.sync();
    expect(getCommitted()).toEqual(70n + COST);
  });

  it('does not start with the record of another L1 chain, and does not change it', async () => {
    await reserve(RESERVED);
    sign();
    await tracker.stop();
    l1ChainId = 5;
    await expect(start()).rejects.toThrow(/L1 chain 1\b.*L1 chain 5\b.*DATA_DIRECTORY/s);
    l1ChainId = 1;
    await start();
    expect(getCommitted()).toEqual(RESERVED);
  });

  it('does not reserve what it could not save, and does not forget what it could not record', async () => {
    let isFull = false;
    openDatabase = failWhen(openDatabase, () => isFull);
    await restart();
    isFull = true;
    await expect(reserve(RESERVED)).rejects.toThrow('disk full');
    expect(getCommitted()).toEqual(0n);
    isFull = false;
    await reserve(RESERVED);
    sign();
    setStates(mined({ irreversible: true }));
    isFull = true;
    await expect(tracker.recordOutcomes(request.id, attempts)).rejects.toThrow('disk full');
    expect(getCommitted()).toEqual(RESERVED);
    isFull = false;
    await restart();
    await tracker.sync();
    expect(getCommitted()).toEqual(COST);
  });

  it('reports that it cannot read L1, and counts everything until it can', async () => {
    await reserve(RESERVED);
    sign();
    await tracker.sync();
    expect(tracker.getStatus().isValid).toBe(true);
    setStates(mined());
    prove();
    isL1Down = true;
    await tracker.sync();
    expect(tracker.getHealth()).toMatchObject({ isWorking: false });
    expect(tracker.getStatus()).toMatchObject({ isValid: false, committed: RESERVED });
    await expect(getMetric('snapshot_valid', 'aztec.source')).resolves.toEqual({ ['in_flight']: 0 });
    isL1Down = false;
    await tracker.sync();
    expect(tracker.getHealth()).toMatchObject({ isWorking: true });
    expect(tracker.getStatus()).toMatchObject({ isValid: true, committed: 0n });
    await expect(getMetric('snapshot_valid', 'aztec.source')).resolves.toEqual({ ['in_flight']: 1 });
  });

  it('counts what is over in the metrics, by its reason', async () => {
    const none = { proven: 0, unsigned: 0, displaced: 0, impossible: 0 };
    await expect(getMetric('in_flight.released_count', 'aztec.reason')).resolves.toEqual(none);
    await reserve(RESERVED);
    sign();
    setStates(mined());
    prove();
    await tracker.sync();
    await expect(getMetric('in_flight.released_count', 'aztec.reason')).resolves.toEqual({ ...none, proven: 1 });
  });

  it('says for how long the oldest reservation has counted, also after a reorg brings it back', async () => {
    expect(tracker.getStatus().oldestAge).toEqual(0);
    await reserve(RESERVED);
    sign();
    dateProvider.advanceTime(10);
    expect(tracker.getStatus().oldestAge).toEqual(10);
    setStates(mined());
    prove();
    await tracker.sync();
    expect(tracker.getStatus().oldestAge).toEqual(0);
    dateProvider.advanceTime(10);
    orphanProof();
    await tracker.sync();
    expect(tracker.getStatus().oldestAge).toEqual(20);
  });
});

/** Makes the transactions of a database fail right before they end. */
function failWhen(open: () => Promise<AztecAsyncKVStore>, isFull: () => boolean): () => Promise<AztecAsyncKVStore> {
  return async () => {
    const database = await open();
    const run = database.transactionAsync.bind(database);
    database.transactionAsync = callback =>
      run(async () => {
        const result = await callback();
        if (isFull()) {
          throw new Error('disk full');
        }
        return result;
      });
    return database;
  };
}
