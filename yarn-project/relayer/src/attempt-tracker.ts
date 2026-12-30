import type { L1AttemptJournal, L1BlockRef } from '@aztec-labs/ethereum/l1-attempts';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { SerialQueue } from '@aztec-labs/foundation/queue';

/** Keeps a journal up to date with the head of L1. */
export class AttemptTracker {
  /** Head that the journal is at. Unset if it could not be moved to the last one read. */
  private head: L1BlockRef | undefined;
  /** Keeps a head from being applied after a newer one, which would look like an L1 reorg. */
  private readonly queue = new SerialQueue();

  constructor(
    public readonly journal: L1AttemptJournal,
    private readonly client: ViemPublicClient,
  ) {
    this.queue.start();
  }

  /** Waits for the reads in progress. Does not stop the journal. */
  public async stop(): Promise<void> {
    await this.queue.end();
  }

  /**
   * Returns the last block that the journal was moved to, or undefined if it could not follow L1 to the last one that was
   * read, such as while a reorg leaves L1 with a lower one.
   */
  public getHead(): L1BlockRef | undefined {
    return this.head;
  }

  /** Returns the number of the last block that the journal was moved to. Throws if there is none. */
  public getHeadNumber(): bigint {
    if (!this.head) {
      throw new Error('The L1 attempt journal is not up to date');
    }
    return this.head.number;
  }

  /**
   * Moves the journal to a head read after this call. Returns false if that head is before one already seen. If it throws,
   * because L1 could not be read, the journal keeps what it knew.
   */
  public sync(): Promise<boolean> {
    return this.queue.put(async () => {
      const { number, hash } = await this.client.getBlock({ blockTag: 'latest', includeTransactions: false });
      if (hash === this.head?.hash) {
        return true;
      }
      const { applied } = await this.journal.reconcile({ number, hash });
      this.head = applied ? { number, hash } : undefined;
      return applied;
    });
  }
}
