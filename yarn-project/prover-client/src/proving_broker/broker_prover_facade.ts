import type {
  AVM_V2_PROOF_LENGTH_IN_FIELDS,
  NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
  RECURSIVE_PROOF_LENGTH,
} from '@aztec-labs/constants';
import { asyncPool } from '@aztec-labs/foundation/async-pool';
import { EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { chunk, compactArray } from '@aztec-labs/foundation/collection';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { type PromiseWithResolvers, RunningPromise, promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { InterruptibleSleep } from '@aztec-labs/foundation/sleep';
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
  type ServerCircuitProver,
  isSpareCapacitySlot,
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

/** Waits between the first tries to change the priority of a job or to cancel it, and between all the others. */
const RETRY_BACKOFF_MS = [1_000, 1_000, 2_000];
const RETRY_INTERVAL_MS = 5_000;

/** A request for the result of a job. It leaves when its signal aborts, and the others go on. */
type JobRequest = {
  deferred: PromiseWithResolvers<any>;
  prioritySlot?: SlotNumber;
  /** Only kept for as long as the job may have to be sent to the broker again, since they can be large. */
  inputs?: ProvingJobInputsMap[ProvingRequestType];
  /** Stops listening to its signal. */
  unsubscribe: () => void;
};

type ProvingJob = {
  id: ProvingJobId;
  type: ProvingRequestType;
  epochNumber: EpochNumber;
  inputsUri?: ProofUri;
  // eslint-disable-next-line aztec-custom/no-non-primitive-in-collections -- requests are told apart by identity
  requests: Set<JobRequest>;
  /**
   * The priority that the broker has it with, or undefined if the broker does not have it, or was told to cancel it.
   * Uncertain after a change that failed, since the broker can have made it.
   */
  accepted?: { prioritySlot?: SlotNumber; isUncertain?: boolean };
  /** Whether something is telling the broker what the requests need. Only one thing does, so that the order is kept. */
  isSyncing: boolean;
  /** Whether it was ever cancelled. A late cancellation can then take it back from those who asked for it afterwards. */
  wasCancelled: boolean;
  /** Whether the last cancellation failed. Then the broker can still have the job, or can still get the cancellation. */
  isCancelPending: boolean;
  /** The wait before telling the broker something again. A change of the requests ends it. */
  backoff: InterruptibleSleep;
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
   * Asks for a job. The broker gets each job once, with the highest priority among the requests that wait for it, and is
   * told to cancel it once none is left.
   *
   * This function can not be async: it writes to the jobs map, which ensures that a job is only ever created once.
   */
  private enqueueJob<T extends ProvingRequestType>(
    id: ProvingJobId,
    type: T,
    inputs: ProvingJobInputsMap[T],
    epochNumber = EpochNumber.ZERO,
    signal?: AbortSignal,
    prioritySlot?: SlotNumber,
  ): Promise<ProvingJobResultsMap[T]> {
    if (signal?.aborted) {
      return Promise.reject(new Error('Aborted'));
    }

    let job = this.jobs.get(id);
    if (job) {
      this.log.verbose(`Job already found in facade id=${id} type=${ProvingRequestType[type]}`, {
        provingJobId: id,
        provingJobType: ProvingRequestType[type],
      });
    } else {
      job = {
        id,
        type,
        epochNumber,
        requests: new Set(),
        isSyncing: false,
        wasCancelled: false,
        isCancelPending: false,
        backoff: new InterruptibleSleep(),
      };
      this.jobs.set(id, job);
    }

    const deferred = promiseWithResolvers<ProvingJobResultsMap[T]>();
    // Prevents unhandled rejections in the process before the caller awaits the promise (see #13166).
    deferred.promise.catch(() => {});
    const request: JobRequest = { deferred, prioritySlot, inputs, unsubscribe: () => {} };
    const { requests } = job;
    const syncJob = () => {
      job.backoff.interrupt();
      void this.syncWithBroker(job);
    };
    const abort = () => {
      requests.delete(request);
      request.unsubscribe();
      deferred.reject(new Error('Aborted'));
      syncJob();
    };
    request.unsubscribe = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort);
    requests.add(request);
    syncJob();
    return deferred.promise;
  }

  /**
   * Tells the broker what the requests of a job need now, one thing after the other, until there is nothing new to tell:
   * the job, a change of its priority, or that nobody needs it. So a request that comes while a cancellation is on its
   * way reaches the broker after it, and gets the job back. A job whose cancellation failed stays in the map until the
   * broker answers, so that the next request knows that the cancellation can still arrive. Never throws.
   */
  private async syncWithBroker(job: ProvingJob): Promise<void> {
    if (job.isSyncing) {
      return;
    }
    job.isSyncing = true;
    let inputsUri: ProofUri | undefined;
    let failures = 0;
    // The job leaves the map if it ends, or if the facade stops.
    while (this.jobs.get(job.id) === job) {
      if (job.requests.size === 0) {
        if (!job.accepted && !job.isCancelPending) {
          this.jobs.delete(job.id);
          break;
        }
        await this.cancelJob(job, failures);
        if (job.isCancelPending && job.requests.size === 0) {
          await job.backoff.sleep(getRetryDelayMs(failures++));
        }
        continue;
      }

      const requests = Array.from(job.requests);
      const prioritySlot = getPrioritySlot(requests, job.accepted);
      const inputs = requests.find(request => request.inputs)?.inputs;
      const isUpToDate = job.accepted && !job.accepted.isUncertain && job.accepted.prioritySlot === prioritySlot;
      if (!inputs || isUpToDate) {
        break;
      }
      try {
        if (!inputsUri) {
          inputsUri = await this.proofStore.saveProofInput(job.id, job.type, inputs);
          // The facade can have stopped in the meantime, and the requests can have changed.
          continue;
        }
        await this.sendJob(job, inputsUri, prioritySlot);
        failures = 0;
      } catch (err) {
        if (!job.accepted) {
          this.log.error(`Cannot send job id=${job.id} type=${ProvingRequestType[job.type]} to the broker`, err, {
            provingJobId: job.id,
          });
          // The requests that came in the meantime get a try of their own.
          this.rejectRequests(job, err, requests);
          continue;
        }
        // Keeps trying, since a proof that cannot wait for spare capacity could wait for it until its deadline.
        job.accepted.isUncertain = true;
        const delayMs = getRetryDelayMs(failures++);
        this.log.warn(`Cannot change the priority of job id=${job.id}. Will try again in ${delayMs}ms`, {
          provingJobId: job.id,
          prioritySlot,
          err,
        });
        await job.backoff.sleep(delayMs);
      }
    }
    job.isSyncing = false;
    this.releaseInputs(job);
  }

  /** Sends a job to the broker, or its new priority if the broker has it. */
  private async sendJob(job: ProvingJob, inputsUri: ProofUri, prioritySlot: SlotNumber | undefined): Promise<void> {
    const { id, type, epochNumber } = job;
    // Only retain the inputs URI on the long-lived job when a failed-proof store is configured: it is
    // read solely by `backupFailedProofInputs` on failure. With the default `InlineProofStore` the URI
    // embeds the full circuit inputs, so retaining it for every in-flight job would pin those inputs in
    // memory until the job settles for no purpose when no failed-proof store exists. The broker still
    // receives the URI below regardless; this only governs what the facade holds onto.
    if (this.failedProofStore) {
      job.inputsUri = inputsUri;
    }

    const { status } = await this.broker.enqueueProvingJob({ id, type, inputsUri, epochNumber, prioritySlot });
    job.accepted = { prioritySlot };
    job.isCancelPending = false;

    const jobLogText = `id=${id} type=${ProvingRequestType[type]} epochNumber=${epochNumber}`;
    const jobLogData = {
      provingJobId: id,
      provingJobType: ProvingRequestType[type],
      epochNumber,
      prioritySlot,
      inputsUri: truncate(inputsUri),
      status,
      numOutstandingJobs: this.jobs.size,
    };

    // If we are here then the job was successfully accepted by the broker
    // the returned status is for before any action was performed
    if (status === 'fulfilled' || status === 'rejected') {
      this.log.verbose(`Job already completed when sent to broker ${jobLogText}`, jobLogData);

      // Job was not enqueued. It must be completed already, add to our set of already completed jobs
      this.jobsToRetrieve.add(id);
      // Retrieve it now rather than waiting for the next poll: a job served from earlier work is usually on the
      // critical path.
      if (this.runningPromise?.isRunning()) {
        void this.runningPromise.trigger().catch(err => this.log.warn('Failed to retrieve completed job', { err }));
      }
    } else if (status === 'not-found') {
      this.log.verbose(`Job enqueued with broker ${jobLogText}`, jobLogData);
    } else {
      // Job was previously sent to the broker but is not completed
      this.log.verbose(`Job already in queue or in progress when sent to broker ${jobLogText}`, jobLogData);
    }
  }

  /** Tells the broker that nobody needs a job. Never throws. */
  private async cancelJob(job: ProvingJob, previousFailures: number): Promise<void> {
    job.wasCancelled = true;
    try {
      await this.broker.cancelProvingJob(job.id);
      job.isCancelPending = false;
    } catch (err) {
      job.isCancelPending = true;
      // The end of an epoch can cancel many jobs at once, so only the first failure of each is a warning.
      this.log[previousFailures === 0 ? 'warn' : 'debug'](`Error cancelling job id=${job.id}. Will try again`, {
        provingJobId: job.id,
        err,
      });
    }
    job.accepted = undefined;
  }

  /** Drops the inputs that the broker will not need again, so that they are not in memory until the job ends. */
  private releaseInputs(job: ProvingJob): void {
    if (job.wasCancelled) {
      return;
    }
    for (const request of job.requests) {
      if (!isSpareCapacitySlot(request.prioritySlot)) {
        request.inputs = undefined;
      }
    }
  }

  /** Rejects some of the requests of a job, or all of them. */
  private rejectRequests(job: ProvingJob, err: unknown, requests = Array.from(job.requests)): void {
    for (const request of requests) {
      job.requests.delete(request);
      request.unsubscribe();
      request.deferred.reject(err);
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
    const jobs = Array.from(this.jobs.values());
    this.jobs.clear();
    for (const job of jobs) {
      this.rejectRequests(job, new Error('Broker facade stopped'));
      job.backoff.interrupt();
    }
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
   * Ends the jobs that waited for spare capacity until the broker dropped them with the rest of their epoch, since the
   * broker does not tell when it drops one.
   */
  private async forgetDroppedJobs(): Promise<void> {
    const isWaiting = (job: ProvingJob) => !job.isSyncing && isSpareCapacitySlot(job.accepted?.prioritySlot);
    const waiting = Array.from(this.jobs.values()).filter(isWaiting);
    await asyncPool(MAX_CONCURRENT_JOB_SETTLED_REQUESTS, waiting, async job => {
      const answer = await this.broker.getProvingJobStatus(job.id).catch(() => undefined);
      // It can have been raised, or it can have ended, in the meantime.
      if (answer?.status === 'not-found' && this.jobs.get(job.id) === job && isWaiting(job)) {
        this.jobs.delete(job.id);
        this.rejectRequests(job, new Error('The broker dropped a job that waited for spare capacity'));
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
      // First retrieve the settled job from the broker. It can be notified again in the meantime.
      this.jobsToRetrieve.delete(job.id);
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

      const { status } = settledResult;
      if (status === 'in-queue' || status === 'in-progress' || (status === 'aborted' && job.isSyncing)) {
        // The notification was of a cancellation of this facade. Either nobody needs the job, or it is brought back.
        return true;
      }
      if (status === 'aborted' && Array.from(job.requests).some(request => request.inputs)) {
        // Something else cancelled it, or an earlier cancellation took longer than the request that came after it.
        job.accepted = undefined;
        void this.syncWithBroker(job);
        return true;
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
        for (const request of job.requests) {
          request.unsubscribe();
          request.deferred.resolve(result.result);
        }
      } else {
        this.log.error(
          `Resolving proving job with error id=${job.id} type=${ProvingRequestType[job.type]}`,
          result.reason,
        );
        if (result.reason !== 'Aborted') {
          void this.backupFailedProofInputs(job);
        }
        this.rejectRequests(job, new Error(result.reason));
      }

      // Job is now processed removed from our cache. If its last request left in the meantime, there can be a new one.
      if (this.jobs.get(job.id) === job) {
        this.jobs.delete(job.id);
      }
      return true;
    };

    const toBeRetrieved = compactArray(Array.from(this.jobsToRetrieve.values()).map(id => this.jobs.get(id)!));
    const totalJobsToRetrieve = toBeRetrieved.length;
    const results = await asyncPool(MAX_CONCURRENT_JOB_SETTLED_REQUESTS, toBeRetrieved, async job => {
      const isProcessed = await processJob(job);
      if (!isProcessed) {
        this.jobsToRetrieve.add(job.id);
      }
      return isProcessed;
    });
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

/** Returns the priority that a job needs, which is the highest one among its requests. */
function getPrioritySlot(requests: JobRequest[], accepted: ProvingJob['accepted']): SlotNumber | undefined {
  const urgent = requests.find(({ prioritySlot }) => !isSpareCapacitySlot(prioritySlot));
  if (!urgent) {
    return SlotNumber(Math.min(...compactArray(requests.map(({ prioritySlot }) => prioritySlot))));
  }
  // The job keeps the real slot that it has, see `ProvingJob.prioritySlot` of the broker interface.
  return accepted && !isSpareCapacitySlot(accepted.prioritySlot) ? accepted.prioritySlot : urgent.prioritySlot;
}

function getRetryDelayMs(previousFailures: number): number {
  return RETRY_BACKOFF_MS[previousFailures] ?? RETRY_INTERVAL_MS;
}
