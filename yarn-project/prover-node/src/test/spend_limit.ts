import { sumBigint } from '@aztec-labs/foundation/bigint';
import type { HeldProofSpend, NonceSpend, ProofSpendLimit } from '@aztec-labs/stdlib/interfaces/server';

/** Limits what proofs can cost with a record in memory, where nothing is ever over. */
export class TestSpendLimit implements ProofSpendLimit {
  /** What each account and nonce was recorded with. */
  public readonly recorded = new Map<string, bigint>();
  /** What was asked for, whether it fit or not. */
  public readonly asked: NonceSpend[][] = [];
  /** How many of those that fit are not over yet. */
  public heldCount = 0;
  public limit = 10n ** 30n;
  /** Runs before something is recorded, which it can prevent. */
  public beforeCommit: () => Promise<unknown> | void = () => {};

  public holdProofs(spends: NonceSpend[]): Promise<HeldProofSpend | { problem: string }> {
    this.asked.push(spends);
    const next = this.add(spends);
    if (sumBigint([...next.values()]) > this.limit) {
      return Promise.resolve({ problem: 'It does not fit' });
    }
    this.heldCount++;
    return Promise.resolve({
      commit: async () => {
        await this.beforeCommit();
        this.add(spends).forEach((spend, key) => this.recorded.set(key, spend));
      },
      [Symbol.dispose]: () => void this.heldCount--,
    });
  }

  public adoptProofs(spends: NonceSpend[]): Promise<void> {
    this.add(spends).forEach((spend, key) => this.recorded.set(key, spend));
    return Promise.resolve();
  }

  /** Returns what a transaction was recorded with. */
  public get({ sender, nonce }: Pick<NonceSpend, 'sender' | 'nonce'>): bigint | undefined {
    return this.recorded.get(`${sender}:${nonce}`);
  }

  private add(spends: NonceSpend[]): Map<string, bigint> {
    const next = new Map(this.recorded);
    for (const { sender, nonce, maxSpend } of spends) {
      const key = `${sender}:${nonce}`;
      const before = next.get(key) ?? 0n;
      next.set(key, maxSpend > before ? maxSpend : before);
    }
    return next;
  }
}
