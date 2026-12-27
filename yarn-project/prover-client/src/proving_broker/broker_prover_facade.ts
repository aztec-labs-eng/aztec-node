import type {
  AVM_V2_PROOF_LENGTH_IN_FIELDS,
  NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
  RECURSIVE_PROOF_LENGTH,
} from '@aztec-labs/constants';
import { asyncPool } from '@aztec-labs/foundation/async-pool';
import { EpochNumber, type SlotNumber } from '@aztec-labs/foundation/branded-types';
import { chunk, compactArray } from '@aztec-labs/foundation/collection';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { type PromiseWithResolvers, RunningPromise, promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { NoRetryError, retry } from '@aztec-labs/foundation/retry';
import { truncate } from '@aztec-labs/foundation/string';
import type { AvmCircuitInputs } from '@aztec-labs/stdlib/avm';
import {
  type ProofUri,
  type ProvingJobId,
  type ProvingJobInputsMap,
  type ProvingJobProducer,
  type ProvingJobResultsMap,
  type ProvingJobStatus,
  type PublicInputsAndRecursiveProof,
  SPARE_CAPACITY_SLOT,
  type ServerCircuitProver,
  makeProvingJobId,
} from '@aztec-labs/stdlib/interfaces/server';
import type { InboxParityPrivateInputs, ParityPublicInputs } from '@aztec-labs/stdlib/parity';
import { ProvingRequestType, RecursiveProof } from '@aztec-labs/stdlib/proofs';
import type {
  BlockMergeRollupPrivateInputs,
  BlockRollupPublicInputs,
  BlockRootNoTxsRollupPrivateInputs,
  BlockRootRollupPrivateInputs,
  BlockRootSingleTxRollupPrivateInputs,
  CheckpointMergeRollupPrivateInputs,
  CheckpointPaddingRollupPrivateInputs,
  CheckpointRollupPublicInputs,
  CheckpointRootRollupPrivateInputs,
  CheckpointRootSingleBlockRollupPrivateInputs,
  PrivateTxBaseRollupPrivateInputs,
  PublicChonkVerifierPrivateInputs,
  PublicChonkVerifierPublicInputs,
  PublicTxBaseRollupPrivateInputs,
  RootRollupPrivateInputs,
  RootRollupPublicInputs,
  TxMergeRollupPrivateInputs,
  TxRollupPublicInputs,
} from '@aztec-labs/stdlib/rollup';
import { createHash } from 'node:crypto';

import { InlineProofStore, type ProofStore } from './proof_store/index.js';

// Perform a snapshot sync every 30 seconds
const SNAPSHOT_SYNC_INTERVAL_MS = 30_000;

const MAX_CONCURRENT_JOB_SETTLED_REQUESTS = 10;
const SNAPSHOT_SYNC_CHECK_MAX_REQUEST_SIZE = 1000;

/** Waits between the first tries to raise the priority of a job, and between all the others. */
const RAISE_BACKOFF_S = [1, 1, 2];
const RAISE_INTERVAL_S = 5;

type ProvingJob = {
  id: ProvingJobId;
  inputsUri?: ProofUri;
  type: ProvingRequestType;
  deferred: PromiseWithResolvers<any>;
  abortFn: () => void;
  signal?: AbortSignal;
  prioritySlot?: SlotNumber;
  /** Whether the broker has it. */
  isAccepted?: boolean;
  /** Signals of the requests that need it before there is spare capacity, if its first one did not. */
  urgentSignals: (AbortSignal | undefined)[];
  /** Why its first request did not reach the broker, while another one that needs it sooner is still trying. */
  enqueueError?: unknown;
};

export class BrokerCircuitProverFacade implements ServerCircuitProver {
  private jobs: Map<ProvingJobId, ProvingJob> = new Map();
  private runningPromise?: RunningPromise;
  private timeOfLastSnapshotSync = Date.now();
  private jobsToRetrieve: Set<ProvingJobId> = new Set();
  private log: Logger;

  constructor(
    private broker: ProvingJobProducer,
    private proofStore: ProofStore = new InlineProofStore(),
    private failedProofStore?: ProofStore,
    private pollIntervalMs: number = 1000,
    bindings?: LoggerBindings,
  ) {
    this.log = createLogger('prover-client:broker-circuit-prover-facade', bindings);
  }

  /**
   * This is a critical section. This function can not be async since it writes
   * to the jobs map which acts as a mutex, ensuring a job is only ever created once.
   *
   * This could be called in a SerialQueue if it needs to become async.
   */
  private getOrCreateProvingJob<T extends ProvingRequestType>(
    id: ProvingJobId,
    type: T,
    signal?: AbortSignal,
    prioritySlot?: SlotNumber,
  ): { job: ProvingJob; isEnqueued: boolean } {
    // Check if there is already a promise for this job
    const existingJob = this.jobs.get(id);
    if (existingJob) {
      this.log.verbose(`Job already found in facade id=${id} type=${ProvingRequestType[type]}`, {
        provingJobId: id,
        provingJobType: ProvingRequestType[type],
      });
      return { job: existingJob, isEnqueued: true };
    }

    // Create a promise for this job id, regardless of whether it was enqueued at the broker
    // The running promise will monitor for the job to be completed and resolve it either way
    // We install an error handler to prevent unhandled rejections in the process before the
    // job promise is awaited by the caller (see #13166)
    const promise = promiseWithResolvers<ProvingJobResultsMap[T]>();
    promise.promise.catch(err =>
      this.log.error(`Job errored with '${err.message ?? err}' id=${id} type=${ProvingRequestType[type]}`, {
        provingJobId: id,
        provingJobType: ProvingRequestType[type],
      }),
    );
    const abortFn = () => {
      signal?.removeEventListener('abort', abortFn);
      void this.broker.cancelProvingJob(id).catch(err => this.log.warn(`Error cancelling job id=${id}`, err));
    };
    const job: ProvingJob = {
      id,
      type,
      deferred: promise,
      abortFn,
      signal,
      prioritySlot,
      urgentSignals: [],
    };

    this.jobs.set(id, job);
    return { job, isEnqueued: false };
  }

  private async enqueueJob<T extends ProvingRequestType>(
    id: ProvingJobId,
    type: T,
    inputs: ProvingJobInputsMap[T],
    epochNumber = EpochNumber.ZERO,
    signal?: AbortSignal,
    prioritySlot?: SlotNumber,
  ): Promise<ProvingJobResultsMap[T]> {
    const { job: job, isEnqueued } = this.getOrCreateProvingJob(id, type, signal, prioritySlot);
    if (isEnqueued) {
      // The job keeps the slot of its first request, see `ProvingJob.prioritySlot` of the broker interface.
      if (prioritySlot !== SPARE_CAPACITY_SLOT) {
        job.urgentSignals.push(signal);
        if (job.prioritySlot === SPARE_CAPACITY_SLOT) {
          job.prioritySlot = prioritySlot;
          // The job can end in the meantime.
          void this.prioritizeSpareCapacityJob(job, inputs, epochNumber);
        }
      }
      return job.deferred.promise;
    }

    try {
      const inputsUri = await this.proofStore.saveProofInput(id, type, inputs);
      // Only retain the inputs URI on the long-lived job when a failed-proof store is configured: it is
      // read solely by `backupFailedProofInputs` on failure. With the default `InlineProofStore` the URI
      // embeds the full circuit inputs, so retaining it for every in-flight job would pin those inputs in
      // memory until the job settles for no purpose when no failed-proof store exists. The broker still
      // receives the URI below regardless; this only governs what the facade holds onto.
      if (this.failedProofStore) {
        job.inputsUri = inputsUri;
      }

      // Send the job to the broker
      const jobStatus = await this.broker.enqueueProvingJob({ id, type, inputsUri, epochNumber, prioritySlot });
      job.isAccepted = true;

      const jobLogText = `id=${id} type=${ProvingRequestType[type]} epochNumber=${epochNumber}`;
      const jobLogData = {
        provingJobId: id,
        provingJobType: ProvingRequestType[type],
        epochNumber,
        inputsUri: truncate(inputsUri),
        status: jobStatus.status,
        numOutstandingJobs: this.jobs.size,
      };

      // If we are here then the job was successfully accepted by the broker
      // the returned status is for before any action was performed
      if (jobStatus.status === 'fulfilled' || jobStatus.status === 'rejected') {
        // Job was already completed by the broker
        // No need to notify the broker on aborted job
        this.log.verbose(`Job already completed when sent to broker ${jobLogText}`, jobLogData);

        // Job was not enqueued. It must be completed already, add to our set of already completed jobs
        this.jobsToRetrieve.add(id);
        // Retrieve it now rather than waiting for the next poll: a job served from earlier work is usually on the
        // critical path.
        if (this.runningPromise?.isRunning()) {
          void this.runningPromise.trigger().catch(err => this.log.warn('Failed to retrieve completed job', { err }));
        }
      } else {
        // notify the broker if job is aborted
        signal?.addEventListener('abort', job.abortFn);

        // Job added for the first time
        if (jobStatus.status === 'not-found') {
          this.log.verbose(`Job enqueued with broker ${jobLogText}`, jobLogData);
        } else {
          // Job was previously sent to the broker but is not completed
          this.log.verbose(`Job already in queue or in progress when sent to broker ${jobLogText}`, jobLogData);
        }
      }
    } catch (err) {
      if (job.prioritySlot !== prioritySlot && !job.isAccepted) {
        // A proof that cannot wait for spare capacity is asking for the same job, and must not fail with this one.
        job.enqueueError = err;
      } else if (!job.isAccepted) {
        this.jobs.delete(job.id);
        job.deferred.reject(err);
      }
    }

    return job.deferred.promise as Promise<ProvingJobResultsMap[T]>;
  }

  /**
   * Tells the broker that a job that was waiting for spare capacity is needed now, and keeps trying for as long as a
   * proof that cannot wait needs it. Otherwise that proof could wait for spare capacity until its deadline. Never
   * throws.
   */
  private async prioritizeSpareCapacityJob<T extends ProvingRequestType>(
    job: ProvingJob,
    inputs: ProvingJobInputsMap[T],
    epochNumber: EpochNumber,
  ): Promise<void> {
    const { id, type, prioritySlot } = job;
    let inputsUri: ProofUri | undefined;
    let tries = 0;
    const raise = async () => {
      // The broker never got the job if its first request failed, so nothing else can finish it.
      const isLost = job.enqueueError !== undefined && tries >= RAISE_BACKOFF_S.length + 1;
      if (this.jobs.get(id) !== job || isLost || !job.urgentSignals.some(signal => !signal?.aborted)) {
        throw new NoRetryError(`Job ${id} does not need a higher priority any more`);
      }
      tries++;
      inputsUri ??= await this.proofStore.saveProofInput(id, type, inputs);
      return await this.broker.enqueueProvingJob({ id, type, inputsUri, epochNumber, prioritySlot });
    };
    try {
      const { status } = await retry(raise, `raising the priority of job ${id}`, makeRaiseBackoff(), this.log);
      job.isAccepted = true;
      if (status === 'fulfilled' || status === 'rejected') {
        this.jobsToRetrieve.add(id);
      }
    } catch (err) {
      if (this.jobs.get(id) !== job) {
        return;
      }
      if (job.enqueueError !== undefined) {
        this.jobs.delete(id);
        job.deferred.reject(job.enqueueError);
        return;
      }
      job.prioritySlot = SPARE_CAPACITY_SLOT;
      job.urgentSignals = [];
      this.log.verbose(`Job id=${id} waits for spare capacity again, since no other proof needs it`, {
        provingJobId: id,
        err,
      });
    }
  }

  public start() {
    if (this.runningPromise) {
      throw new Error('BrokerCircuitProverFacade already started');
    }

    this.log.verbose('Starting BrokerCircuitProverFacade');

    this.runningPromise = new RunningPromise(() => this.monitorForCompletedJobs(), this.log, this.pollIntervalMs);
    this.runningPromise.start();
  }

  public async stop(): Promise<void> {
    if (!this.runningPromise) {
      throw new Error('BrokerCircuitProverFacade not started');
    }
    this.log.verbose('Stopping BrokerCircuitProverFacade');
    await this.runningPromise.stop();

    // Reject any outstanding promises as stopped
    for (const [_, v] of this.jobs) {
      v.deferred.reject(new Error('Broker facade stopped'));
    }
    this.jobs.clear();
  }

  private async updateCompletedJobs() {
    // Here we check for completed jobs. If everything works well (there are no service restarts etc) then all we need to do
    // to maintain correct job state is to check for incrementally completed jobs. i.e. call getCompletedJobs with an empty array
    // However, if there are any problems then we may lose sync with the broker's actual set of completed jobs.
    // In this case we need to perform a full snapshot sync. This involves sending all of our outstanding job Ids to the broker
    // and have the broker report on whether they are completed or not.
    // We perform an incremental sync on every call of this function with a full snapshot sync periodically.
    // This should keep us in sync without over-burdening the broker with snapshot sync requests

    const getAllCompletedJobs = async (ids: ProvingJobId[]) => {
      // In this function we take whatever set of snapshot ids and we ask the broker for completed job notifications
      // We collect all returned notifications and return them
      const allCompleted = new Set<ProvingJobId>();
      try {
        const batches = ids.length > 0 ? chunk(ids, SNAPSHOT_SYNC_CHECK_MAX_REQUEST_SIZE) : [[]];
        await asyncPool(1, batches, async batch => {
          const completed = await this.broker.getCompletedJobs(batch);
          completed.forEach(id => allCompleted.add(id));
        });
      } catch (err) {
        this.log.error(`Error thrown when requesting completed job notifications from the broker`, err);
      }
      return allCompleted;
    };

    const snapshotSyncIds: string[] = [];
    const currentTime = Date.now();
    const secondsSinceLastSnapshotSync = currentTime - this.timeOfLastSnapshotSync;
    if (secondsSinceLastSnapshotSync > SNAPSHOT_SYNC_INTERVAL_MS) {
      this.timeOfLastSnapshotSync = currentTime;
      snapshotSyncIds.push(...this.jobs.keys());
      this.log.trace(`Performing full snapshot sync of completed jobs with ${snapshotSyncIds.length} job(s)`);
      await this.forgetDroppedJobs();
    } else {
      this.log.trace(`Performing incremental sync of completed jobs`, { snapshotSyncIds });
    }

    // Now request the notifications from the broker
    const snapshotIdsLength = snapshotSyncIds.length;
    const completedJobs = await getAllCompletedJobs(snapshotSyncIds);

    // We now have an additional set of completed job notifications to add to our cached set giving us the full set of jobs that we have been told are ready
    // We filter this list to what we actually need, in case for any reason it is different and store in our cache
    const allJobsReady = [...completedJobs, ...this.jobsToRetrieve];
    this.jobsToRetrieve = new Set(allJobsReady.filter(id => this.jobs.has(id)));

    if (completedJobs.size > 0) {
      this.log.verbose(
        `Check for job completion notifications returned ${completedJobs.size} job(s), snapshot ids length: ${snapshotIdsLength}, num outstanding jobs: ${this.jobs.size}, total jobs ready: ${this.jobsToRetrieve.size}`,
      );
    } else {
      this.log.trace(
        `Check for job completion notifications returned 0 jobs, snapshot ids length: ${snapshotIdsLength}, num outstanding jobs: ${this.jobs.size}, total jobs ready: ${this.jobsToRetrieve.size}`,
      );
    }
  }

  /**
   * Ends the jobs that waited for spare capacity until the broker dropped them with the rest of their epoch. Nobody aborts
   * those jobs, and the broker does not tell when it drops one.
   */
  private async forgetDroppedJobs(): Promise<void> {
    const waiting = Array.from(this.jobs.values()).filter(
      job => job.isAccepted && job.prioritySlot === SPARE_CAPACITY_SLOT,
    );
    await asyncPool(MAX_CONCURRENT_JOB_SETTLED_REQUESTS, waiting, async job => {
      const answer = await this.broker.getProvingJobStatus(job.id).catch(() => undefined);
      // It can have been raised in the meantime.
      if (answer?.status === 'not-found' && job.prioritySlot === SPARE_CAPACITY_SLOT) {
        this.jobs.delete(job.id);
        job.deferred.reject(new Error('The broker dropped a job that waited for spare capacity'));
      }
    });
  }

  private async retrieveJobsThatShouldBeReady() {
    const convertJobResult = async <T extends ProvingRequestType>(
      result: ProvingJobStatus,
      jobType: ProvingRequestType,
    ): Promise<{
      success: boolean;
      reason?: string;
      result?: ProvingJobResultsMap[T];
    }> => {
      if (result.status === 'fulfilled') {
        const output = await this.proofStore.getProofOutput(result.value);
        if (output.type === jobType) {
          return { result: output.result as ProvingJobResultsMap[T], success: true };
        } else {
          return { success: false, reason: `Unexpected proof type: ${output.type}. Expected: ${jobType}` };
        }
      } else if (result.status === 'rejected') {
        return { success: false, reason: result.reason };
      } else if (result.status === 'aborted') {
        return { success: false, reason: 'Aborted' };
      } else {
        throw new Error(`Unexpected proving job status ${result.status}`);
      }
    };

    const processJob = async (job: ProvingJob) => {
      // First retrieve the settled job from the broker
      this.log.debug(`Received notification of completed job id=${job.id} type=${ProvingRequestType[job.type]}`);
      let settledResult;
      try {
        settledResult = await this.broker.getProvingJobStatus(job.id);
      } catch (err) {
        // If an error occurs retrieving the job result then just log it and move on.
        // We will try again on the next iteration
        this.log.error(
          `Error retrieving job result from broker job id=${job.id} type=${ProvingRequestType[job.type]}`,
          err,
        );
        return false;
      }

      // Then convert the result and resolve/reject the promise
      let result;
      try {
        result = await convertJobResult(settledResult, job.type);
      } catch (err) {
        // If an error occurs retrieving the job result then just log it and move on.
        // We will try again on the next iteration
        this.log.error(`Error processing job result job id=${job.id} type=${ProvingRequestType[job.type]}`, err);
        return false;
      }

      if (result.success) {
        this.log.verbose(`Resolved proving job id=${job.id} type=${ProvingRequestType[job.type]}`);
        job.deferred.resolve(result.result);
      } else {
        this.log.error(
          `Resolving proving job with error id=${job.id} type=${ProvingRequestType[job.type]}`,
          result.reason,
        );
        if (result.reason !== 'Aborted') {
          void this.backupFailedProofInputs(job);
        }
        job.deferred.reject(new Error(result.reason));
      }

      if (job.abortFn && job.signal) {
        job.signal?.removeEventListener('abort', job.abortFn);
      }

      // Job is now processed removed from our cache
      this.jobs.delete(job.id);
      this.jobsToRetrieve.delete(job.id);
      return true;
    };

    const toBeRetrieved = compactArray(Array.from(this.jobsToRetrieve.values()).map(id => this.jobs.get(id)!));
    const totalJobsToRetrieve = toBeRetrieved.length;
    const results = await asyncPool(MAX_CONCURRENT_JOB_SETTLED_REQUESTS, toBeRetrieved, job => processJob(job));
    const totalJobsRetrieved = results.filter(x => x).length;
    if (totalJobsToRetrieve > 0) {
      this.log.verbose(
        `Successfully retrieved ${totalJobsRetrieved} of ${totalJobsToRetrieve} jobs that should be ready, total ready jobs is now: ${this.jobsToRetrieve.size}`,
      );
    }
  }

  private async backupFailedProofInputs(job: ProvingJob) {
    try {
      if (!this.failedProofStore || !job.inputsUri) {
        return;
      }
      const inputs = await this.proofStore.getProofInput(job.inputsUri);
      const uri = await this.failedProofStore.saveProofInput(job.id, inputs.type, inputs.inputs);
      this.log.info(`Stored proof inputs for failed job id=${job.id} type=${ProvingRequestType[job.type]} at ${uri}`, {
        id: job.id,
        type: job.type,
        uri,
      });
    } catch (err) {
      this.log.error(
        `Error backing up proof inputs for failed job id=${job.id} type=${ProvingRequestType[job.type]}`,
        err,
      );
    }
  }

  private async monitorForCompletedJobs() {
    // Monitoring for completed jobs involves 2 stages.

    // 1. Update our list of completed jobs.
    // We poll the broker for any new job completion notifications and after filtering/deduplication add them to our cached
    // list of jobs that we have been told are ready.
    await this.updateCompletedJobs();

    // 2. Retrieve the jobs that should be ready.
    // We have a list of jobs that we have been told are ready, so we go ahead and ask for their results
    await this.retrieveJobsThatShouldBeReady();
  }

  public getAvmProof(
    inputs: AvmCircuitInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<RecursiveProof<typeof AVM_V2_PROOF_LENGTH_IN_FIELDS>> {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.PUBLIC_VM, inputs, epochNumber),
      ProvingRequestType.PUBLIC_VM,
      inputs,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getInboxParityProof(
    inputs: InboxParityPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<PublicInputsAndRecursiveProof<ParityPublicInputs, typeof RECURSIVE_PROOF_LENGTH>> {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.INBOX_PARITY, inputs, epochNumber),
      ProvingRequestType.INBOX_PARITY,
      inputs,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getTxMergeRollupProof(
    input: TxMergeRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<PublicInputsAndRecursiveProof<TxRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.TX_MERGE_ROLLUP, input, epochNumber),
      ProvingRequestType.TX_MERGE_ROLLUP,
      input,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getPublicChonkVerifierProof(
    inputs: PublicChonkVerifierPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<
    PublicInputsAndRecursiveProof<PublicChonkVerifierPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>
  > {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.PUBLIC_CHONK_VERIFIER, inputs, epochNumber),
      ProvingRequestType.PUBLIC_CHONK_VERIFIER,
      inputs,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getPrivateTxBaseRollupProof(
    baseRollupInput: PrivateTxBaseRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<PublicInputsAndRecursiveProof<TxRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.PRIVATE_TX_BASE_ROLLUP, baseRollupInput, epochNumber),
      ProvingRequestType.PRIVATE_TX_BASE_ROLLUP,
      baseRollupInput,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getPublicTxBaseRollupProof(
    inputs: PublicTxBaseRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<PublicInputsAndRecursiveProof<TxRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.PUBLIC_TX_BASE_ROLLUP, inputs, epochNumber),
      ProvingRequestType.PUBLIC_TX_BASE_ROLLUP,
      inputs,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getBlockRootNoTxsRollupProof(
    input: BlockRootNoTxsRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<PublicInputsAndRecursiveProof<BlockRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.BLOCK_ROOT_NO_TXS_ROLLUP, input, epochNumber),
      ProvingRequestType.BLOCK_ROOT_NO_TXS_ROLLUP,
      input,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getBlockRootRollupProof(
    input: BlockRootRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<PublicInputsAndRecursiveProof<BlockRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.BLOCK_ROOT_ROLLUP, input, epochNumber),
      ProvingRequestType.BLOCK_ROOT_ROLLUP,
      input,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getBlockRootSingleTxRollupProof(
    input: BlockRootSingleTxRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<PublicInputsAndRecursiveProof<BlockRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.BLOCK_ROOT_SINGLE_TX_ROLLUP, input, epochNumber),
      ProvingRequestType.BLOCK_ROOT_SINGLE_TX_ROLLUP,
      input,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getBlockMergeRollupProof(
    input: BlockMergeRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<PublicInputsAndRecursiveProof<BlockRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.BLOCK_MERGE_ROLLUP, input, epochNumber),
      ProvingRequestType.BLOCK_MERGE_ROLLUP,
      input,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getCheckpointRootRollupProof(
    input: CheckpointRootRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<
    PublicInputsAndRecursiveProof<CheckpointRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>
  > {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.CHECKPOINT_ROOT_ROLLUP, input, epochNumber),
      ProvingRequestType.CHECKPOINT_ROOT_ROLLUP,
      input,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getCheckpointRootSingleBlockRollupProof(
    input: CheckpointRootSingleBlockRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<
    PublicInputsAndRecursiveProof<CheckpointRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>
  > {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.CHECKPOINT_ROOT_SINGLE_BLOCK_ROLLUP, input, epochNumber),
      ProvingRequestType.CHECKPOINT_ROOT_SINGLE_BLOCK_ROLLUP,
      input,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getCheckpointPaddingRollupProof(
    input: CheckpointPaddingRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<
    PublicInputsAndRecursiveProof<CheckpointRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>
  > {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.CHECKPOINT_PADDING_ROLLUP, input, epochNumber),
      ProvingRequestType.CHECKPOINT_PADDING_ROLLUP,
      input,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getCheckpointMergeRollupProof(
    input: CheckpointMergeRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<
    PublicInputsAndRecursiveProof<CheckpointRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>
  > {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.CHECKPOINT_MERGE_ROLLUP, input, epochNumber),
      ProvingRequestType.CHECKPOINT_MERGE_ROLLUP,
      input,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  public getRootRollupProof(
    input: RootRollupPrivateInputs,
    signal?: AbortSignal,
    epochNumber?: EpochNumber,
    prioritySlot?: SlotNumber,
  ): Promise<PublicInputsAndRecursiveProof<RootRollupPublicInputs, typeof RECURSIVE_PROOF_LENGTH>> {
    return this.enqueueJob(
      this.generateId(ProvingRequestType.ROOT_ROLLUP, input, epochNumber),
      ProvingRequestType.ROOT_ROLLUP,
      input,
      epochNumber,
      signal,
      prioritySlot,
    );
  }

  private generateId(
    type: ProvingRequestType,
    inputs: { toBuffer(): Buffer },
    epochNumber = EpochNumber.ZERO,
  ): ProvingJobId {
    const inputsHash = createHash('sha256').update(inputs.toBuffer()).digest('hex');
    return makeProvingJobId(epochNumber, type, inputsHash);
  }
}

function* makeRaiseBackoff() {
  yield* RAISE_BACKOFF_S;
  while (true) {
    yield RAISE_INTERVAL_S;
  }
}
