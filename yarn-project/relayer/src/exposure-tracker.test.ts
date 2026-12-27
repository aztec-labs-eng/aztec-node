import type { L1Attempt, L1AttemptState } from '@aztec-labs/ethereum/l1-attempts';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { type RelayDeployment, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, numberToHex } from 'viem';

import type { RelayCall } from './call-assembler.js';
import { openExposureDatabase } from './exposure-ledger.js';
import { ExposureTracker, type ExposureTrackerDeps } from './exposure-tracker.js';
import type { CanonicalL1State } from './l1-state.js';
import type { ExposureOutcome } from './metrics.js';
import { RelayRejectedError } from './rejection.js';
import { type IncludedRelayRequest, type RelayRequest, getLastInclusionTime } from './request.js';
import { makeIncludedRequest } from './test/requests.js';
import { getExecutedRequestId, getExecutionWorkKey, getVaultWorkKey, isExecutionWorkKey } from './work-keys.js';

type BlockSource = ExposureTrackerDeps['blockSource'];

describe('ExposureTracker', () => {
  const LIMIT = 100n;
  /** What the transactions that are mined cost, which is less than what they could. */
  const COST = 12n;
  const BLOCK = 7;
  const deployment: RelayDeployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const sender = EthAddress.fromNumber(0xa1);
  const log = createLogger('relayer:test:exposure-tracker');

  let dataDirectory: string;
  let tracker: ExposureTracker;
  let maxExposureWei: bigint;
  let refillId: string | undefined;
  let l1ChainId: number;
  let outcomes: ExposureOutcome[];
  let openDatabase: () => Promise<AztecAsyncKVStore>;
  let dateProvider: ManualDateProvider;

  // What the rest of the relayer and both chains know.
  let attempts: L1Attempt[];
  let nonce: number;
  /** The first nonce that no final L1 block uses, if some block that is not final uses others. */
  let finalNonce: number | undefined;
  let isAccountKnown: boolean;
  let requests: Map<string, RelayRequest>;
  let finalTimestamp: bigint;
  let provenBlock: number;
  let finalBlock: number;
  let isRootFinal: boolean;
  let isL1Down: boolean;
  /** The request that a signer works on. */
  let signing: Fr | undefined;

  let request: IncludedRelayRequest;

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'relay-exposure-test-'));
    openDatabase = () => openExposureDatabase({ dataDirectory, dataStoreMapSizeKb: 10_000 });
    maxExposureWei = LIMIT;
    refillId = undefined;
    outcomes = [];
    dateProvider = new ManualDateProvider();
    attempts = [];
    nonce = 0;
    finalNonce = undefined;
    isAccountKnown = true;
    l1ChainId = deployment.l1ChainId;
    requests = new Map();
    finalTimestamp = 1000n;
    provenBlock = 0;
    finalBlock = 0;
    isRootFinal = true;
    isL1Down = false;
    signing = undefined;
    request = makeIncludedRequest(deployment, { blockNumber: BLOCK });
    await start();
  });

  afterEach(async () => {
    await tracker.stop();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  const start = async () => {
    tracker = new ExposureTracker({
      openDatabase,
      options: { maxExposureWei, refillId },
      reservations: {
        tryReserve: () => ({ end: () => Promise.resolve() }),
        getAttemptsById: () => getExecutions(),
      },
      pool: {
        attempts: {
          getAttempts: () => attempts,
          getSenderStatus: () => {
            if (!isAccountKnown) {
              return { type: 'fenced', reason: 'not-reconciled' };
            }
            return attempts.some(({ state }) => state.type === 'live')
              ? { type: 'fenced', reason: 'live-attempt' }
              : { type: 'available', nonce };
          },
        },
      },
      tracker: {
        requests: {
          get: id => Promise.resolve(requests.get(id.toString())),
          getFinalTimestamp: () => Promise.resolve(finalTimestamp),
        },
      },
      witnessFinder: {
        findPaymentWitness: () =>
          isRootFinal
            ? Promise.resolve({ epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex: 0n, path: [] })
            : Promise.reject(new RelayRejectedError('not-proven', 'new-state', 'No root')),
      },
      blockSource: {
        getBlockNumber: ((query?: { tag: string }) =>
          Promise.resolve(
            BlockNumber(query?.tag === 'finalized' ? finalBlock : provenBlock),
          )) as BlockSource['getBlockNumber'],
        getBlockData: () =>
          Promise.resolve({ blockHash: BlockHash.fromString(request.inclusion.blockHash) }) as ReturnType<
            BlockSource['getBlockData']
          >,
      },
      getFinalL1State: () =>
        isL1Down
          ? Promise.reject(new Error('L1 is down'))
          : Promise.resolve({
              getTransactionCount: () => Promise.resolve(finalNonce ?? nonce),
            } as Partial<CanonicalL1State> as CanonicalL1State),
      metrics: { recordOutcome: outcome => void outcomes.push(outcome) },
      isSigning: id => signing?.equals(id) ?? false,
      dateProvider,
      log,
      pollIntervalMs: 3_600_000,
    });
    await tracker.start({ ...deployment, l1ChainId });
  };

  const restart = async () => {
    await tracker.stop();
    await start();
  };

  const makeCall = (of: RelayRequest = request, isPending = true): RelayCall =>
    ({
      request: { id: of.id, txHash: of.txHash, app: of.core.app, inclusion: isPending ? undefined : of.inclusion },
      terms: unpackRelayTerms(of.core),
    }) as Partial<RelayCall> as RelayCall;

  const reserve = (maxSpend: bigint, { call = makeCall(), at = nonce, from = sender } = {}) =>
    tracker.reserve(call, { sender: from, nonce: at, maxSpend });

  const getExecutions = () =>
    Map.groupBy(
      attempts.filter(({ work }) => isExecutionWorkKey(work[0].key)),
      ({ work }) => getExecutedRequestId(work[0].key)!,
    );

  /** Records a transaction as the journal does. */
  const sign = (state: L1AttemptState = { type: 'live' }, of: RelayRequest = request) => {
    const hash = numberToHex(attempts.length + 1, { size: 32 });
    const attempt = { hash, sender, nonce, state, work: [{ key: getExecutionWorkKey(of.id), retired: false }] };
    attempts.push(attempt as Partial<L1Attempt> as L1Attempt);
  };

  const setState = (state: L1AttemptState) => (attempts = attempts.map(attempt => ({ ...attempt, state })));
  /** Sets the states of the transactions in the order in which they were signed. */
  const setStates = (...states: L1AttemptState[]) =>
    (attempts = attempts.map((attempt, i) => ({ ...attempt, state: states[i] })));
  const missed: L1AttemptState = { type: 'missed', targetBlockHash: numberToHex(1, { size: 32 }) };
  const displaced = (irreversible: boolean): L1AttemptState => ({
    type: 'displaced',
    irreversible,
    winner: numberToHex(1, { size: 32 }),
  });
  const blockHash: Hex = numberToHex(1, { size: 32 });
  const mined = (status: 'success' | 'reverted', irreversible: boolean): L1AttemptState => ({
    type: 'mined',
    irreversible,
    status,
    blockNumber: 1n,
    blockHash,
    cost: COST,
  });

  /** Forgets the transactions once they are final, as the follower does. */
  const forgetAttempts = async () => {
    for (const [id, final] of getExecutions()) {
      await tracker.recordOutcomes(Fr.fromHexString(id), final);
    }
    attempts = [];
    nonce++;
  };

  const include = () => requests.set(request.id.toString(), request);
  const prune = () => requests.set(request.id.toString(), { ...request, inclusion: undefined });
  const finalizeProof = () => (provenBlock = finalBlock = BLOCK);
  const passLastInclusion = () => (finalTimestamp = getLastInclusionTime(unpackRelayTerms(request.core)) + 1n);

  const getUsed = () => {
    const { open, lost } = tracker.getTotals()!;
    return { open, lost };
  };

  describe.each([
    ['without restarts', () => Promise.resolve()],
    ['with a restart after each step', () => restart()],
  ])('what becomes of a reservation %s', (_, afterStep) => {
    const step = async (change?: () => unknown) => {
      await change?.();
      await afterStep();
      await tracker.sync();
      return getUsed();
    };
    const OPEN = { open: 40n, lost: 0n };
    /** Once the transaction is final, only what it cost counts. */
    const SPENT = { open: COST, lost: 0n };
    const LOST = { open: 0n, lost: COST };
    const RELEASED = { open: 0n, lost: 0n };

    beforeEach(() => reserve(40n));

    it('counts if nothing was signed, until its request is paid', async () => {
      expect(await step()).toEqual(OPEN);
      expect(await step(include)).toEqual(OPEN);
      expect(await step(finalizeProof)).toEqual(RELEASED);
      expect(outcomes).toEqual(['not-executed']);
    });

    it('counts until the payment is proven in a final block', async () => {
      expect(await step(() => sign())).toEqual(OPEN);
      expect(await step(() => setState(mined('success', false)))).toEqual(OPEN);
      expect(await step(() => setState(mined('success', true)))).toEqual(SPENT);
      expect(await step(forgetAttempts)).toEqual(SPENT);
      expect(await step(include)).toEqual(SPENT);
      expect(await step(() => (provenBlock = BLOCK))).toEqual(SPENT);
      isRootFinal = false;
      expect(await step(() => (finalBlock = BLOCK))).toEqual(SPENT);
      dateProvider.advanceTime(3600);
      expect(await step(() => (isRootFinal = true))).toEqual(RELEASED);
      expect(outcomes).toEqual(['paid']);
    });

    it('counts while a transaction can be mined, even if the request is paid', async () => {
      include();
      finalizeProof();
      expect(await step(() => sign())).toEqual(OPEN);
      expect(await step(() => setState({ type: 'missed', targetBlockHash: blockHash }))).toEqual(OPEN);
      expect(await step(passLastInclusion)).toEqual(OPEN);
      expect(await step(() => setState({ type: 'displaced', irreversible: false, winner: blockHash }))).toEqual(OPEN);
      // An L1 reorg.
      expect(await step(() => setState({ type: 'live' }))).toEqual(OPEN);
      expect(await step(() => setState({ type: 'displaced', irreversible: true, winner: blockHash }))).toEqual(
        RELEASED,
      );
      expect(outcomes).toEqual(['not-executed']);
    });

    it('counts while a transaction can be mined, even if the request can never be paid', async () => {
      passLastInclusion();
      expect(await step(() => sign({ type: 'missed', targetBlockHash: blockHash }))).toEqual(OPEN);
      expect(await step(() => setState(mined('success', true)))).toEqual(LOST);
      expect(outcomes).toEqual(['unpaid']);
    });

    it('goes on if an L2 reorg removes the request', async () => {
      sign(mined('success', true));
      expect(await step(forgetAttempts)).toEqual(SPENT);
      expect(await step(include)).toEqual(SPENT);
      expect(await step(prune)).toEqual(SPENT);
      expect(await step(finalizeProof)).toEqual(SPENT);
      expect(await step(include)).toEqual(RELEASED);
    });

    it('is lost if no block can have the request any more', async () => {
      sign(mined('success', true));
      expect(await step(forgetAttempts)).toEqual(SPENT);
      finalTimestamp = getLastInclusionTime(unpackRelayTerms(request.core));
      expect(await step(prune)).toEqual(SPENT);
      expect(await step(passLastInclusion)).toEqual(LOST);
      // It can no longer happen, but would not bring anything back.
      include();
      expect(await step(finalizeProof)).toEqual(LOST);
      expect(outcomes).toEqual(['unpaid']);
    });

    it('ends without a loss if nothing was signed and the request can no longer be included', async () => {
      expect(await step()).toEqual(OPEN);
      finalTimestamp = getLastInclusionTime(unpackRelayTerms(request.core));
      expect(await step()).toEqual(OPEN);
      expect(await step(passLastInclusion)).toEqual(RELEASED);
      expect(outcomes).toEqual(['not-executed']);
    });

    it('ends without a loss if nothing was signed and something else used the nonce for good', async () => {
      const other = makeIncludedRequest(deployment);
      expect(await step(() => sign({ type: 'live' }, other))).toEqual(OPEN);
      nonce++;
      expect(await step(() => setState(mined('success', false)))).toEqual(OPEN);
      expect(await step(() => setState(mined('success', true)))).toEqual(RELEASED);
      expect(outcomes).toEqual(['not-executed']);
    });

    it.each(['another execution', 'a transaction to the vault'])(
      'ends without a loss if %s uses the nonce for good before anything is signed',
      async winner => {
        finalizeProof();
        include();
        // Nothing looked at the reservation since it was made.
        sign(mined('success', true), makeIncludedRequest(deployment));
        nonce++;
        if (winner === 'a transaction to the vault') {
          attempts = attempts.map(attempt => ({
            ...attempt,
            work: [{ key: getVaultWorkKey('settle', sender), retired: false }],
          }));
        }
        expect(await step()).toEqual(RELEASED);
        expect(outcomes).toEqual(['not-executed']);
      },
    );

    it('ends without a loss if a transaction that is forgotten right away used the nonce', async () => {
      finalizeProof();
      include();
      sign(mined('success', true), makeIncludedRequest(deployment));
      nonce++;
      await tracker.recordOutcomes(undefined, attempts);
      attempts = [];
      expect(await step()).toEqual(RELEASED);
      expect(outcomes).toEqual(['not-executed']);
      await expect(reserve(10n, { at: nonce - 1 })).rejects.toMatchObject({ code: 'stale' });
    });

    it('waits for a final block if a transaction that the relayer did not sign uses the nonce', async () => {
      expect(await step()).toEqual(OPEN);
      finalNonce = nonce;
      expect(await step(() => nonce++)).toEqual(OPEN);
      // An L1 reorg.
      expect(await step(() => nonce--)).toEqual(OPEN);
      expect(await step(() => nonce++)).toEqual(OPEN);
      expect(await step(() => finalNonce!++)).toEqual(RELEASED);
      expect(outcomes).toEqual(['not-executed']);
      await expect(reserve(10n, { at: nonce - 1 })).rejects.toMatchObject({ code: 'stale' });
    });

    it('waits for a final block to lose what nobody remembers', async () => {
      finalizeProof();
      include();
      finalNonce = nonce;
      nonce++;
      expect(await step()).toEqual(OPEN);
      expect(await step(() => finalNonce!++)).toEqual({ open: 0n, lost: 40n });
      expect(outcomes).toEqual(['unknown']);
    });

    it('ends without a loss once another transaction uses the nonce for good', async () => {
      expect(await step(() => sign())).toEqual(OPEN);
      expect(await step(() => setState(displaced(true)))).toEqual(RELEASED);
      expect(await step(forgetAttempts)).toEqual(RELEASED);
      expect(outcomes).toEqual(['not-executed']);
    });

    it('goes on if an L1 reorg undoes what used the nonce, and the first transaction is mined late', async () => {
      expect(await step(() => sign())).toEqual(OPEN);
      expect(await step(() => setState(displaced(false)))).toEqual(OPEN);
      expect(await step(() => setState(missed))).toEqual(OPEN);
      expect(await step(passLastInclusion)).toEqual(OPEN);
      expect(await step(() => setState(mined('success', false)))).toEqual(OPEN);
      expect(await step(() => setState(mined('success', true)))).toEqual(LOST);
      expect(await step(forgetAttempts)).toEqual(LOST);
      expect(outcomes).toEqual(['unpaid']);
    });

    it('is lost at once if the transaction reverted, whatever happens to the request', async () => {
      include();
      expect(await step(() => sign(mined('reverted', false)))).toEqual(OPEN);
      expect(await step(() => setState(mined('reverted', true)))).toEqual(LOST);
      expect(await step(forgetAttempts)).toEqual(LOST);
      expect(await step(finalizeProof)).toEqual(LOST);
      expect(outcomes).toEqual(['reverted']);
    });

    it('counts what the cheapest of several transactions with a nonce cost, if it is the one that is mined', async () => {
      const other = makeIncludedRequest(deployment);
      await step(() => sign(missed));
      await reserve(60n);
      await step(() => sign(missed));
      await reserve(80n, { call: makeCall(other) });
      expect(await step(() => sign(missed, other))).toEqual({ open: 80n, lost: 0n });
      nonce++;
      expect(await step(() => setStates(mined('success', false), displaced(false), displaced(false)))).toEqual({
        open: 80n,
        lost: 0n,
      });
      expect(await step(() => setStates(mined('success', true), displaced(true), displaced(true)))).toEqual(SPENT);
      include();
      expect(await step(finalizeProof)).toEqual(RELEASED);
    });

    it('is lost if the nonce was used and nobody remembers for what', async () => {
      await tracker.stop();
      sign(mined('reverted', true));
      // The relayer runs without the limit and forgets the transaction.
      attempts = [];
      nonce++;
      await start();
      expect(await step(include)).toEqual(OPEN);
      expect(await step(finalizeProof)).toEqual({ open: 0n, lost: 40n });
      expect(outcomes).toEqual(['unknown']);
    });

    it('comes back only when the operator says so, once', async () => {
      await step(() => sign(mined('reverted', true)));
      await forgetAttempts();
      const other = makeIncludedRequest(deployment);
      await reserve(30n, { call: makeCall(other) });
      expect(await step()).toEqual({ open: 30n, lost: COST });

      refillId = 'first';
      await restart();
      expect(await step()).toEqual({ open: 30n, lost: 0n });

      await step(() => sign(mined('reverted', true), other));
      const lostAgain = { open: 0n, lost: COST };
      expect(await step(forgetAttempts)).toEqual(lostAgain);
      await restart();
      expect(await step()).toEqual(lostAgain);
      refillId = undefined;
      await restart();
      refillId = 'first';
      await restart();
      expect(await step()).toEqual(lostAgain);
      refillId = 'second';
      await restart();
      expect(await step()).toEqual(RELEASED);
    });

    it('comes back by itself if transactions that are never mined are for requests that never land', async () => {
      await tracker.stop();
      await rm(dataDirectory, { recursive: true, force: true });
      await start();
      for (let round = 0; round < 5; round++) {
        const others = times(4, () => makeIncludedRequest(deployment));
        for (const other of others) {
          await reserve(90n, { call: makeCall(other) });
          expect(await step(() => sign(missed, other))).toEqual({ open: 90n, lost: 0n });
        }
        // Nothing is signed for the last one. Then something else uses the nonce.
        const last = makeCall(makeIncludedRequest(deployment));
        expect(await step(() => reserve(90n, { call: last }))).toEqual({ open: 90n, lost: 0n });
        expect(await step(() => setState(displaced(true)))).toEqual(RELEASED);
        expect(await step(forgetAttempts)).toEqual(RELEASED);
      }
      expect(tracker.getTotals()).toEqual({ open: 0n, lost: 0n, free: LIMIT });
    });
  });

  it.each(['without', 'with'])('does not reserve again with a nonce used for good, %s a restart', async how => {
    await reserve(40n);
    sign(mined('success', true));
    await forgetAttempts();
    if (how === 'with') {
      await restart();
    }
    const used = { open: COST, lost: 0n, free: LIMIT - COST };
    expect(tracker.getTotals()).toEqual(used);
    const late = { at: nonce - 1 };
    await expect(reserve(90n, late)).rejects.toMatchObject({ code: 'stale' });
    const other = makeCall(makeIncludedRequest(deployment));
    await expect(reserve(10n, { call: other, ...late })).rejects.toMatchObject({ code: 'stale' });
    await expect(tracker.check(other, { sender, nonce: nonce - 1, maxSpend: 1n })).rejects.toMatchObject({
      code: 'stale',
    });
    // Its payment is proven, so the limit does not stop it.
    provenBlock = BLOCK;
    await expect(reserve(90n, { call: makeCall(request, false), ...late })).rejects.toMatchObject({ code: 'stale' });
    expect(tracker.getTotals()).toEqual(used);
    await reserve(10n, { call: other });
    expect(getUsed().open).toEqual(COST + 10n);
  });

  it('keeps the highest cost if what a transaction cost cannot be saved, or if it stops before forgetting it', async () => {
    let isFull = false;
    openDatabase = failWhen(openDatabase, () => isFull);
    await restart();
    await reserve(40n);
    sign(mined('success', true));
    isFull = true;
    await expect(tracker.recordOutcomes(request.id, attempts)).rejects.toThrow('disk full');
    expect(getUsed()).toEqual({ open: 40n, lost: 0n });
    isFull = false;
    await tracker.stop();
    const known = attempts;
    // Nothing looks at the journal, so that only what is on disk counts.
    attempts = [];
    isAccountKnown = false;
    await start();
    expect(getUsed()).toEqual({ open: 40n, lost: 0n });
    isAccountKnown = true;
    attempts = known;
    await tracker.recordOutcomes(request.id, attempts);
    await restart();
    expect(getUsed()).toEqual({ open: COST, lost: 0n });
    await tracker.recordOutcomes(request.id, attempts);
    await tracker.sync();
    expect(getUsed()).toEqual({ open: COST, lost: 0n });
  });

  it('does not start with the record of another L1 chain, and does not change it', async () => {
    await reserve(40n);
    sign(mined('reverted', true));
    await forgetAttempts();
    await tracker.stop();
    l1ChainId = 5;
    refillId = 'other';
    await expect(start()).rejects.toThrow(/L1 chain 1\b.*L1 chain 5\b.*DATA_DIRECTORY/s);
    l1ChainId = 1;
    refillId = undefined;
    await start();
    expect(getUsed()).toEqual({ open: 0n, lost: COST });
    refillId = 'other';
    await restart();
    expect(getUsed()).toEqual({ open: 0n, lost: 0n });
  });

  it('counts the transactions with the same nonce once, at the highest, and adds up the others', async () => {
    await reserve(40n);
    await reserve(30n);
    expect(getUsed().open).toEqual(40n);
    await reserve(50n);
    expect(getUsed().open).toEqual(50n);
    // For another request, after the first one missed its block.
    await reserve(45n, { call: makeCall(makeIncludedRequest(deployment)) });
    expect(getUsed().open).toEqual(50n);
    await reserve(20n, { from: EthAddress.fromNumber(0xa2) });
    await reserve(20n, { at: nonce + 1 });
    expect(getUsed().open).toEqual(90n);
    await restart();
    expect(getUsed().open).toEqual(90n);
  });

  it('does not let another request use what was lost with a nonce that is still free', async () => {
    await reserve(80n);
    passLastInclusion();
    // The operator removes the account, and adds it again later.
    isAccountKnown = false;
    await tracker.sync();
    isAccountKnown = true;
    expect(tracker.getTotals()).toEqual({ open: 0n, lost: 80n, free: 20n });
    const other = makeCall(makeIncludedRequest(deployment));
    await expect(reserve(80n, { call: other })).rejects.toMatchObject({ code: 'spend-limit' });
    await reserve(20n, { call: other });
    expect(tracker.getTotals()).toEqual({ open: 20n, lost: 80n, free: 0n });
  });

  it('waits for a signer that is slower than the relayer', async () => {
    await reserve(40n);
    include();
    finalizeProof();
    signing = request.id;
    await tracker.sync();
    expect(getUsed()).toEqual({ open: 40n, lost: 0n });
    signing = undefined;
    await tracker.sync();
    expect(getUsed()).toEqual({ open: 0n, lost: 0n });
  });

  it('never goes over the limit, however many ask at once', async () => {
    const results = await Promise.allSettled(
      times(10, i => {
        const call = makeCall(makeIncludedRequest(deployment));
        return reserve(30n, { call, from: EthAddress.fromNumber(i + 1) });
      }),
    );
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(3);
    expect(tracker.getTotals()).toEqual({ open: 90n, lost: 0n, free: 10n });
    await expect(reserve(11n)).rejects.toMatchObject({ code: 'spend-limit' });
    await reserve(10n);
    expect(tracker.getTotals()!.free).toEqual(0n);
  });

  it('allows a replacement of what is already reserved, but nothing else, if the operator lowers the limit', async () => {
    await reserve(40n);
    maxExposureWei = 30n;
    await restart();
    await reserve(40n);
    await expect(reserve(41n)).rejects.toMatchObject({ code: 'spend-limit' });
    await expect(reserve(1n, { at: nonce + 1 })).rejects.toMatchObject({ code: 'spend-limit' });
    expect(getUsed().open).toEqual(40n);
  });

  it('counts requests in blocks that are not proven, which wait for the proof if they do not fit', async () => {
    const call = makeCall(request, false);
    await reserve(LIMIT, { from: EthAddress.fromNumber(0xa2) });
    const rejection = { code: 'spend-limit', retry: 'when-proven', details: { awaitedBlock: BLOCK } };
    await expect(tracker.check(call, { sender, nonce, maxSpend: 1n })).rejects.toMatchObject(rejection);
    await expect(reserve(1n, { call })).rejects.toMatchObject(rejection);
    provenBlock = BLOCK;
    await tracker.check(call, { sender, nonce, maxSpend: 1n });
    await reserve(1n, { call });
    expect(getUsed().open).toEqual(LIMIT);
  });

  it('raises what was reserved for a request whose payment is proven since', async () => {
    await reserve(LIMIT);
    provenBlock = BLOCK;
    await reserve(LIMIT + 5n, { call: makeCall(request, false) });
    expect(tracker.getTotals()).toEqual({ open: LIMIT + 5n, lost: 0n, free: 0n });
  });

  it('does not raise what is lost, even for a request whose payment is proven since', async () => {
    await reserve(40n);
    passLastInclusion();
    // The operator removes the account, and adds it again later.
    isAccountKnown = false;
    await tracker.sync();
    isAccountKnown = true;
    expect(getUsed()).toEqual({ open: 0n, lost: 40n });
    provenBlock = BLOCK;
    await reserve(80n, { call: makeCall(request, false) });
    expect(getUsed()).toEqual({ open: 0n, lost: 40n });
  });

  it('does not reserve what it could not save', async () => {
    await tracker.stop();
    let isFull = false;
    openDatabase = failWhen(openDatabase, () => isFull);
    await start();
    isFull = true;
    await expect(reserve(40n)).rejects.toThrow('disk full');
    expect(getUsed().open).toEqual(0n);
    isFull = false;
    await restart();
    expect(getUsed().open).toEqual(0n);
    await reserve(40n);
    expect(getUsed().open).toEqual(40n);
  });

  it('knows which requests are open, and which were executed from the mempool', async () => {
    await reserve(40n);
    const included = makeIncludedRequest(deployment);
    await reserve(40n, { call: makeCall(included, false), at: nonce + 1 });
    await restart();
    expect([request.id, included.id, Fr.random()].map(id => [tracker.isOpen(id), tracker.wasFromMempool(id)])).toEqual([
      [true, true],
      [true, false],
      [false, false],
    ]);
    passLastInclusion();
    await tracker.sync();
    expect(tracker.isOpen(request.id)).toBe(false);
    expect(outcomes).toEqual(['not-executed', 'not-executed']);
  });

  it('reports that it cannot read L1, and counts everything until it can', async () => {
    await reserve(40n);
    requests.set(request.id.toString(), request);
    provenBlock = finalBlock = BLOCK;
    isL1Down = true;
    await tracker.sync();
    expect(tracker.getHealth()).toMatchObject({ isWorking: false });
    expect(getUsed().open).toEqual(40n);
    isL1Down = false;
    await tracker.sync();
    expect(tracker.getHealth()).toMatchObject({ isWorking: true });
    expect(getUsed().open).toEqual(0n);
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
