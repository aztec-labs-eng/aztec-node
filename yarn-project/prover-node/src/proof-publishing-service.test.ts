import { BatchedBlob } from '@aztec-labs/blob-lib/types';
import { L1TxNotApprovedError } from '@aztec-labs/ethereum/l1-tx-utils';
import { NoAffordablePublisherError } from '@aztec-labs/ethereum/publisher-manager';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { CommitteeAttestationsAndSigners } from '@aztec-labs/stdlib/block';
import { Proof } from '@aztec-labs/stdlib/proofs';
import { RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';
import { jest } from '@jest/globals';
import { type MockProxy, mock } from 'jest-mock-extended';

import { type PrivateProofAttempt, getFullProofId } from './private-attempts/attempt.js';
import {
  type PrivateAttemptsLike,
  ProofPublishingService,
  type ProofPublishingServiceDeps,
  type PublishCandidate,
  type PublisherFactoryLike,
  type PublisherLike,
} from './proof-publishing-service.js';
import { type SubmitEpochProofResult, getSpendLimit } from './prover-node-publisher.js';
import { TestSpendLimit } from './test/spend_limit.js';

describe('ProofPublishingService', () => {
  let publisherFactory: MockProxy<PublisherFactoryLike>;
  let publishers: MockProxy<PublisherLike>[];
  let l2BlockSource: MockProxy<ProofPublishingServiceDeps['l2BlockSource']>;
  let dateProvider: DateProvider;
  let service: TestProofPublishingService;

  beforeEach(() => {
    publishers = [];
    publisherFactory = mock<PublisherFactoryLike>();
    publisherFactory.create.mockImplementation(() => {
      const next = newPublisher();
      publishers.push(next);
      return Promise.resolve(next);
    });
    l2BlockSource = mock<ProofPublishingServiceDeps['l2BlockSource']>();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber.ZERO);
    dateProvider = new DateProvider();
  });

  afterEach(async () => {
    await service.stop();
  });

  function startService(
    overrides?: Partial<ProofPublishingServiceDeps['config']>,
    deps?: Partial<ProofPublishingServiceDeps>,
  ): void {
    service = new TestProofPublishingService({
      publisherFactory,
      l2BlockSource,
      dateProvider,
      config: { skipSubmitProof: false, ...overrides },
      ...deps,
    });
  }

  /**
   * Builds a gated publisher whose `submitEpochProof` resolves only when the test
   * releases `gate`, and exposes a `submitCalled` trigger that fires the moment the
   * publish enters the publisher (after `inFlight = { id }` has been set in
   * `publishWinner`). Lets tests deterministically wait for "drain is in-flight on the
   * publisher" without sleeping.
   */
  function installGatedPublisher(): {
    gate: ReturnType<typeof promiseWithResolvers<SubmitEpochProofResult>>;
    submitCalled: ReturnType<typeof promiseWithResolvers<void>>;
  } {
    const gate = promiseWithResolvers<SubmitEpochProofResult>();
    const submitCalled = promiseWithResolvers<void>();
    publisherFactory.create.mockImplementationOnce(() => {
      const p = newPublisher();
      p.submitEpochProof.mockImplementation(() => {
        submitCalled.resolve();
        return gate.promise;
      });
      publishers.push(p);
      return Promise.resolve(p);
    });
    return { gate, submitCalled };
  }

  function newPublisher(): MockProxy<PublisherLike> {
    const p = mock<PublisherLike>();
    p.submitEpochProof.mockResolvedValue('published');
    p.analyzeEpochProofSubmission.mockResolvedValue(undefined);
    return p;
  }

  /** An attempt of another epoch, whose transaction can still be mined. */
  function makeAttempt(): PrivateProofAttempt {
    const epoch = EpochNumber(2);
    return {
      id: 'attempt',
      l1ChainId: 1,
      rollup: EthAddress.random(),
      obligation: 'epoch:2',
      proofId: getFullProofId(epoch),
      epoch,
      isDiscretionary: false,
      toCheckpoint: CheckpointNumber(2),
      endBlock: BlockNumber(16),
      sender: EthAddress.random(),
      nonce: 0,
      hash: '0x01',
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      targetBlockNumber: 1n,
      deadlineMs: Number.MAX_SAFE_INTEGER,
    };
  }

  /** Build a candidate with sensible defaults — caller overrides only what matters per test. */
  function makeCandidate(overrides: Partial<PublishCandidate> = {}): PublishCandidate {
    const startBlock = overrides.startBlock ?? BlockNumber(1);
    const endBlock = overrides.endBlock ?? BlockNumber(8);
    return {
      id: overrides.id ?? `cand-${Math.random().toString(36).slice(2, 9)}`,
      epoch: overrides.epoch ?? EpochNumber(1),
      kind: overrides.kind ?? 'full',
      startBlock,
      endBlock,
      deadline: overrides.deadline,
      fromCheckpoint: overrides.fromCheckpoint ?? CheckpointNumber(1),
      toCheckpoint: overrides.toCheckpoint ?? CheckpointNumber(1),
      publicInputs: overrides.publicInputs ?? RootRollupPublicInputs.random(),
      proof: overrides.proof ?? Proof.empty(),
      batchedBlobInputs: overrides.batchedBlobInputs ?? makeBlob(),
      attestations: overrides.attestations ?? CommitteeAttestationsAndSigners.packAttestations([]),
      headers: overrides.headers ?? [],
    };
  }

  // ---------------- happy path ----------------

  it('publishes a single eligible candidate', async () => {
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(0)); // predecessor proven (startBlock=1, so 0 is enough).
    const candidate = makeCandidate({ startBlock: BlockNumber(1), endBlock: BlockNumber(8) });

    const outcome = await service.submit(candidate);

    expect(outcome).toEqual('published');
    expect(publishers).toHaveLength(1);
    expect(publishers[0].submitEpochProof).toHaveBeenCalledTimes(1);
  });

  it('waits for predecessor before publishing', async () => {
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(0)); // predecessor not proven (need >= 4).
    const candidate = makeCandidate({ startBlock: BlockNumber(5), endBlock: BlockNumber(8) });

    const outcomePromise = service.submit(candidate);
    await service.drainSyncPoint(); // drain runs, picks no winner, returns
    expect(publishers).toHaveLength(0);

    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(4)); // predecessor now proven.
    service.onChainProven(BlockNumber(4));

    expect(await outcomePromise).toEqual('published');
    expect(publishers).toHaveLength(1);
  });

  // ---------------- dedup / supersession ----------------

  it('supersedes a partial candidate fully covered by the proven tip', async () => {
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(8));
    const candidate = makeCandidate({
      kind: 'partial',
      startBlock: BlockNumber(1),
      endBlock: BlockNumber(8),
    });

    const outcome = await service.submit(candidate);

    expect(outcome).toEqual('superseded');
    expect(publishers).toHaveLength(0);
  });

  it('still publishes a full candidate when the proven tip already covers its range', async () => {
    // Multi-prover-node case: every prover-node submits its own full epoch proof; the L1
    // rollup records each (prover-id, epoch) tuple. The publishing service must not
    // suppress a redundant full proof just because some other prover-node landed first.
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(8));
    const candidate = makeCandidate({ kind: 'full', startBlock: BlockNumber(1), endBlock: BlockNumber(8) });

    const outcome = await service.submit(candidate);

    expect(outcome).toEqual('published');
    expect(publishers).toHaveLength(1);
    expect(publishers[0].submitEpochProof).toHaveBeenCalledTimes(1);
  });

  it('publishes the longest candidate when several are eligible for the same epoch', async () => {
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(0));
    const shortCandidate = makeCandidate({
      id: 'short',
      epoch: EpochNumber(1),
      startBlock: BlockNumber(1),
      endBlock: BlockNumber(3),
    });
    const longCandidate = makeCandidate({
      id: 'long',
      epoch: EpochNumber(1),
      startBlock: BlockNumber(1),
      endBlock: BlockNumber(8),
      toCheckpoint: CheckpointNumber(2),
    });

    // Submit both before drain runs so they're considered together.
    const shortOutcome = service.submit(shortCandidate);
    const longOutcome = service.submit(longCandidate);

    expect(await shortOutcome).toEqual('superseded');
    expect(await longOutcome).toEqual('published');
    expect(publishers).toHaveLength(1);
    expect(publishers[0].submitEpochProof.mock.calls[0][0].toCheckpoint).toEqual(2);
  });

  // ---------------- withdraw ----------------

  it('withdraws a queued candidate without calling the publisher', async () => {
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(0));
    const candidate = makeCandidate({ startBlock: BlockNumber(5), endBlock: BlockNumber(8) }); // not eligible.

    const outcomePromise = service.submit(candidate);
    await service.drainSyncPoint(); // drain runs, parks the candidate (not eligible)
    service.withdraw(candidate.id);

    expect(await outcomePromise).toEqual('withdrawn');
    expect(publishers).toHaveLength(0);
  });

  it('resolves queued candidates as withdrawn on stop, and any submitted afterwards', async () => {
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(0));
    const queued = makeCandidate({ startBlock: BlockNumber(5), endBlock: BlockNumber(8) }); // not eligible.

    const outcomePromise = service.submit(queued);
    await service.drainSyncPoint();
    await service.stop();

    expect(await outcomePromise).toEqual('withdrawn');
    expect(await service.submit(makeCandidate())).toEqual('withdrawn');
    expect(publishers).toHaveLength(0);
  });

  it.each([
    { how: 'withdrawn', outcome: 'withdrawn' },
    { how: 'expired', outcome: 'expired' },
  ] as const)('does not publish a candidate $how while a publisher is being acquired', async ({ how, outcome }) => {
    startService();
    const acquiring = promiseWithResolvers<void>();
    const publisherReady = promiseWithResolvers<void>();
    const publisher = newPublisher();
    publisherFactory.create.mockImplementationOnce(async () => {
      acquiring.resolve();
      await publisherReady.promise;
      return publisher;
    });
    const candidate = makeCandidate();

    const outcomePromise = service.submit(candidate);
    await acquiring.promise;
    if (how === 'withdrawn') {
      service.withdraw(candidate.id);
    } else {
      service.triggerExpiry(candidate.id);
    }
    publisherReady.resolve();
    await service.drainSyncPoint();

    expect(await outcomePromise).toEqual(outcome);
    expect(publisher.submitEpochProof).not.toHaveBeenCalled();
  });

  it('lets an in-flight publish run to completion when withdraw is called on it', async () => {
    // Once a publish starts, withdraw is a no-op for the in-flight candidate — the L1
    // submission runs naturally and the outcome reports whatever the publisher returned.
    // The originating session is expected to have moved to a terminal state via cancel()
    // and ignore the late outcome.
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(0));

    const { gate, submitCalled } = installGatedPublisher();
    const candidate = makeCandidate();
    const outcomePromise = service.submit(candidate);

    await submitCalled.promise; // inFlight = { id } now set; drain is awaiting submitEpochProof
    expect(publishers).toHaveLength(1);

    // Withdraw mid-publish: service does not touch the publisher, the publish keeps running.
    service.withdraw(candidate.id);

    // Release the publish — outcome reports the publisher's natural return value.
    gate.resolve('published');
    expect(await outcomePromise).toEqual('published');
  });

  // ---------------- expiry ----------------

  it('resolves as expired when the deadline elapses before publishing', async () => {
    startService();
    // Predecessor not proven — candidate sits in the queue.
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(0));
    const candidate = makeCandidate({
      startBlock: BlockNumber(5),
      endBlock: BlockNumber(8),
      deadline: new Date(Date.now() + 20),
    });

    expect(await service.submit(candidate)).toEqual('expired');
    expect(publishers).toHaveLength(0);
  });

  it('expires a candidate whose deadline is already in the past at submit time', async () => {
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(0));
    const candidate = makeCandidate({
      startBlock: BlockNumber(5),
      endBlock: BlockNumber(8),
      deadline: new Date(Date.now() - 1000),
    });

    expect(await service.submit(candidate)).toEqual('expired');
    expect(publishers).toHaveLength(0);
  });

  it('lets an in-flight publish complete past its deadline', async () => {
    // Once a publish starts, the deadline timer becomes a no-op. The publish runs to
    // completion and the outcome reports the publisher's result.
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(0));

    const { gate, submitCalled } = installGatedPublisher();
    // Deadline far enough out that the real timer never fires within the test — we drive
    // expiry manually via triggerExpiry below.
    const candidate = makeCandidate({ deadline: new Date(Date.now() + 60_000) });
    const outcomePromise = service.submit(candidate);

    await submitCalled.promise; // inFlight is set; publish is awaiting the gate
    expect(publishers).toHaveLength(1);

    // Drive the deadline path manually. inFlight matches the candidate id, so handleExpiry
    // is a no-op — the publish keeps running.
    service.triggerExpiry(candidate.id);
    gate.resolve('published');
    expect(await outcomePromise).toEqual('published');
  });

  // ---------------- failure surfaces ----------------

  it('resolves as already-submitted when submitEpochProof reports a prior submission', async () => {
    startService();
    publisherFactory.create.mockImplementationOnce(() => {
      const p = newPublisher();
      p.submitEpochProof.mockResolvedValue('already-submitted');
      publishers.push(p);
      return Promise.resolve(p);
    });

    const outcome = await service.submit(makeCandidate());
    expect(outcome).toEqual('already-submitted');
  });

  it('resolves as failed when submitEpochProof returns failed', async () => {
    startService();
    publisherFactory.create.mockImplementationOnce(() => {
      const p = newPublisher();
      p.submitEpochProof.mockResolvedValue('failed');
      publishers.push(p);
      return Promise.resolve(p);
    });

    const outcome = await service.submit(makeCandidate());
    expect(outcome).toEqual('failed');
  });

  it('waits for a transaction that can still be mined, whichever submission it is from', async () => {
    const privateAttempts = mock<PrivateAttemptsLike>();
    privateAttempts.getNextStep.mockResolvedValue('send');
    privateAttempts.getRevertLimit.mockReturnValue({ isReached: () => false, add: () => Promise.resolve() });
    privateAttempts.isInReserve.mockResolvedValue(false);
    privateAttempts.getPending.mockReturnValue([makeAttempt()]);
    const results: SubmitEpochProofResult[] = ['failed', 'unknown', 'published'];
    let canBeMined = true;
    publisherFactory.create.mockImplementation(() => {
      const p = newPublisher();
      p.submitEpochProof.mockImplementation(() => Promise.resolve(results.shift()!));
      const l1TxUtils = {
        canLastTransactionBeMined: () => Promise.resolve(canBeMined),
        settleTimedOutTransaction: () => Promise.resolve(),
      };
      Object.assign(p, { l1TxUtils });
      return Promise.resolve(p);
    });
    startService({}, { privateAttempts });
    const outcome = service.submit(makeCandidate());
    await retryFastUntil(() => results.length === 1, 'the second submission');
    // More than what it waits before it looks again.
    await sleep(1500);
    expect(results).toEqual(['published']);
    canBeMined = false;
    await expect(outcome).resolves.toEqual('published');
  });

  it('resolves as failed when submitEpochProof throws', async () => {
    startService();
    publisherFactory.create.mockImplementationOnce(() => {
      const p = newPublisher();
      p.submitEpochProof.mockRejectedValue(new Error('boom'));
      publishers.push(p);
      return Promise.resolve(p);
    });

    const outcome = await service.submit(makeCandidate());
    expect(outcome).toEqual('failed');
  });

  it('retries the publish when publisherFactory.create transiently fails', async () => {
    // Pool exhaustion is transient — we must not fail the proof, just back off and try
    // again on a later drain. Once create() succeeds, the candidate publishes normally.
    startService();
    let createCalls = 0;
    publisherFactory.create.mockImplementation(() => {
      createCalls++;
      if (createCalls < 3) {
        return Promise.reject(new Error('pool exhausted'));
      }
      const p = newPublisher();
      publishers.push(p);
      return Promise.resolve(p);
    });

    const outcome = service.submit(makeCandidate());

    // First drain attempts create() and fails; publishWinner schedules a setTimeout
    // retry. We bypass the timer by driving the next drain via onChainProven, which
    // shares the same scheduleDrain mechanism. This loses direct coverage of the
    // 1000ms retry delay but exercises the retry *behaviour* deterministically.
    await service.drainSyncPoint();
    expect(publishers).toHaveLength(0);
    expect(createCalls).toBe(1);

    service.onChainProven(BlockNumber(0)); // wake the drain again
    await service.drainSyncPoint();
    expect(publishers).toHaveLength(0);
    expect(createCalls).toBe(2);

    service.onChainProven(BlockNumber(0));
    expect(await outcome).toEqual('published');
    expect(publishers).toHaveLength(1);
    expect(createCalls).toBe(3);
  });

  it('keeps a candidate queued while no publisher can afford the submission, then publishes', async () => {
    startService();
    let affordable = false;
    publisherFactory.create.mockImplementation(opts => {
      if (opts?.requireAffordableSubmission && !affordable) {
        return Promise.reject(
          new NoAffordablePublisherError(
            1000n,
            { gasLimit: 1n, blobCount: 0 },
            { maxFeePerGas: 1000n, maxPriorityFeePerGas: 1n },
            [],
          ),
        );
      }
      const p = newPublisher();
      publishers.push(p);
      return Promise.resolve(p);
    });

    const outcome = service.submit(makeCandidate());
    await service.drainSyncPoint();
    expect(publishers).toHaveLength(0);

    affordable = true;
    service.onChainProven(BlockNumber(0));
    expect(await outcome).toEqual('published');
    expect(publishers).toHaveLength(1);
  });

  it('retries an unaffordable candidate once per backoff however many drains hit it', async () => {
    jest.useFakeTimers();
    try {
      startService();
      publisherFactory.create.mockRejectedValue(
        new NoAffordablePublisherError(
          1000n,
          { gasLimit: 1n, blobCount: 0 },
          { maxFeePerGas: 1000n, maxPriorityFeePerGas: 1n },
          [],
        ),
      );

      void service.submit(makeCandidate());
      service.onChainProven(BlockNumber(0));
      service.onChainProven(BlockNumber(0));
      await service.drainSyncPoint();
      expect(publisherFactory.create).toHaveBeenCalledTimes(3);

      await jest.advanceTimersByTimeAsync(12_000);
      await service.drainSyncPoint();
      expect(publisherFactory.create).toHaveBeenCalledTimes(4);

      await jest.advanceTimersByTimeAsync(12_000);
      await service.drainSyncPoint();
      expect(publisherFactory.create).toHaveBeenCalledTimes(5);
    } finally {
      jest.useRealTimers();
    }
  });

  it('expires a candidate that keeps hitting publisher acquire failures past its deadline', async () => {
    // Persistent acquire failure + a short deadline: the expiry timer wins.
    startService();
    publisherFactory.create.mockRejectedValue(new Error('pool exhausted'));

    const candidate = makeCandidate({ deadline: new Date(Date.now() + 50) });
    expect(await service.submit(candidate)).toEqual('expired');
    expect(publishers).toHaveLength(0);
  });

  // ---------------- skipSubmitProof ----------------

  it('routes to analyzeEpochProofSubmission when skipSubmitProof is true', async () => {
    startService({ skipSubmitProof: true });
    const outcome = await service.submit(makeCandidate());

    // Nothing is sent, so the publisher need not afford a submission.
    expect(publisherFactory.create).toHaveBeenCalledWith(
      expect.objectContaining({ requireAffordableSubmission: false }),
    );

    expect(outcome).toEqual('published');
    expect(publishers).toHaveLength(1);
    expect(publishers[0].analyzeEpochProofSubmission).toHaveBeenCalledTimes(1);
    expect(publishers[0].submitEpochProof).not.toHaveBeenCalled();
  });

  it('analyzes a proof once with publishing disabled, also if an attempt from before a restart is left', async () => {
    const privateAttempts = mock<PrivateAttemptsLike>();
    privateAttempts.getPending.mockReturnValue([makeAttempt()]);
    privateAttempts.findOffered.mockReturnValue('attempt');
    // Only once, since a proof that is always taken back would be analyzed without an end.
    privateAttempts.wasProofLost.mockResolvedValueOnce(true).mockResolvedValue(false);
    startService({ skipSubmitProof: true }, { privateAttempts });

    await expect(service.submit(makeCandidate())).resolves.toEqual('published');
    const [notifyChange] = privateAttempts.onChange.mock.calls[0];
    notifyChange();
    await sleep(100);

    expect(publishers).toHaveLength(1);
  });

  // ---------------- serialisation ----------------

  it('drains one publish at a time — no concurrent publishes', async () => {
    startService();
    l2BlockSource.getBlockNumber.mockResolvedValue(BlockNumber(0));

    // Hand back publishers whose submitEpochProof completes only when we say. Each gated
    // publisher exposes a submitCalled trigger that fires once the publish actually starts
    // (inFlight = { id } has been set in publishWinner).
    const first = installGatedPublisher();
    const second = installGatedPublisher();

    // Both candidates need their predecessor proven from the start so the drain doesn't park
    // the second behind the first. The unit test ignores real block-number sequencing —
    // what matters is that two eligible candidates publish serially, not in parallel.
    const a = service.submit(
      makeCandidate({ epoch: EpochNumber(1), startBlock: BlockNumber(1), endBlock: BlockNumber(2) }),
    );
    const b = service.submit(
      makeCandidate({ epoch: EpochNumber(2), startBlock: BlockNumber(1), endBlock: BlockNumber(4) }),
    );

    // Only the first publish should be in flight.
    await first.submitCalled.promise;
    expect(publishers).toHaveLength(1);

    // Release first; the second drain pass now runs and starts the second publish.
    first.gate.resolve('published');
    await a;
    await second.submitCalled.promise;
    expect(publishers).toHaveLength(2);

    second.gate.resolve('published');
    expect(await b).toEqual('published');
  });

  describe('with a limit for what partial proofs can cost', () => {
    let spendLimit: TestSpendLimit;
    /** The proofs that were sent, in order. */
    let sent: string[];

    beforeEach(() => {
      spendLimit = new TestSpendLimit();
      sent = [];
      publisherFactory.create.mockImplementation(() => {
        const publisher = newPublisher();
        publisher.submitEpochProof.mockImplementation(async submission => {
          const name = `${submission.kind}-${submission.epochNumber}`;
          const result = await getSpendLimit(submission, {})?.holdProofs([
            { sender: EthAddress.ZERO, nonce: sent.length, maxSpend: 1n },
          ]);
          if (result && 'problem' in result) {
            throw new L1TxNotApprovedError(false);
          }
          using _ = result;
          await result?.commit();
          sent.push(name);
          return 'published';
        });
        return Promise.resolve(publisher);
      });
      startService({}, { getSpendLimit: () => spendLimit });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    const submitPartial = (overrides: Partial<PublishCandidate> = {}) =>
      service.submit(makeCandidate({ id: 'partial', kind: 'partial', ...overrides }));

    it('holds back only the partial one, which goes later by itself', async () => {
      jest.useFakeTimers();
      spendLimit.limit = 0n;
      const partial = submitPartial();
      const other = service.submit(makeCandidate({ epoch: EpochNumber(2) }));
      await expect(other).resolves.toEqual('published');
      expect(sent).toEqual(['full-2']);
      spendLimit.limit = 1n;
      service.onChainProven(BlockNumber(0));
      await service.drainSyncPoint();
      expect(sent).toEqual(['full-2']);
      await jest.advanceTimersByTimeAsync(12_000);
      await expect(partial).resolves.toEqual('published');
      expect(sent).toEqual(['full-2', 'partial-1']);
    });

    it('sends the ordinary proof of the epoch instead of a partial one with the same blocks that waits', async () => {
      spendLimit.limit = 0n;
      const partial = submitPartial();
      await service.drainSyncPoint();
      const full = service.submit(makeCandidate());
      await expect(full).resolves.toEqual('published');
      await expect(partial).resolves.toEqual('superseded');
      expect(sent).toEqual(['full-1']);
    });

    it('withdraws one that waits, also if that is asked for while it looks for room', async () => {
      spendLimit.limit = 0n;
      const waiting = submitPartial();
      await service.drainSyncPoint();
      service.withdraw('partial');
      await expect(waiting).resolves.toEqual('withdrawn');

      const hold = spendLimit.holdProofs.bind(spendLimit);
      spendLimit.holdProofs = spends => {
        service.withdraw('partial');
        return hold(spends);
      };
      await expect(submitPartial()).resolves.toEqual('withdrawn');
      expect(sent).toEqual([]);
    });

    it.each<[string, () => void]>([
      ['what is in flight', () => (spendLimit.holdProofs = () => new Promise(() => {}))],
      ['the disk', () => (spendLimit.beforeCommit = () => new Promise(() => {}))],
    ])('goes on with the ordinary proofs if %s does not answer', async (_, hang) => {
      jest.useFakeTimers();
      hang();
      void submitPartial({ deadline: new Date(dateProvider.now() + 600_000) });
      const full = service.submit(
        makeCandidate({ epoch: EpochNumber(2), deadline: new Date(dateProvider.now() + 700_000) }),
      );
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(full).resolves.toEqual('published');
      expect(sent).toEqual(['full-2']);
      expect(spendLimit.heldCount).toBe(0);
    });

    it('lets go of room that it got too late', async () => {
      jest.useFakeTimers();
      const late = promiseWithResolvers<void>();
      const hold = spendLimit.holdProofs.bind(spendLimit);
      spendLimit.holdProofs = spends => late.promise.then(() => hold(spends));
      void submitPartial();
      await jest.advanceTimersByTimeAsync(5_000);
      late.resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(spendLimit.asked).toHaveLength(1);
      expect(spendLimit.heldCount).toBe(0);
      expect(sent).toEqual([]);
    });
  });

  function makeBlob(): BatchedBlob {
    const pi = RootRollupPublicInputs.random();
    return new BatchedBlob(
      pi.blobPublicInputs.blobCommitmentsHash,
      pi.blobPublicInputs.z,
      pi.blobPublicInputs.y,
      pi.blobPublicInputs.c,
      pi.blobPublicInputs.c.negate(),
    );
  }
});

/**
 * Subclass that exposes the protected `drainQueue.syncPoint()` and `handleExpiry` for
 * test triggers. Lets tests wait for the drain to settle and drive deadline expiry
 * without relying on real setTimeouts.
 */
class TestProofPublishingService extends ProofPublishingService {
  public drainSyncPoint(): Promise<void> {
    return this.drainQueue.syncPoint();
  }

  public triggerExpiry(candidateId: string): void {
    this.handleExpiry(candidateId);
  }
}
