import type { Logger } from '@aztec-labs/foundation/log';
import type { EpochProvingJobEvent } from '@aztec-labs/stdlib/interfaces/server';

type JobListener = (event: EpochProvingJobEvent) => void | Promise<void>;

/** Tells listeners about the proving jobs of a node, without letting them delay the jobs or make them fail. */
export class JobListeners {
  private readonly entries = new Set<{ listener: JobListener }>();

  constructor(private readonly log: Logger) {}

  /** Adds a listener, and returns how to remove it. It is not called again once removed. */
  public add(listener: JobListener): () => void {
    const entry = { listener };
    this.entries.add(entry);
    return () => void this.entries.delete(entry);
  }

  /** Schedules a call to each listener, and returns before any of them runs. */
  public notify(event: EpochProvingJobEvent): void {
    for (const entry of this.entries) {
      void Promise.resolve()
        .then(() => (this.entries.has(entry) ? entry.listener(event) : undefined))
        .catch(err => this.log.warn(`A listener of proving jobs failed`, { err, type: event.type, ...event.job }));
    }
  }
}
