import type { L1Attempt, L1AttemptState } from '@aztec-labs/ethereum/l1-attempts';
import { BlockNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { createLogger } from '@aztec-labs/foundation/log';
import { sleep } from '@aztec-labs/foundation/sleep';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { createStore } from '@aztec-labs/kv-store/lmdb-v2';
import { type RelayDeployment, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { NonceSpend } from '@aztec-labs/stdlib/interfaces/server';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, numberToHex, parseEther } from 'viem';

import type { RelayCall } from './call-assembler.js';
import { InFlightLedger, type ReleaseReason, openInFlightLedger } from './in-flight-ledger.js';
import { InFlightTracker } from './in-flight-tracker.js';
import type { L1BlockId } from './l1-state.js';
import { InFlightMetrics } from './metrics.js';
import { RelayRejectedError, toRelayResult } from './rejection.js';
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
  let metrics: InMemoryMetrics;
  /** Why reservations stopped counting, in order, also before restarts. */
  let releases: ReleaseReason[];
  let ledger: InFlightLedger;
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
  /** The nonces of the executions that it said that nothing can pay for. */
  let unpayable: Set<number>;
  let requests: Map<string, RelayRequest>;
  let finalTimestamp: bigint;
  let provenBlock: number;
  let isL1Down: boolean;
  /** Whether L1 gives the last block, but not what a contract has. */
  let areRootsDown: boolean;
  let isNodeDown: boolean;
  /** Requests that the node cannot prove, by the error of each. */
  let unprovable: Map<string, Error>;
  /** The requests that a part of the relayer works on, and those that a signer does. */
  let reserved: Set<string>;
  let signing: Set<string>;
  /** The first nonce of each account of the prover that no L1 block uses, and that no final one does. */
  let proverNonces: Map<string, number>;
  let finalProverNonces: Map<string, number>;

  let request: IncludedRelayRequest;

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'relay-in-flight-test-'));
    openDatabase = () => createStore('relayer-exposure', 1, { dataDirectory, dataStoreMapSizeKb: 10_000 });
    limit = LIMIT;
    releases = [];
    unpayable = new Set();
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
    areRootsDown = false;
    isNodeDown = false;
    unprovable = new Map();
    reserved = new Set();
    signing = new Set();
    proverNonces = new Map();
    finalProverNonces = new Map();
    request = makeIncludedRequest(deployment, { blockNumber: L2_BLOCK });
    await start();
  });

  afterEach(async () => {
    await stop();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  const start = async () => {
    const readL1 = <T>(value: T) => (isL1Down ? Promise.reject(new Error('L1 is down')) : Promise.resolve(value));
    const readRoot = <T>(value: T) => (areRootsDown ? Promise.reject(new Error('No roots')) : readL1(value));
    metrics = new InMemoryMetrics();
    const inFlightMetrics: InFlightMetrics = new InFlightMetrics(metrics, () => created.getStatus());
    const { l1ChainId } = deployment;
    ledger = await InFlightLedger.open(await openDatabase(), {
      limit,
      l1ChainId,
      now: dateProvider.now(),
    });
    const created: InFlightTracker = new InFlightTracker({
      ledger,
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
        findPaymentWitness: async ({ id }, state) => {
          const err = unprovable.get(id.toString());
          if (err) {
            throw err;
          }
          if ((await state.getOutboxRoot(EpochNumber(1), 1)).isZero()) {
            throw new RelayRejectedError('not-proven', 'new-state', 'No root');
          }
          return { epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex: 0n, path: [] };
        },
      },
      blockSource: {
        getBlockNumber: () =>
          isNodeDown
            ? Promise.reject<BlockNumber>(new Error('The node is down'))
            : Promise.resolve(BlockNumber(provenBlock)),
      },
      getL1View: ({ hash }) => ({
        getOutboxRoot: () => readRoot(roots.get(hash) ?? Fr.ZERO),
        getTransactionCount: account => readL1(proverNonces.get(account.toString()) ?? 0),
      }),
      getLatestL1View: () =>
        readL1({
          block: l1Head,
          getTransactionCount: account => readL1(proverNonces.get(account.toString()) ?? 0),
        }),
      getFinalL1View: () =>
        readRoot({
          getOutboxRoot: () => readRoot(finalRoot),
          getTransactionCount: account => readL1(finalProverNonces.get(account.toString()) ?? finalNonce),
        }),
      isSigning: id => signing.has(id.toString()),
      onUnpayable: executions => {
        executions.forEach(({ nonce }) => unpayable.add(nonce));
      },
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
    await tracker.start();
  };

  const stop = async () => {
    await tracker.stop();
    await ledger.close();
  };

  const restart = async () => {
    await stop();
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
      // An L1 reorg can still undo the transaction.
      expect([...unpayable]).toEqual([]);

      setStates(mined({ status: 'reverted', irreversible: true }));
      await forgetAttempts();
      expect(await step()).toEqual(0n);
      expect([...unpayable]).toEqual([nonce]);
      expect(tracker.has(request.id)).toBe(false);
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

    describe('if nobody knows which transaction used the nonce, even in a final block', () => {
      beforeEach(async () => {
        sign();
        isWinnerUnknown = true;
        expect(await step(include)).toEqual(RESERVED);
        expect(await step(() => finalNonce++)).toEqual(RESERVED);
        expect(releases).toEqual([]);
      });

      it('counts in full until the journal finds out that it was its own', async () => {
        isWinnerUnknown = false;
        expect(await step(() => setStates(mined()))).toEqual(COST);
        expect(await step(prove)).toEqual(0n);
      });

      it('counts in full until the journal finds out that it was another one', async () => {
        isWinnerUnknown = false;
        expect(await step(() => setStates(displaced()))).toEqual(0n);
      });

      it('is over once the request is proven, and counts in full again if a reorg removes the proof', async () => {
        expect(await step(prove)).toEqual(0n);
        expect(await step(orphanProof)).toEqual(RESERVED);
      });

      it('is over once no L2 block can have the request', async () => {
        await step(prune);
        expect(await step(passLastInclusion)).toEqual(0n);
      });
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

    it('compares it again if the journal is at a higher block that an L1 reorg removed', async () => {
      await reserve(RESERVED);
      sign();
      setStates(mined());
      prove();
      mineL1();
      await tracker.sync();
      nonce++;
      expect(getCommitted()).toEqual(0n);

      // L1 is one block below the journal now.
      mineL1({ root: Fr.ZERO, depth: 2 });
      expect(l1Head.number).toBeLessThan(journalHead!.number);
      const other = makeIncludedRequest(deployment);
      await expect(reserve(LIMIT, { of: other })).rejects.toMatchObject({ code: 'spend-limit' });
      expect(getCommitted()).toEqual(COST);
    });

    it('accepts an execution that was prepared some blocks before the last one', async () => {
      const call = makeCall();
      mineL1();
      mineL1();
      await tracker.reserve(call, { sender, nonce, maxSpend: RESERVED });
      expect(getCommitted()).toEqual(RESERVED);
    });

    it('compares it after a restart', async () => {
      await reserve(RESERVED);
      sign();
      setStates(mined());
      prove();
      await tracker.sync();
      await stop();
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

  describe('with the proofs of part of an epoch', () => {
    const prover = EthAddress.random();
    const spend = (maxSpend: bigint, at = 0, from = prover): NonceSpend => ({ sender: from, nonce: at, maxSpend });
    const LEFT = LIMIT - RESERVED;

    /** Holds what some transactions can cost, or returns why it cannot. */
    const hold = async (...spends: NonceSpend[]) => {
      const held = await tracker.holdProofs(spends);
      return 'problem' in held ? held.problem : held;
    };

    /** Does what the prover does for each proof that it sends. Returns whether it fit. */
    const send = async (...spends: NonceSpend[]) => {
      const held = await tracker.holdProofs(spends);
      if ('problem' in held) {
        return false;
      }
      using _ = held;
      await held.commit();
      return true;
    };

    /** Mines a block after which the first nonce of an account that is not used is another one. */
    const useNonces = (count: number, { depth, from = prover }: { depth?: number; from?: EthAddress } = {}) => {
      proverNonces.set(from.toString(), count);
      mineL1({ depth });
    };

    it('counts what they can cost next to the executions, those with the same nonce once', async () => {
      await expect(send(spend(LEFT), spend(1n))).resolves.toBe(true);
      await expect(send(spend(1n, 1))).resolves.toBe(true);
      expect(getCommitted()).toEqual(LEFT + 1n);
      await expect(reserve(RESERVED)).rejects.toMatchObject({ code: 'spend-limit' });
      await reserve(RESERVED - 1n);
      expect(getCommitted()).toEqual(LIMIT);
      await expect(send(spend(1n, 2))).resolves.toBe(false);
    });

    it('stops counting one while it is signed if it does not go out', async () => {
      const held = await tracker.holdProofs([spend(LIMIT)]);
      expect(getCommitted()).toEqual(LIMIT);
      (held as Disposable)[Symbol.dispose]();
      expect(getCommitted()).toEqual(0n);
    });

    it('does not count one twice while another transaction with its nonce is signed', async () => {
      await send(spend(LEFT));
      const held = await tracker.holdProofs([spend(LEFT + 1n), spend(1n, 1)]);
      expect(getCommitted()).toEqual(LEFT + 2n);
      (held as Disposable)[Symbol.dispose]();
      expect(getCommitted()).toEqual(LEFT);
    });

    it('takes a replacement that adds nothing, even over the limit, and one that adds what is left', async () => {
      await send(spend(LEFT, 0), spend(RESERVED, 1));
      await expect(send(spend(LEFT, 0))).resolves.toBe(true);
      await expect(send(spend(LEFT + 1n, 0))).resolves.toBe(false);
      limit = LIMIT - 1n;
      await restart();
      await expect(send(spend(LEFT, 0), spend(RESERVED, 1))).resolves.toBe(true);
      await expect(send(spend(RESERVED + 1n, 1))).resolves.toBe(false);
      useNonces(1);
      await expect(send(spend(LEFT - 1n, 1))).resolves.toBe(true);
    });

    it('says how much is left, or that one does not fit even alone', async () => {
      limit = parseEther('0.2');
      await restart();
      await send(spend(parseEther('0.15')));
      await expect(hold(spend(parseEther('0.1'), 1))).resolves.toMatch(/0\.1 ETH.* 0\.05 ETH left of 0\.2 ETH/);
      await expect(hold(spend(parseEther('0.3'), 1))).resolves.toMatch(/0\.3 ETH.* 0\.2 ETH.* nothing else in flight/);
    });

    describe.each([
      ['without restarts', () => Promise.resolve()],
      ['with a restart after each step', () => restart()],
    ])('%s', (_, afterStep) => {
      const step = async (change: () => unknown) => {
        await change();
        await afterStep();
        await tracker.sync();
        return getCommitted();
      };

      it('frees each nonce of a proof and its check as soon as a block uses it', async () => {
        expect(await step(() => send(spend(50n, 0), spend(7n, 1)))).toEqual(57n);
        expect(await step(() => useNonces(1))).toEqual(7n);
        expect(await step(() => useNonces(2))).toEqual(0n);
      });

      it('counts one again if a reorg takes its nonce back, until a final block uses it', async () => {
        await step(() => send(spend(50n, 0), spend(7n, 1)));
        expect(await step(() => useNonces(2))).toEqual(0n);
        expect(await step(() => useNonces(1, { depth: 1 }))).toEqual(7n);
        expect(await step(() => useNonces(0, { depth: 1 }))).toEqual(57n);
        expect(await step(() => useNonces(2))).toEqual(0n);
        finalProverNonces.set(prover.toString(), 1);
        expect(await step(mineL1)).toEqual(0n);
        expect(await step(() => useNonces(1, { depth: 1 }))).toEqual(7n);
        // No reorg can do this. It shows what is still in the record.
        expect(await step(() => useNonces(0, { depth: 1 }))).toEqual(7n);
      });

      it('counts one for as long as nothing uses its nonce', async () => {
        await step(() => send(spend(50n)));
        dateProvider.advanceTime(30 * 24 * 3600);
        expect(await step(mineL1)).toEqual(50n);
        expect(await step(() => useNonces(5, { from: EthAddress.random() }))).toEqual(50n);
      });

      it('accepts nothing new while a reorg has it over the limit', async () => {
        await step(() => send(spend(LIMIT)));
        await step(() => useNonces(1));
        await step(() => send(spend(LIMIT, 1)));
        expect(await step(() => useNonces(0, { depth: 1 }))).toEqual(2n * LIMIT);
        await expect(send(spend(1n, 2))).resolves.toBe(false);
        await expect(reserve(1n)).rejects.toMatchObject({ code: 'spend-limit' });
        await expect(send(spend(LIMIT, 1))).resolves.toBe(true);
      });
    });

    it('looks for a reorg before it accepts anything', async () => {
      await send(spend(LIMIT));
      useNonces(1);
      await expect(send(spend(LEFT, 1))).resolves.toBe(true);
      useNonces(0, { depth: 1 });
      await expect(send(spend(1n, 2))).resolves.toBe(false);
      useNonces(1);
      await expect(send(spend(1n, 2))).resolves.toBe(true);
      useNonces(0, { depth: 1 });
      await expect(reserve(1n)).rejects.toMatchObject({ code: 'spend-limit' });
    });

    it('does not give the last room to a proof and to an execution at once', async () => {
      const [reservation, sent] = await Promise.allSettled([reserve(RESERVED), send(spend(LIMIT))]);
      const isSent = sent.status === 'fulfilled' && sent.value;
      expect(isSent).toBe(reservation.status === 'rejected');
      expect(getCommitted()).toEqual(isSent ? LIMIT : RESERVED);
    });

    it('accepts none while L1 cannot be read', async () => {
      isL1Down = true;
      await expect(tracker.holdProofs([spend(1n)])).rejects.toThrow('L1 is down');
      isL1Down = false;
      await expect(send(spend(1n))).resolves.toBe(true);
    });

    it('does not go out if it could not be recorded, and then counts for nothing', async () => {
      let isFull = false;
      openDatabase = failWhen(openDatabase, () => isFull);
      await restart();
      isFull = true;
      await expect(send(spend(1n))).rejects.toThrow('disk full');
      expect(getCommitted()).toEqual(0n);
      isFull = false;
      await expect(send(spend(1n))).resolves.toBe(true);
    });

    it('is only recorded if there is no limit, also while L1 is down', async () => {
      limit = undefined;
      await restart();
      isL1Down = true;
      await expect(send(spend(10n * LIMIT))).resolves.toBe(true);
      isL1Down = false;
      limit = LIMIT;
      await restart();
      expect(getCommitted()).toEqual(10n * LIMIT);
    });

    it('counts the ones that the prover knows of, whatever the limit is, and the highest for each nonce', async () => {
      await send(spend(7n));
      await tracker.adoptProofs([spend(5n), spend(LIMIT, 1), spend(1n, 1)]);
      expect(getCommitted()).toEqual(7n + LIMIT);
    });

    describe('while the relayer does not run', () => {
      it('limits them too, and sees which nonces are used', async () => {
        await reserve(RESERVED);
        sign();
        await tracker.stop();
        await expect(send(spend(LEFT + 1n))).resolves.toBe(false);
        await expect(send(spend(LEFT))).resolves.toBe(true);
        await expect(send(spend(1n, 1))).resolves.toBe(false);
        useNonces(1);
        await expect(send(spend(LEFT, 1))).resolves.toBe(true);
        useNonces(0, { depth: 1 });
        await expect(send(spend(1n, 2))).resolves.toBe(false);
      });

      it('counts the executions that a reorg could have brought back, which nobody looks for', async () => {
        await reserve(RESERVED);
        sign();
        setStates(mined());
        prove();
        await tracker.sync();
        expect(getCommitted()).toEqual(0n);
        await tracker.stop();
        await expect(send(spend(LIMIT - COST + 1n))).resolves.toBe(false);
        await expect(send(spend(LIMIT - COST))).resolves.toBe(true);
      });

      it('accepts none once the record is closed', async () => {
        await tracker.stop();
        await ledger.close();
        await expect(tracker.holdProofs([spend(1n)])).rejects.toThrow();
        await start();
      });
    });

    describe('that need exits', () => {
      it('holds all of a plan if it is what is left, and not one wei more', async () => {
        await reserve(RESERVED);
        await expect(tracker.hold([spend(LEFT), spend(1n, 1)])).resolves.toBeUndefined();
        expect(getCommitted()).toEqual(RESERVED);
        const held = await tracker.hold([spend(LEFT - 1n), spend(1n, 1)]);
        expect(getCommitted()).toEqual(LIMIT);
        // The prover then records its own part of the plan.
        await expect(send(spend(LEFT - 1n), spend(1n, 1))).resolves.toBe(true);
        held![Symbol.dispose]();
        expect(getCommitted()).toEqual(LIMIT);
      });

      it('counts an exit once if it is reserved while its plan is held, and keeps it after that', async () => {
        const held = await tracker.hold([spend(LEFT), spend(RESERVED, nonce, sender)]);
        await reserve(RESERVED);
        expect(getCommitted()).toEqual(LIMIT);
        held![Symbol.dispose]();
        expect(getCommitted()).toEqual(RESERVED);
      });
    });
  });

  it('tells what does not fit now from what does not fit by itself, with the amounts and the setting', async () => {
    const other = makeIncludedRequest(deployment);
    await reserve(40n);
    const fitsLater = await toRelayResult(() => reserve(LIMIT, { of: other, at: nonce + 1 }));
    expect(fitsLater).toMatchObject({ rejection: { code: 'spend-limit' } });
    expect(fitsLater).not.toMatchObject({ rejection: { exceedsWholeLimit: true } });
    await expect(toRelayResult(() => reserve(LIMIT + 1n, { of: other, at: nonce + 1 }))).resolves.toMatchObject({
      rejection: {
        code: 'spend-limit',
        exceedsWholeLimit: true,
        message: expect.stringMatching(/ 101 wei .*RELAYER_MAX_IN_FLIGHT_WEI.* 100 wei/),
      },
    });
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

    beforeEach(() => stop());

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
    await stop();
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
    await stop();
    const opening = openInFlightLedger({ dataDirectory, dataStoreMapSizeKb: 10_000 }, { l1ChainId: 5, now: 0 });
    await expect(opening).rejects.toThrow(/L1 chain 1\b.*L1 chain 5\b.*DATA_DIRECTORY/s);
    await start();
    expect(getCommitted()).toEqual(RESERVED);
  });

  it('does not tie a record that it cannot read to an L1 chain', async () => {
    await stop();
    const edit = async (change: (database: AztecAsyncKVStore) => Promise<unknown>) => {
      const database = await openDatabase();
      await change(database);
      await database.close();
    };
    await edit(async database => {
      await database.openSingleton<number>('l1ChainId').delete();
      await database.openMap<string, string>('reservations').set('bad', '{"nonce":7}');
    });
    const opening = openInFlightLedger({ dataDirectory, dataStoreMapSizeKb: 10_000 }, { l1ChainId: 5, now: 0 });
    await expect(opening).rejects.toThrow(/cannot be read/);
    await edit(database => database.openMap<string, string>('reservations').delete('bad'));
    await start();
    expect(getCommitted()).toEqual(0n);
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

  describe('if it cannot find out whether a request is proven', () => {
    const UNAVAILABLE = new RelayRejectedError('unavailable', 'after-error', 'The node cannot prove it');

    /** Reserves and mines executions of other requests, all of which the node says that are proven. */
    const mineOthers = async (count: number) => {
      const others = times(count, () => makeIncludedRequest(deployment, { blockNumber: L2_BLOCK }));
      for (const of of others) {
        await reserve(1n, { of });
        sign({ of, maxSpend: 1n });
        setStates(mined({ cost: 1n }));
        requests.set(of.id.toString(), of);
        nonce++;
      }
      return others;
    };

    it('looks for the proofs of all the others, however many it cannot find and however often L1 moves', async () => {
      const others = await mineOthers(60);
      others.forEach(({ id }) => unprovable.set(id.toString(), UNAVAILABLE));
      const [last] = await mineOthers(1);
      prove();
      for (let i = 0; i < 4; i++) {
        mineL1();
        await tracker.sync();
      }
      expect(getCommitted()).toEqual(60n);
      expect(tracker.has(last.id)).toBe(true);

      unprovable.clear();
      for (let i = 0; i < 3; i++) {
        mineL1();
        await tracker.sync();
      }
      expect(getCommitted()).toEqual(0n);
    });

    it('handles that the node fails when it has nothing to look for', async () => {
      await mineOthers(1);
      provenBlock = L2_BLOCK;
      await tracker.sync();
      isNodeDown = true;
      await tracker.sync();
      // An error that nobody handles is only noticed later, and stops the node.
      await sleep(10);
      expect(tracker.getStatus()).toMatchObject({ isValid: true, committed: 1n });
    });

    it.each<[string, () => void, () => void]>([
      ['the node cannot prove it', () => unprovable.set(request.id.toString(), UNAVAILABLE), () => unprovable.clear()],
      ['the node does not answer', () => (isNodeDown = true), () => (isNodeDown = false)],
      ['L1 does not have the roots', () => (areRootsDown = true), () => (areRootsDown = false)],
    ])('counts it, says that this is not up to date, and goes on if %s', async (_, fail, recover) => {
      await reserve(RESERVED);
      sign();
      setStates(mined());
      nonce++;
      prove();
      fail();
      await tracker.sync();
      expect(tracker.getStatus()).toMatchObject({ isValid: false, committed: COST });
      // It has not become known in the meantime.
      await tracker.sync();
      expect(tracker.getStatus()).toMatchObject({ isValid: false, committed: COST });
      await reserve(LIMIT - COST, { of: makeIncludedRequest(deployment) });

      recover();
      await tracker.sync();
      expect(tracker.getStatus()).toMatchObject({ isValid: true, committed: 0n });
    });

    it('is up to date if the proof is not there', async () => {
      await reserve(RESERVED);
      sign();
      setStates(mined());
      include();
      provenBlock = L2_BLOCK;
      await tracker.sync();
      expect(tracker.getStatus()).toMatchObject({ isValid: true, committed: COST });
    });

    it('reserves nothing while it cannot tell whether a proof that released something is still there', async () => {
      await reserve(RESERVED);
      sign();
      setStates(mined());
      nonce++;
      prove();
      await tracker.sync();
      mineL1();
      areRootsDown = true;
      await expect(reserve(1n, { of: makeIncludedRequest(deployment) })).rejects.toThrow('No roots');
      expect(tracker.getStatus()).toMatchObject({ isValid: false, committed: 0n });
      areRootsDown = false;
      await reserve(1n, { of: makeIncludedRequest(deployment) });
      expect(getCommitted()).toEqual(1n);
    });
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
