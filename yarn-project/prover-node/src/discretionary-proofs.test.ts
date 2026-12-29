import type { RollupContract } from '@aztec-labs/ethereum/contracts';
import { type FeesPerGas, L1TxNotApprovedError, type L1TxUtils, TxUtilsState } from '@aztec-labs/ethereum/l1-tx-utils';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import { BlockNumber, CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type PromiseWithResolvers, promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { ManualDateProvider, withTimeout } from '@aztec-labs/foundation/timer';
import type { EpochProverFactory } from '@aztec-labs/prover-client';
import type { TopTreeOrchestrator } from '@aztec-labs/prover-client/orchestrator';
import { CommitteeAttestationsAndSigners, type L2BlockSource } from '@aztec-labs/stdlib/block';
import { Checkpoint, L1PublishedData, PublishedCheckpoint } from '@aztec-labs/stdlib/checkpoint';
import { EmptyL1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import {
  type DiscretionaryProofRequest,
  type EpochProvingJobState,
  type ProofCostApproval,
  type ProofSubmissionCost,
  getSpareCapacitySlot,
  isSpareCapacitySlot,
} from '@aztec-labs/stdlib/interfaces/server';
import { Proof } from '@aztec-labs/stdlib/proofs';
import { RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';
import { getTelemetryClient } from '@aztec-labs/telemetry-client';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';

import { CheckpointStore, type RegisterCheckpointData } from './checkpoint-store.js';
import type { EpochProofStatus } from './epoch-proof-status.js';
import type { CheckpointProverDeps } from './job/checkpoint-prover.js';
import type { WatchProposal } from './job/epoch-session.js';
import { ProverNodeJobMetrics } from './metrics.js';
import type { PrivateProofAttempt } from './private-attempts/attempt.js';
import { type PrivateAttemptsLike, ProofPublishingService, type PublisherLike } from './proof-publishing-service.js';
import type { ProverNodePublisher } from './prover-node-publisher.js';
import { ProverPublisherFactory } from './prover-publisher-factory.js';
import { SessionManager } from './session-manager.js';
import { StubCheckpointProver } from './test/stub-checkpoint-prover.js';

const SLOTS_PER_EPOCH = 4;
const EPOCH = EpochNumber(1);
const NEXT_EPOCH = EpochNumber(2);
const CLOCK_START_MS = Date.UTC(2025, 0, 1);

/**
 * Mandatory and discretionary proofs over the real session manager, publishing service and choice of accounts. Only the
 * provers and L1 are fake. Epoch 1 has the checkpoints 1 to 4, and epoch 2 the checkpoints 5 to 8, with a block each.
 */
describe('Discretionary proofs', () => {
  let node: TestNode;

  beforeEach(() => {
    node = new TestNode();
  });

  afterEach(async () => {
    await node.stop();
  });

  describe('when they pay', () => {
    beforeEach(() => node.start({ accounts: 2 }));

    it('proves with spare capacity up to the checkpoint, and sends the proof at the cost that it approves', async () => {
      await node.addCheckpoints(1, 3);
      const asked: ProofSubmissionCost[] = [];
      const job = await node.request(EPOCH, 2, cost => {
        asked.push(cost);
        return Promise.resolve({ minimumNew: 1 });
      });

      await node.waitForState(job.jobId, 'completed');
      expect(node.l1.sent).toEqual([{ from: 1, to: 2, isDiscretionary: true, account: expect.anything() }]);
      expect(node.trees.map(tree => tree.prioritySlot)).toEqual([getSpareCapacitySlot(2)]);
      expect(asked).toEqual([node.l1.cost]);
    });

    it('tells which jobs are discretionary', async () => {
      node.holdProofs = true;
      await node.addCheckpoints(1, 3);
      const { jobId } = await node.request(EPOCH, 2);
      const mandatoryId = await node.sessions.startProof(EPOCH);

      expect(node.sessions.getJobs().map(({ uuid, isDiscretionary }) => ({ uuid, isDiscretionary }))).toEqual([
        { uuid: mandatoryId, isDiscretionary: undefined },
        { uuid: jobId, isDiscretionary: true },
      ]);
    });

    it('has a cost for them only while an account is left', async () => {
      expect(await node.factory.estimateSpareCost()).toMatchObject({ maxFeePerGas: node.l1.cost.maxFeePerGas });
      node.accounts.forEach(account => (account.state = TxUtilsState.SENT));
      expect(await node.factory.estimateSpareCost()).toBeUndefined();
    });
  });

  describe('when they do not pay', () => {
    beforeEach(() => node.start({ accounts: 2 }));

    it.each([
      { how: 'says no', approve: () => Promise.resolve(undefined) },
      { how: 'fails', approve: () => Promise.reject(new Error('No prices')) },
    ])('sends nothing if the check $how, and keeps the proof in case that changes', async ({ approve }) => {
      await node.addCheckpoints(1, 2);
      const check = jest.fn(approve);
      const { jobId, release } = await node.request(EPOCH, 2, check);
      await retryFastUntil(() => check.mock.calls.length > 0, 'the check');
      await node.settle();

      expect(node.l1.sent).toEqual([]);
      expect(node.stateOf(jobId)).toBe('publishing-proof');
      release();
      expect(node.stateOf(jobId)).toBe('cancelled');
    });

    it('sends nothing if the check takes too long', async () => {
      await node.addCheckpoints(1, 2);
      const answer = promiseWithResolvers<ProofCostApproval>();
      const check = jest.fn(() => answer.promise);
      await node.request(EPOCH, 2, check);
      await retryFastUntil(() => node.l1.refusals === 1, 'the check to time out');
      answer.resolve({ minimumNew: 1 });
      await node.settle();
      expect(node.l1.sent).toEqual([]);
    }, 20_000);

    it('stops proving once released, and gives up its proving jobs', async () => {
      node.holdProofs = true;
      await node.addCheckpoints(1, 2);
      const { jobId, release } = await node.request(EPOCH, 2);
      await retryFastUntil(() => node.trees.length === 1, 'the proof to start');
      release();
      await retryFastUntil(() => node.trees[0].aborted !== undefined, 'the proof to stop');

      expect(node.trees[0].aborted).toBe(true);
      expect(node.stateOf(jobId)).toBe('cancelled');
      expect(await node.request(EPOCH, 2)).toHaveProperty('jobId');
    });

    it('cancels what it sent once released', async () => {
      node.l1.holdBlocks = true;
      await node.addCheckpoints(1, 2);
      const { release } = await node.request(EPOCH, 2);
      await retryFastUntil(() => node.l1.sent.length === 1, 'the proof to be sent');
      release();
      await retryFastUntil(() => node.l1.refusals === 1, 'the transaction to be given up');
      expect(node.l1.proven).toBe(0);
    });

    it('signs nothing after it starts to stop', async () => {
      await node.addCheckpoints(1, 2);
      const answer = promiseWithResolvers<ProofCostApproval>();
      const check = jest.fn(() => answer.promise);
      await node.request(EPOCH, 2, check);
      await retryFastUntil(() => check.mock.calls.length === 1, 'the check');
      const stopping = node.publishing.stop();
      answer.resolve({ minimumNew: 1 });
      await stopping;
      expect(node.l1.sent).toEqual([]);
    });
  });

  describe('next to a mandatory proof', () => {
    it('does not replace a shorter one that an operator asked for', async () => {
      await node.start({ accounts: 2 });
      await node.addCheckpoints(1, 2);
      node.holdProofs = true;
      const mandatory = await node.sessions.startProof(EPOCH);
      await node.addCheckpoints(3, 4);
      const discretionary = await node.request(EPOCH, 3);
      await retryFastUntil(() => node.trees.length === 2, 'both proofs to start');
      node.finishProofs();

      await node.waitForState(mandatory, 'completed');
      await node.waitForState(discretionary.jobId, 'completed');
      expect(node.l1.sent.map(({ to, isDiscretionary }) => [to, isDiscretionary])).toEqual([
        [2, false],
        [3, true],
      ]);
    });

    it.each([
      { how: 'refused', approve: () => Promise.resolve(undefined) },
      { how: 'waiting for its check', approve: () => new Promise<undefined>(() => {}) },
    ])('does not hold it back while it is $how', async ({ approve }) => {
      await node.start({ accounts: 2 });
      await node.addCheckpoints(1, 3);
      const check = jest.fn(approve);
      await node.request(EPOCH, 3, check);
      await retryFastUntil(() => check.mock.calls.length === 1, 'the check');
      await node.addCheckpoints(4, 4);

      await node.waitForState(await node.sessions.startProof(EPOCH), 'completed');
      expect(node.l1.sent.map(({ to }) => to)).toEqual([4]);
    });

    it('does not hold back the proofs of its epoch nor of the next one while its transaction is pending', async () => {
      await node.start({ accounts: 2 });
      node.l1.holdBlocks = true;
      await node.addCheckpoints(1, 2);
      await node.request(EPOCH, 2);
      await retryFastUntil(() => node.l1.sent.length === 1, 'the discretionary proof to be sent');
      node.l1.holdBlocks = false;
      await node.addCheckpoints(3, 8);

      const full = await node.completeEpoch(EPOCH);
      const next = await node.completeEpoch(NEXT_EPOCH);
      await node.waitForState(full, 'completed');
      await node.waitForState(next, 'completed');
      const [first, ...others] = node.l1.sent;
      expect(others.map(({ to }) => to)).toEqual([4, 8]);
      expect(others.map(({ account }) => account)).not.toContain(first.account);
    });

    it('does not fail it when it fails', async () => {
      await node.start({ accounts: 2 });
      await node.addCheckpoints(1, 3);
      node.l1.failDiscretionary = true;
      const discretionary = await node.request(EPOCH, 3);
      await retryFastUntil(() => node.stateOf(discretionary.jobId) === 'failed', 'the discretionary proof to fail');
      await node.waitForState(await node.sessions.startProof(EPOCH), 'completed');
      expect(node.l1.proven).toBe(3);
    });

    it('leaves the only account to it', async () => {
      await node.start({ accounts: 1 });
      await node.addCheckpoints(1, 4);
      await node.request(EPOCH, 2);
      await node.waitForState(await node.completeEpoch(EPOCH), 'completed');
      expect(node.l1.sent.map(({ isDiscretionary }) => isDiscretionary)).toEqual([false]);
      expect(await node.factory.estimateSpareCost()).toBeUndefined();
    });

    it('leaves the only account that can pay to it', async () => {
      await node.start({ accounts: 2 });
      node.accounts[0].balance = 0n;
      await node.addCheckpoints(1, 4);
      await node.request(EPOCH, 2);
      await node.waitForState(await node.completeEpoch(EPOCH), 'completed');
      expect(node.l1.sent.map(({ isDiscretionary }) => isDiscretionary)).toEqual([false]);
    });

    it('gives its account back if the other one stops working', async () => {
      await node.start({ accounts: 2 });
      node.l1.holdBlocks = true;
      await node.addCheckpoints(1, 4);
      await node.request(EPOCH, 2);
      await retryFastUntil(() => node.l1.sent.length === 1, 'the discretionary proof to be sent');
      node.l1.holdBlocks = false;
      const other = node.accounts.find(({ state }) => state === TxUtilsState.IDLE)!;
      other.state = TxUtilsState.NOT_MINED;

      await node.waitForState(await node.completeEpoch(EPOCH), 'completed');
      expect(node.l1.sent.map(({ to }) => to)).toEqual([2, 4]);
    });

    it.each([1, 2, 3])('can use every account during read %i of the fees for a discretionary one', async held => {
      await node.start({ accounts: 2 });
      const fees = promiseWithResolvers<FeesPerGas>();
      let reads = 0;
      for (const { utils } of node.accounts) {
        jest.mocked(utils.getFeesPerGas).mockImplementation(() => {
          return ++reads === held ? fees.promise : Promise.resolve({ maxFeePerGas: 7n, maxPriorityFeePerGas: 1n });
        });
      }
      const estimate = node.factory.estimateSpareCost();
      await retryFastUntil(() => reads === held, 'the read');
      for (const account of node.accounts) {
        node.accounts.forEach(other => (other.balance = other === account ? 10n ** 18n : 0n));
        await expect(node.factory.create({ requireAffordableSubmission: true })).resolves.toBeDefined();
      }
      fees.resolve({ maxFeePerGas: 7n, maxPriorityFeePerGas: 1n });
      await estimate;
    });

    it('takes no session that it could need, and is not counted among its sessions', async () => {
      await node.start({ accounts: 2, maxPendingJobs: 2 });
      node.holdProofs = true;
      await node.addCheckpoints(1, 8);
      const first = await node.sessions.requestDiscretionaryProof(node.makeRequest(EPOCH, 2));
      const second = await node.sessions.requestDiscretionaryProof(node.makeRequest(NEXT_EPOCH, 6));
      expect([first, second]).toEqual([
        expect.objectContaining({ jobId: expect.anything() }),
        { refusal: 'unavailable' },
      ]);

      await node.sessions.startProof(EPOCH);
      await node.sessions.startProof(NEXT_EPOCH);
      expect(node.sessions.getJobs()).toHaveLength(3);
    });
  });

  describe('over the same checkpoints as a mandatory proof', () => {
    beforeEach(() => node.start({ accounts: 2 }));

    it.each(['a proof that an operator asks for', 'the proof of the epoch'])('gives way to %s', async what => {
      node.holdProofs = true;
      await node.addCheckpoints(1, 4);
      const discretionary = await node.request(EPOCH, 4, () => Promise.resolve(undefined));
      await retryFastUntil(() => node.trees.length === 1, 'the discretionary proof to start');
      const mandatory = what.includes('operator')
        ? await node.sessions.startProof(EPOCH)
        : await node.completeEpoch(EPOCH);
      await retryFastUntil(() => node.trees.length === 2, 'the mandatory proof to start');

      expect(node.stateOf(discretionary.jobId)).toBe('cancelled');
      // The proving jobs of both are the same ones, so they must go on.
      expect(node.trees[0].aborted).toBe(false);
      expect(isSpareCapacitySlot(node.trees[1].prioritySlot)).toBe(false);

      discretionary.release();
      node.finishProofs();
      await node.waitForState(mandatory, 'completed');
      expect(node.l1.sent.map(({ to, isDiscretionary }) => [to, isDiscretionary])).toEqual([[4, false]]);
    });

    it.each(['a proof that an operator asks for', 'the proof of the epoch'])(
      'does not fail %s if its own transaction lands right before',
      async what => {
        node.l1.holdBlocks = true;
        node.l1.landsFirst = true;
        await node.addCheckpoints(1, 4);
        await node.request(EPOCH, 4);
        await retryFastUntil(() => node.l1.sent.length === 1, 'the discretionary proof to be sent');
        const mandatory = what.includes('operator')
          ? await node.sessions.startProof(EPOCH)
          : await node.completeEpoch(EPOCH);
        await node.waitForState(mandatory, 'completed');
        expect(node.l1.proven).toBe(4);
      },
    );

    it('does not keep an operator from asking for it once its cost was refused', async () => {
      await node.addCheckpoints(1, 3);
      const check = jest.fn(() => Promise.resolve(undefined));
      const discretionary = await node.request(EPOCH, 3, check);
      await retryFastUntil(() => check.mock.calls.length === 1, 'the check');

      const mandatory = await node.sessions.startProof(EPOCH);
      expect(mandatory).not.toEqual(discretionary.jobId);
      await node.waitForState(mandatory, 'completed');
      await retryFastUntil(() => node.stateOf(discretionary.jobId) === 'superseded', 'the other one to end');
      expect(node.l1.sent.map(({ isDiscretionary }) => isDiscretionary)).toEqual([false]);
    });

    it.each([2, 3])('is refused up to checkpoint %i if a mandatory one covers it', async toCheckpoint => {
      node.holdProofs = true;
      await node.addCheckpoints(1, 3);
      await node.sessions.startProof(EPOCH);
      expect(await node.sessions.requestDiscretionaryProof(node.makeRequest(EPOCH, toCheckpoint))).toEqual({
        refusal: 'covered',
      });
    });
  });

  it('does not take the place of the proof of the epoch once it is on L1', async () => {
    await node.start({ accounts: 2 });
    await node.addCheckpoints(1, 4);
    await node.waitForState((await node.request(EPOCH, 4)).jobId, 'completed');
    await node.waitForState(await node.completeEpoch(EPOCH), 'completed');
    expect(node.l1.sent.map(({ to, isDiscretionary }) => [to, isDiscretionary])).toEqual([
      [4, true],
      [4, false],
    ]);
  });

  it('ends when a reorg changes its checkpoints, while the mandatory one starts again over the new ones', async () => {
    await node.start({ accounts: 2 });
    node.holdProofs = true;
    await node.addCheckpoints(1, 2);
    const discretionary = await node.request(EPOCH, 1);
    await node.sessions.startProof(EPOCH);
    await retryFastUntil(() => node.trees.length === 2, 'both proofs to start');
    await node.replaceCheckpoints(1, 2);
    await retryFastUntil(() => node.trees.length === 3, 'the mandatory proof to start again');

    expect(node.stateOf(discretionary.jobId)).toBe('cancelled');
    node.finishProofs();
    await retryFastUntil(() => node.l1.proven === 2, 'the mandatory proof');
    expect(node.l1.sent.map(({ isDiscretionary }) => isDiscretionary)).toEqual([false]);
  });

  it('refuses what it cannot prove', async () => {
    await node.start({ accounts: 2 });
    node.holdProofs = true;
    await node.addCheckpoints(1, 3);
    const other = node.makeRequest(EPOCH, 2);
    const wrongRoot = { ...other, endArchiveRoot: node.makeRequest(EPOCH, 1).endArchiveRoot };
    expect(await node.sessions.requestDiscretionaryProof(wrongRoot)).toEqual({ refusal: 'checkpoints-not-ready' });
    expect(await node.sessions.requestDiscretionaryProof({ ...other, toCheckpoint: CheckpointNumber(4) })).toEqual({
      refusal: 'checkpoints-not-ready',
    });

    await node.request(EPOCH, 2);
    expect(await node.sessions.requestDiscretionaryProof(node.makeRequest(EPOCH, 2))).toEqual({ refusal: 'busy' });
  });

  describe('up to a checkpoint that L1 does not have', () => {
    const watchProposal: WatchProposal = () => ({
      start: () => {},
      stop: () => Promise.resolve(),
      refresh: () => Promise.resolve(undefined),
    });
    const refusal = { refusal: 'checkpoints-not-ready' };

    it('are refused without the option to go with its proposal', async () => {
      await node.start({ accounts: 2 });
      await node.addCheckpoints(1, 2);
      await node.addCheckpoints(3, 3, false);
      expect(await node.sessions.requestDiscretionaryProof(node.makeRequest(EPOCH, 3))).toEqual(refusal);
    });

    it('wait for it with the option, only if it is the last one', async () => {
      await node.start({ accounts: 2, watchProposal });
      await node.addCheckpoints(1, 2);
      await node.addCheckpoints(3, 4, false);
      expect(await node.sessions.requestDiscretionaryProof(node.makeRequest(EPOCH, 4))).toEqual(refusal);
      const { jobId } = await node.request(EPOCH, 3);
      await retryFastUntil(() => node.trees.length === 1, 'the proof');
      await node.settle();
      expect(node.l1.sent).toEqual([]);
      await node.landCheckpoint(3);
      await node.waitForState(jobId, 'completed');
      expect(node.l1.sent).toMatchObject([{ from: 1, to: 3, isDiscretionary: true }]);
    });
  });

  describe('when an epoch has several', () => {
    it('proves them at once, the shorter one before for the broker, and sends each one', async () => {
      await node.start({ accounts: 2 });
      node.holdProofs = true;
      await node.addCheckpoints(1, 4);
      const [shorter, longer] = [await node.request(EPOCH, 2), await node.request(EPOCH, 3)];
      await retryFastUntil(() => node.trees.length === 2, 'both proofs to start');
      const [first, second] = node.treesByPriority;
      expect(first.prioritySlot).toBeLessThan(second.prioritySlot);
      first.done.resolve();
      await node.waitForState(shorter.jobId, 'completed');
      second.done.resolve();
      await node.waitForState(longer.jobId, 'completed');
      expect(node.l1.sent.map(({ to }) => to)).toEqual([2, 3]);
    });

    describe('and all are ready', () => {
      /** Asks for the proofs of two checkpoints and of three, which end at the same time. */
      const makeReady = async (approveLonger?: DiscretionaryProofRequest['approveCost']) => {
        await node.start({ accounts: 2 });
        node.holdProofs = true;
        await node.addCheckpoints(1, 4);
        const [shorter, longer] = [await node.request(EPOCH, 2), await node.request(EPOCH, 3, approveLonger)];
        await retryFastUntil(() => node.trees.length === 2, 'both proofs to start');
        // The first drain sees both of them.
        const drain = promiseWithResolvers<BlockNumber>();
        node.l2BlockSource.getBlockNumber.mockReturnValueOnce(drain.promise);
        node.finishProofs();
        const isReady = ({ jobId }: { jobId: string }) => node.stateOf(jobId) === 'publishing-proof';
        await retryFastUntil(() => isReady(shorter) && isReady(longer), 'both proofs to be ready');
        drain.resolve(BlockNumber(0));
        return { shorter, longer };
      };

      it('only sends the longest one', async () => {
        const { shorter, longer } = await makeReady();
        await node.waitForState(longer.jobId, 'completed');
        await node.waitForState(shorter.jobId, 'superseded');
        expect(node.l1.sent.map(({ to }) => to)).toEqual([3]);
      });

      it('sends the shorter one at once if the longest one is refused, and the other one if it pays later', async () => {
        let pays = false;
        const { shorter, longer } = await makeReady(() => Promise.resolve(pays ? { minimumNew: 1 } : undefined));
        // Less than what a refused one waits.
        await withTimeout(node.waitForState(shorter.jobId, 'completed'), 5_000);
        expect(node.l1.sent.map(({ to }) => to)).toEqual([2]);
        pays = true;
        await retryFastUntil(() => node.stateOf(longer.jobId) === 'completed', 'the longer one', 20);
        expect(node.l1.sent.map(({ to }) => to)).toEqual([2, 3]);
      }, 30_000);
    });

    it('tells who asked for one that it was approved but not sent, so that a shorter one can be approved', async () => {
      const attempts = mock<PrivateAttemptsLike>({ offersAlone: true });
      attempts.getPending.mockReturnValue([]);
      attempts.findReplaceable.mockReturnValue([]);
      attempts.getFallback.mockReturnValue(undefined);
      attempts.canAttempt.mockResolvedValue(true);
      attempts.attempt.mockImplementation(async ({ submission }) => {
        const approval = await submission.discretionary!.approveCost(node.l1.cost);
        return approval && submission.toCheckpoint === 2
          ? { type: 'published' }
          : { type: 'not-sent', reason: 'there is no exit for it' };
      });
      await node.start({ accounts: 2, privateAttempts: attempts });
      await node.addCheckpoints(1, 4);
      let approvals = 0;
      let isLongerApproved = false;
      const approveLonger = () => {
        approvals++;
        isLongerApproved = true;
        return Promise.resolve({ minimumNew: 1 });
      };
      const onNotSent = () => (isLongerApproved = false);
      await node.sessions.requestDiscretionaryProof({ ...node.makeRequest(EPOCH, 3, approveLonger), onNotSent });
      await retryFastUntil(() => approvals > 0, 'the longer proof to be approved');
      const approveShorter = () => Promise.resolve(isLongerApproved ? undefined : { minimumNew: 1 });
      const shorter = await node.request(EPOCH, 2, approveShorter);
      await node.waitForState(shorter.jobId, 'completed');
    });

    it('stops one without the others', async () => {
      await node.start({ accounts: 2 });
      node.holdProofs = true;
      await node.addCheckpoints(1, 4);
      const [shorter, longer] = [await node.request(EPOCH, 2), await node.request(EPOCH, 3)];
      await retryFastUntil(() => node.trees.length === 2, 'both proofs to start');
      longer.release();
      const [first, second] = node.treesByPriority;
      await retryFastUntil(() => second.aborted !== undefined, 'the longer one to stop');
      expect(first.aborted).toBeUndefined();
      node.finishProofs();
      await node.waitForState(shorter.jobId, 'completed');
    });

    it('only stops the one with the checkpoints of a mandatory proof', async () => {
      await node.start({ accounts: 2 });
      node.holdProofs = true;
      await node.addCheckpoints(1, 3);
      const [shorter, longer] = [await node.request(EPOCH, 2), await node.request(EPOCH, 3)];
      await node.sessions.startProof(EPOCH);
      expect(node.stateOf(longer.jobId)).toBe('cancelled');
      node.finishProofs();
      await retryFastUntil(() => node.stateOf(shorter.jobId) !== 'awaiting-root', 'the shorter one to end');
      expect(node.stateOf(shorter.jobId)).not.toBe('cancelled');
    });

    it('goes on with the ones whose checkpoints a reorg does not change', async () => {
      await node.start({ accounts: 2 });
      node.holdProofs = true;
      await node.addCheckpoints(1, 3);
      const [shorter, longer] = [await node.request(EPOCH, 2), await node.request(EPOCH, 3)];
      await node.replaceCheckpoints(3, 3);
      expect(node.stateOf(longer.jobId)).toBe('cancelled');
      const again = await node.request(EPOCH, 3);
      node.finishProofs();
      await node.waitForState(again.jobId, 'completed');
      expect(['completed', 'superseded']).toContain(node.stateOf(shorter.jobId));
    });

    it('leaves room for one more session, whatever their number', async () => {
      await node.start({ accounts: 2, maxPendingJobs: 3 });
      node.holdProofs = true;
      await node.addCheckpoints(1, 4);
      await node.request(EPOCH, 1);
      await node.request(EPOCH, 2);
      const third = () => node.sessions.requestDiscretionaryProof(node.makeRequest(EPOCH, 3));
      await expect(third()).resolves.toEqual({ refusal: 'unavailable' });
      await expect(node.sessions.startProof(EPOCH)).resolves.toBeDefined();
    });

    it('does not count the ones that had their only attempt, and tells which ones they are', async () => {
      const attempts = new MissedAttempts();
      await node.start({ accounts: 2, maxPendingJobs: 3, privateAttempts: attempts.attempts });
      await node.addCheckpoints(1, 4);
      const isHeld = (id: string) => node.sessions.getJobs().find(({ uuid }) => uuid === id)?.isHeld;
      for (const length of [1, 2]) {
        const { jobId } = await node.request(EPOCH, length);
        await retryFastUntil(() => isHeld(jobId), 'the proof to be held');
      }
      await expect(node.sessions.requestDiscretionaryProof(node.makeRequest(EPOCH, 2))).resolves.toEqual({
        refusal: 'busy',
      });
      const longer = await node.request(EPOCH, 3);
      await retryFastUntil(() => isHeld(longer.jobId), 'the longer proof to be held too');
      expect(attempts.lengths).toContain(3);
      expect(node.l1.sent).toEqual([]);
    });
  });
});

/** Private attempts that nobody mines, and that can still be mined afterwards. */
class MissedAttempts {
  private readonly pending: PrivateProofAttempt[] = [];
  public readonly attempts = mock<PrivateAttemptsLike>();

  constructor() {
    this.attempts.canAttempt.mockImplementation(({ toCheckpoint }) =>
      Promise.resolve(!this.lengths.includes(toCheckpoint)),
    );
    this.attempts.getPending.mockImplementation(() => this.pending);
    this.attempts.findReplaceable.mockImplementation(({ toCheckpoint }) =>
      this.lengths.every(length => length < toCheckpoint) ? this.pending : undefined,
    );
    this.attempts.getFallback.mockImplementation(({ toCheckpoint }) =>
      this.lengths.includes(toCheckpoint) ? 'hold' : undefined,
    );
    this.attempts.attempt.mockImplementation(({ submission, endBlock, publisher: { l1TxUtils } }) => {
      const { epochNumber: epoch, toCheckpoint } = submission;
      const feesPerGas = { maxFeePerGas: 7n, maxPriorityFeePerGas: 1n };
      this.pending.push({
        id: `attempt-${toCheckpoint}`,
        l1ChainId: 1,
        rollup: EthAddress.random(),
        obligation: `epoch:${epoch}:until:${toCheckpoint}`,
        epoch,
        isDiscretionary: true,
        fallback: 'hold',
        toCheckpoint,
        endBlock,
        sender: l1TxUtils.getSenderAddress(),
        nonce: 0,
        hash: '0x01',
        ...feesPerGas,
        targetBlockNumber: 1n,
        deadlineMs: Number.MAX_SAFE_INTEGER,
      });
      jest.mocked(l1TxUtils.getPrivateTransaction).mockReturnValue({ nonce: 0, feesPerGas });
      return Promise.resolve({ type: 'missed', reason: 'not-included' });
    });
  }

  public get lengths(): CheckpointNumber[] {
    return this.pending.map(({ toCheckpoint }) => toCheckpoint);
  }
}

/** A top tree that proves nothing, and tells how it was used. */
type FakeTree = { prioritySlot: SlotNumber; aborted?: boolean; done: PromiseWithResolvers<void> };

/** An L1 account whose state the test can change. */
class FakeAccount {
  public state = TxUtilsState.IDLE;
  public balance = 10n ** 18n;
  public readonly address = EthAddress.random();
  public readonly utils: L1TxUtils;

  constructor(fees: FeesPerGas) {
    const utils = mock<L1TxUtils>();
    Object.defineProperty(utils, 'state', { get: () => this.state });
    utils.getSenderAddress.mockReturnValue(this.address);
    utils.getSenderBalance.mockImplementation(() => Promise.resolve(this.balance));
    utils.getFeesPerGas.mockResolvedValue(fees);
    utils.isBackedOffForInsufficientFunds.mockReturnValue(false);
    utils.hasActiveInsufficientFundsBackoff.mockReturnValue(false);
    this.utils = utils;
  }
}

/** The rollup as the publishers see it. */
class FakeL1 {
  public proven = 0;
  public readonly sent: { from: number; to: number; isDiscretionary: boolean; account: EthAddress }[] = [];
  /** Times that a discretionary proof was not signed, or was given up after sending it. */
  public refusals = 0;
  /** Whether transactions stay pending until they are given up. */
  public holdBlocks = false;
  public failDiscretionary = false;
  /** Whether a pending discretionary proof lands right before a mandatory one, which then reverts if it is the same. */
  public landsFirst = false;
  private pending: number | undefined;
  private landed: number | undefined;
  public readonly cost: ProofSubmissionCost = { gasLimit: 100n, maxFeePerGas: 7n, recordsProof: false };
  public onProven: () => void = () => {};

  public makePublisher(account: FakeAccount): PublisherLike {
    return {
      l1TxUtils: account.utils,
      prepareEpochProof: () => Promise.reject(new Error('No private attempts')),
      finishPreparedEpochProof: () => Promise.reject(new Error('No private attempts')),
      analyzeEpochProofSubmission: () => Promise.resolve(),
      submitEpochProof: async ({ fromCheckpoint, toCheckpoint, discretionary }) => {
        if (discretionary && this.failDiscretionary) {
          return 'failed';
        }
        if (discretionary && !(await discretionary.approveCost(this.cost))) {
          this.refusals++;
          throw new L1TxNotApprovedError(false);
        }
        if (!discretionary && this.landed === toCheckpoint) {
          return 'already-submitted';
        }
        account.state = TxUtilsState.SENT;
        const isDiscretionary = discretionary !== undefined;
        this.sent.push({ from: fromCheckpoint, to: toCheckpoint, isDiscretionary, account: account.address });
        if (!discretionary && this.landsFirst && this.pending === toCheckpoint) {
          this.proven = this.landed = toCheckpoint;
          account.state = TxUtilsState.MINED;
          return 'failed';
        }
        if (this.holdBlocks && discretionary) {
          this.pending = toCheckpoint;
          await retryFastUntil(() => discretionary.isAbandoned(), 'the proof to be given up', 60);
          this.refusals++;
          account.state = TxUtilsState.MINED;
          throw new L1TxNotApprovedError(true);
        }
        account.state = TxUtilsState.MINED;
        this.proven = Math.max(this.proven, toCheckpoint);
        this.onProven();
        return 'published';
      },
    };
  }
}

/** Builds the publishers of the test over the accounts that the real factory chooses. */
class TestPublisherFactory extends ProverPublisherFactory {
  constructor(
    private readonly accounts: FakeAccount[],
    private readonly l1: FakeL1,
  ) {
    super({} as ConstructorParameters<typeof ProverPublisherFactory>[0], {
      rollupContract: mock<RollupContract>(),
      publisherManager: new PublisherManager(
        accounts.map(({ utils }) => utils),
        {},
      ),
    });
  }

  protected override createWith(l1Publisher: L1TxUtils): ProverNodePublisher {
    const account = this.accounts.find(({ utils }) => utils === l1Publisher)!;
    return mock<ProverNodePublisher>(this.l1.makePublisher(account));
  }
}

class TestNode {
  public readonly l1 = new FakeL1();
  public readonly trees: FakeTree[] = [];
  /** Whether the proofs wait for `finishProofs`. */
  public holdProofs = false;
  public accounts: FakeAccount[] = [];
  public factory!: TestPublisherFactory;
  public publishing!: ProofPublishingService;
  public sessions!: SessionManager;

  private readonly states = new Map<string, EpochProvingJobState>();
  private readonly checkpoints = new Map<number, Checkpoint>();
  private readonly completeEpochs = new Set<EpochNumber>();
  public readonly l2BlockSource = mock<L2BlockSource>();
  private store!: CheckpointStore;

  public start({
    accounts,
    maxPendingJobs = 0,
    privateAttempts,
    watchProposal,
  }: {
    accounts: number;
    maxPendingJobs?: number;
    privateAttempts?: PrivateAttemptsLike;
    watchProposal?: WatchProposal;
  }): Promise<void> {
    const constants = {
      ...EmptyL1RollupConstants,
      epochDuration: SLOTS_PER_EPOCH,
      proofSubmissionEpochs: 100,
      l1GenesisTime: BigInt(CLOCK_START_MS / 1000),
    };
    const dateProvider = new ManualDateProvider(CLOCK_START_MS);
    this.l2BlockSource.getL1Constants.mockResolvedValue(constants);
    this.l2BlockSource.isEpochComplete.mockImplementation(epoch => Promise.resolve(this.completeEpochs.has(epoch)));
    this.l2BlockSource.getBlockNumber.mockImplementation(() => Promise.resolve(BlockNumber(this.l1.proven)));
    this.l2BlockSource.getCheckpoint.mockResolvedValue(undefined);
    this.l2BlockSource.getCheckpoints.mockImplementation(query =>
      Promise.resolve(
        [...this.checkpoints.values()]
          .filter(c => 'epoch' in query && Math.floor(c.header.slotNumber / SLOTS_PER_EPOCH) === query.epoch)
          .map(c => new PublishedCheckpoint(c, L1PublishedData.random(), [], NO_ATTESTATIONS)),
      ),
    );

    const telemetry = getTelemetryClient();
    this.accounts = times(accounts, () => new FakeAccount({ maxFeePerGas: 7n, maxPriorityFeePerGas: 1n }));
    this.factory = new TestPublisherFactory(this.accounts, this.l1);
    this.publishing = new ProofPublishingService({
      publisherFactory: this.factory,
      l2BlockSource: this.l2BlockSource,
      dateProvider,
      config: { skipSubmitProof: false },
      privateAttempts,
    });
    this.l1.onProven = () => this.publishing.onChainProven(BlockNumber(this.l1.proven));
    this.store = new CheckpointStore(
      this.l2BlockSource,
      mock<Omit<CheckpointProverDeps, 'log'>>(),
      undefined,
      args => new StubCheckpointProver(args),
    );
    const proofStatus = mock<EpochProofStatus>();
    proofStatus.isBlockProven.mockImplementation(block => Promise.resolve(block <= this.l1.proven));
    proofStatus.getNextUnprovenEpoch.mockResolvedValue(undefined);
    proofStatus.readOwnFullEpochProof.mockResolvedValue(false);
    this.sessions = new SessionManager({
      checkpointStore: this.store,
      l2BlockSource: this.l2BlockSource,
      proverFactory: this.makeProverFactory(),
      proverId: EthAddress.random(),
      proofStatus,
      publishingService: this.publishing,
      metrics: new ProverNodeJobMetrics(telemetry.getMeter('test'), telemetry.getTracer('test')),
      dateProvider,
      config: { maxPendingJobs, tickIntervalMs: 60_000, finalizationDelayMs: undefined },
      onJobEvent: ({ job }) => this.states.set(job.uuid, job.status),
      watchProposal,
    });
    return Promise.resolve();
  }

  public async stop(): Promise<void> {
    await this.sessions.stop();
    await this.publishing.stop();
  }

  /** Lands the checkpoints on L1, one per slot from the first slot of epoch 1. */
  public async addCheckpoints(from: number, to: number, isOnL1 = true): Promise<void> {
    for (let number = from; number <= to; number++) {
      const checkpoint = await Checkpoint.random(CheckpointNumber(number), {
        startBlockNumber: number,
        slotNumber: SlotNumber(SLOTS_PER_EPOCH + number - 1),
      });
      this.checkpoints.set(number, checkpoint);
      await this.store.addOrUpdate(checkpoint, mock<RegisterCheckpointData>({ confirmedOnL1: isOnL1 }));
    }
  }

  public async landCheckpoint(number: number): Promise<void> {
    const prover = await this.store.addOrUpdate(this.checkpoints.get(number)!, mock());
    prover.markConfirmed(NO_ATTESTATIONS);
  }

  public async replaceCheckpoints(from: number, to: number): Promise<void> {
    this.store.cancelAndRemoveAboveBlock(BlockNumber(from - 1));
    await this.addCheckpoints(from, to);
    await this.sessions.onPrune([EPOCH]);
  }

  /** Ends an epoch, and returns the job that proves it whole. */
  public async completeEpoch(epoch: EpochNumber): Promise<string> {
    this.completeEpochs.add(epoch);
    await this.sessions.onCheckpointAdded(epoch);
    if (!this.sessions.getFullSession(epoch)) {
      // The proven tip covers the epoch, so only the tick opens its session.
      await this.sessions.onTick();
    }
    return this.sessions.getFullSession(epoch)!.getId();
  }

  public makeRequest(
    epochNumber: EpochNumber,
    toCheckpoint: number,
    approveCost: DiscretionaryProofRequest['approveCost'] = () => Promise.resolve({ minimumNew: 1 }),
  ) {
    const endArchiveRoot = this.checkpoints.get(toCheckpoint)!.archive.root;
    return { epochNumber, toCheckpoint: CheckpointNumber(toCheckpoint), endArchiveRoot, approveCost };
  }

  public async request(
    epoch: EpochNumber,
    toCheckpoint: number,
    approveCost?: DiscretionaryProofRequest['approveCost'],
  ): Promise<{ jobId: string; release: () => void }> {
    const request = this.makeRequest(epoch, toCheckpoint);
    const result = await this.sessions.requestDiscretionaryProof({ ...request, ...(approveCost && { approveCost }) });
    if ('refusal' in result) {
      throw new Error(`Refused: ${result.refusal}`);
    }
    return result;
  }

  /** The trees can start in another order than the one in which they were asked for. */
  public get treesByPriority(): FakeTree[] {
    return [...this.trees].sort((a, b) => a.prioritySlot - b.prioritySlot);
  }

  public finishProofs(): void {
    this.holdProofs = false;
    this.trees.forEach(({ done }) => done.resolve());
  }

  public stateOf(jobId: string): EpochProvingJobState | undefined {
    return this.states.get(jobId);
  }

  public async waitForState(jobId: string, state: EpochProvingJobState): Promise<void> {
    await retryFastUntil(() => this.stateOf(jobId) === state, `job to be ${state}`);
  }

  /** Lets everything that is already on its way happen. */
  public async settle(): Promise<void> {
    this.publishing.onChainProven(BlockNumber(this.l1.proven));
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  private makeProverFactory(): EpochProverFactory {
    const factory = mock<EpochProverFactory>();
    factory.createTopTreeOrchestrator.mockImplementation(() => {
      const orchestrator = mock<TopTreeOrchestrator>();
      let tree: FakeTree | undefined;
      orchestrator.prove.mockImplementation(async (_epoch, _count, _challenges, _data, prioritySlot) => {
        tree = { prioritySlot: prioritySlot!, done: promiseWithResolvers<void>() };
        this.trees.push(tree);
        if (this.holdProofs) {
          await tree.done.promise;
        }
        return { publicInputs: RootRollupPublicInputs.random(), proof: Proof.empty(), batchedBlobInputs: mock() };
      });
      orchestrator.cancel.mockImplementation(({ abortJobs }) => {
        if (tree) {
          tree.aborted = abortJobs;
        }
      });
      orchestrator.stop.mockResolvedValue(undefined);
      return orchestrator;
    });
    return factory;
  }
}

const NO_ATTESTATIONS = CommitteeAttestationsAndSigners.packAttestations([]);
