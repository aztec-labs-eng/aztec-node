import { Fr } from '@aztec-labs/foundation/curves/bn254';

import { PendingRequestIds } from './pending-request-ids.js';

describe('PendingRequestIds', () => {
  const [first, second] = [new Fr(1), new Fr(2)];
  let pending: PendingRequestIds;

  beforeEach(() => {
    pending = new PendingRequestIds();
  });

  it('rereads changes to the same request that arrive during a read', async () => {
    pending.mark({ updated: [first], removed: [] });
    const reads: Fr[] = [];
    await pending.drain(id => {
      expect(pending.has(id)).toBe(false);
      if (reads.length === 0) {
        pending.mark({ updated: [], removed: [id] });
      }
      reads.push(id);
      return Promise.resolve();
    });
    expect(reads).toEqual([first, first]);
    expect(pending.size).toBe(0);
  });

  it('requeues a failed read after the remaining requests', async () => {
    pending.mark({ updated: [first, second], removed: [] });
    const failure = new Error('Store unavailable');
    await expect(pending.drain(() => Promise.reject(failure))).rejects.toThrow(failure);

    const reads: Fr[] = [];
    await pending.drain(id => {
      reads.push(id);
      return Promise.resolve();
    });
    expect(reads).toEqual([second, first]);
    expect(pending.size).toBe(0);
  });

  it('keeps new changes after a reset, without requeuing a failed read from before it', async () => {
    pending.mark({ updated: [first], removed: [] });
    await expect(
      pending.drain(() => {
        pending.clear();
        pending.mark({ updated: [second], removed: [] });
        return Promise.reject(new Error('Closed'));
      }),
    ).rejects.toThrow('Closed');
    expect(pending.has(first)).toBe(false);
    expect(pending.has(second)).toBe(true);
  });
});
