import type { Fr } from '@aztec-labs/foundation/curves/bn254';

import type { RelayRequestChanges } from './request-store.js';

/**
 * Tracks request IDs whose store state changed and need to be re-read by a consumer. Removes each ID before awaiting
 * its read so changes arriving during the read survive, and requeues the ID if reading or applying fails.
 */
export class PendingRequestIds {
  private readonly ids = new Map<string, Fr>();
  private generation = 0;

  public get size(): number {
    return this.ids.size;
  }

  /** Records updated and removed request IDs to read on the next drain. */
  public mark({ updated, removed }: RelayRequestChanges): void {
    for (const id of [...updated, ...removed]) {
      this.ids.set(id.toString(), id);
    }
  }

  public has(id: Fr | string): boolean {
    return this.ids.has(id.toString());
  }

  public clear(): void {
    this.ids.clear();
    this.generation++;
  }

  /**
   * Processes all currently pending IDs in insertion order. Each ID is removed before awaiting `readAndApply`, so a
   * notification for the same ID during the read is kept and processed again. If `readAndApply` throws, the ID is
   * requeued unless {@link clear} was called in the meantime.
   */
  public async drain(readAndApply: (id: Fr) => Promise<void>): Promise<void> {
    for (const [key, id] of this.ids) {
      const { generation } = this;
      // Before awaiting, so that another change in the meantime is not lost.
      this.ids.delete(key);
      try {
        await readAndApply(id);
      } catch (err) {
        if (this.generation === generation) {
          this.ids.set(key, id);
        }
        throw err;
      }
    }
  }
}
