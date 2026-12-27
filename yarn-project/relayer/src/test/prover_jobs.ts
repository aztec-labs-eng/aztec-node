import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import type {
  EpochProvingJob,
  EpochProvingJobEvent,
  EpochProvingJobSource,
  EpochProvingJobState,
} from '@aztec-labs/stdlib/interfaces/server';

import type { TestL2Chain } from './l2_chain.js';

/** The jobs of a prover node, which tells its listeners right away. */
export class TestProverJobs implements EpochProvingJobSource {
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

  public update(uuid: string, status: EpochProvingJobState): void {
    const job = { ...this.jobs.get(uuid)!, status };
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
