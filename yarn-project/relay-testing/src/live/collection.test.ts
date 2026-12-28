import { type OwedToRelayer, type RelayerCollector, collectAll } from './collection.js';

const OPTIONS = { timeoutS: 0.2, pollingIntervalS: 0.01 };

/** A relayer that is owed something for each of some epochs, which are proven one after the other. */
class FakeRelayer implements RelayerCollector {
  public collected = 0n;
  private collectible = 0n;
  private running = false;

  constructor(
    private epochs: bigint[],
    private readonly knows = true,
  ) {}

  public getPendingCollection(): Promise<OwedToRelayer> {
    const run = { state: this.running ? 'running' : 'finished', transactions: [], blockers: [] };
    if (this.running) {
      this.collected += this.collectible;
      this.collectible = 0n;
      this.running = false;
    } else if (this.collectible === 0n) {
      this.collectible = this.epochs.shift() ?? 0n;
    }
    const isDone = this.collectible === 0n && this.epochs.length === 0;
    return Promise.resolve({
      completion: !this.knows ? 'unknown' : isDone ? 'done' : 'pending',
      problems: [],
      collectible: { amount: this.collectible },
      run,
    });
  }

  public collectPending(): Promise<{ status: string }> {
    this.running = true;
    return Promise.resolve({ status: 'accepted' });
  }
}

describe('collection of what a relayer is owed', () => {
  it('goes on until nothing is left, however many times it takes', async () => {
    const relayer = new FakeRelayer([5n, 7n, 9n]);
    await collectAll(relayer, OPTIONS);
    expect(relayer.collected).toBe(21n);
  });

  it('does not take a relayer that does not know what it is owed for one that is done', async () => {
    await expect(collectAll(new FakeRelayer([], false), OPTIONS)).rejects.toMatchObject({ reason: 'not_included' });
  });
});
