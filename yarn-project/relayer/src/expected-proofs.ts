import { type CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import {
  type EpochProvingJob,
  type EpochProvingJobEvent,
  type EpochProvingJobSource,
  type EpochProvingJobState,
  isEpochProvingJobOver,
} from '@aztec-labs/stdlib/interfaces/server';

/**
 * A proof that a prover is making, of the first checkpoints of an epoch. It may never land on L1, or another one may do it
 * first, so it only helps to prepare what is checked again later.
 */
export type ExpectedProof = Readonly<{
  /** Identifies what it proves. Two proofs of the same checkpoints have the same key. */
  key: string;
  epoch: EpochNumber;
  fromCheckpoint: CheckpointNumber;
  toCheckpoint: CheckpointNumber;
  /** Root of the archive after the last checkpoint, which commits to all the blocks of the epoch until then. */
  endArchiveRoot: Fr;
  /** How far its job is. With `publishing-proof`, the proof is done and its transaction is next. */
  status: EpochProvingJobState;
}>;

/** The statuses of a job that is not over, in their order. */
const STATUSES: EpochProvingJobState[] = ['initialized', 'awaiting-checkpoints', 'awaiting-root', 'publishing-proof'];

/** Follows the jobs of a prover in the same process, to know which proofs will land. */
export class ExpectedProofs {
  /** Jobs that are not over, by their ID. The prover limits how many there can be. */
  private readonly jobs = new Map<string, EpochProvingJob>();
  private stopWatching: (() => void) | undefined;

  /** @param onChange - Called with each job as it is at the start, and after everything that happens to it. */
  constructor(
    private readonly source: EpochProvingJobSource,
    private readonly onChange: (job: Readonly<EpochProvingJob>) => void = () => {},
  ) {}

  /** Starts with the jobs that already run. */
  public start(): void {
    this.stop();
    const { jobs, stop } = this.source.watchJobs(event => this.onEvent(event));
    jobs.forEach(job => this.update(job));
    this.stopWatching = stop;
  }

  public stop(): void {
    this.stopWatching?.();
    this.stopWatching = undefined;
    this.jobs.clear();
  }

  /**
   * Returns the proofs of the jobs that are not over and know their exact range. The ones that end at an earlier
   * checkpoint go first. If several jobs make the same proof, it has the status of the one that is ahead.
   * @param isMandatory - Whether to leave out the proofs that the prover can give up at any time.
   */
  public getProofs({ isMandatory = false } = {}): ExpectedProof[] {
    const proofs = new Map<string, ExpectedProof>();
    for (const job of [...this.jobs.values()].filter(job => !isMandatory || !job.isDiscretionary)) {
      const proof = toExpectedProof(job);
      const other = proof && proofs.get(proof.key);
      if (proof && (!other || STATUSES.indexOf(proof.status) > STATUSES.indexOf(other.status))) {
        proofs.set(proof.key, proof);
      }
    }
    return [...proofs.values()].sort((a, b) => a.toCheckpoint - b.toCheckpoint);
  }

  private onEvent({ job }: EpochProvingJobEvent): void {
    this.update(job);
  }

  private update(job: EpochProvingJob): void {
    if (isEpochProvingJobOver(job)) {
      this.jobs.delete(job.uuid);
    } else {
      this.jobs.set(job.uuid, job);
    }
    this.onChange(job);
  }
}

function toExpectedProof({
  status,
  epochNumber,
  fromCheckpoint,
  toCheckpoint,
  endArchiveRoot,
}: EpochProvingJob): ExpectedProof | undefined {
  if (fromCheckpoint === undefined || toCheckpoint === undefined || endArchiveRoot === undefined) {
    return undefined;
  }
  return createExpectedProof({
    epoch: EpochNumber(epochNumber),
    fromCheckpoint,
    toCheckpoint,
    endArchiveRoot,
    status,
  });
}

/** Creates a proof with the key that identifies what it proves. */
export function createExpectedProof(proof: Omit<ExpectedProof, 'key'>): ExpectedProof {
  const { epoch, fromCheckpoint, toCheckpoint, endArchiveRoot, status } = proof;
  const key = `${epoch}:${fromCheckpoint}-${toCheckpoint}:${endArchiveRoot}`;
  return Object.freeze({ key, epoch, fromCheckpoint, toCheckpoint, endArchiveRoot, status });
}
