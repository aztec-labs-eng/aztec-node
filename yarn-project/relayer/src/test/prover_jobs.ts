import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import type {
  DiscretionaryProofRefusal,
  DiscretionaryProofRequest,
  DiscretionaryProofSource,
  EpochProvingJob,
  EpochProvingJobEvent,
  EpochProvingJobSource,
  EpochProvingJobState,
  NonceSpend,
  ProofSubmissionCost,
} from '@aztec-labs/stdlib/interfaces/server';

import type { TestL2Chain } from './l2_chain.js';

/** The jobs of a prover node, which tells its listeners right away. The tests say when each job makes progress. */
export class TestProverJobs implements EpochProvingJobSource, DiscretionaryProofSource {
  /** What a transaction with a proof can cost, or undefined if the prover has no account for it. */
  public cost: ProofSubmissionCost | undefined;
  public refusal: DiscretionaryProofRefusal | undefined;
  /** Whether it can send proofs that need exits. */
  public takesGuardedProofs = false;
  /** Runs when somebody asks for a proof. If it throws, that is the answer. */
  public beforeAnswer: (() => void | Promise<void>) | undefined;
  /** The proofs that it was asked for, whether or not somebody still wants them. */
  public readonly requests: (DiscretionaryProofRequest & { jobId: string; isReleased: boolean })[] = [];
  private readonly jobs = new Map<string, EpochProvingJob>();
  private readonly listeners = new Set<(event: EpochProvingJobEvent) => void | Promise<void>>();
  private count = 0;

  constructor(private readonly chain: Pick<TestL2Chain, 'getArchiveRoot'>) {}

  public watchJobs(listener: (event: EpochProvingJobEvent) => void | Promise<void>) {
    this.listeners.add(listener);
    return { jobs: [...this.jobs.values()], stop: () => void this.listeners.delete(listener) };
  }

  /** Number of listeners. */
  public get listenerCount(): number {
    return this.listeners.size;
  }

  public getGuardedSpend(): NonceSpend[] {
    return [];
  }

  public canNeedExits(): boolean {
    return this.takesGuardedProofs;
  }

  public estimateDiscretionaryProofCost(): Promise<ProofSubmissionCost | undefined> {
    return Promise.resolve(this.cost);
  }

  public async requestDiscretionaryProof(
    request: DiscretionaryProofRequest,
  ): Promise<{ jobId: string; release: () => void } | { refusal: DiscretionaryProofRefusal }> {
    await this.beforeAnswer?.();
    if (this.refusal) {
      return { refusal: this.refusal };
    }
    const { epochNumber, toCheckpoint, endArchiveRoot } = request;
    const jobId = this.prove(toCheckpoint, { epochNumber, endArchiveRoot, isDiscretionary: true });
    const entry = { ...request, jobId, isReleased: false };
    this.requests.push(entry);
    const release = () => {
      entry.isReleased = true;
      if (this.jobs.has(jobId)) {
        this.end(jobId, 'cancelled');
      }
    };
    return { jobId, release };
  }

  /** Starts to prove the first blocks of the epoch, as they are now. Returns the ID of the job. */
  public prove(toBlock: number, overrides: Partial<EpochProvingJob> = {}, replaces?: string): string {
    const job: EpochProvingJob = {
      uuid: `job-${++this.count}`,
      status: 'awaiting-root',
      epochNumber: 3,
      kind: 'partial',
      fromCheckpoint: CheckpointNumber(1),
      toCheckpoint: CheckpointNumber(toBlock),
      endArchiveRoot: this.chain.getArchiveRoot(toBlock),
      ...overrides,
    };
    this.jobs.set(job.uuid, job);
    this.emit({ type: 'created', job, replaces });
    return job.uuid;
  }

  public update(uuid: string, status: EpochProvingJobState, overrides: Partial<EpochProvingJob> = {}): void {
    const job = { ...this.jobs.get(uuid)!, status, ...overrides };
    this.jobs.set(uuid, job);
    this.emit({ type: 'updated', job });
  }

  public end(uuid: string, status: EpochProvingJobState = 'completed'): void {
    const job = { ...this.jobs.get(uuid)!, status };
    this.jobs.delete(uuid);
    this.emit({ type: 'ended', job });
  }

  private emit(event: EpochProvingJobEvent): void {
    this.listeners.forEach(listener => void listener(event));
  }
}
