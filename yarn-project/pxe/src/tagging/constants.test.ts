import { times } from '@aztec-labs/foundation/collection';
import { MAX_RPC_LEN } from '@aztec-labs/stdlib/interfaces/api-limit';

import { type ConstrainedProbe, nextConstrainedProbe } from './constants.js';

/** The indexes of `probe`, each of which has a log. */
function allIndexesOf({ start, end }: ConstrainedProbe): Set<number> {
  return new Set(times(end - start, i => start + i));
}

describe('nextConstrainedProbe', () => {
  const probe = { start: 10, end: 14 };

  it('doubles the probe past the current one when every index has a log', () => {
    expect(nextConstrainedProbe(probe, allIndexesOf(probe))).toEqual({ start: 14, end: 22 });
  });

  it('follows a single-index probe', () => {
    expect(nextConstrainedProbe({ start: 3, end: 4 }, new Set([3]))).toEqual({ start: 4, end: 6 });
  });

  it.each([10, 12, 13])('ends the scan when index %i of the probe has no log', missingIndex => {
    const indexesWithLogs = allIndexesOf(probe);
    indexesWithLogs.delete(missingIndex);

    expect(nextConstrainedProbe(probe, indexesWithLogs)).toBeUndefined();
  });

  it('ends the scan when no index has a log', () => {
    expect(nextConstrainedProbe(probe, new Set())).toBeUndefined();
  });

  it('ignores logs outside the probe', () => {
    const indexesWithLogs = new Set([...allIndexesOf(probe), 9, 14, 30]);
    expect(nextConstrainedProbe(probe, indexesWithLogs)).toEqual({ start: 14, end: 22 });

    // Logs past the probe do not make up for a missing index in it.
    indexesWithLogs.delete(11);
    expect(nextConstrainedProbe(probe, indexesWithLogs)).toBeUndefined();
  });

  it.each([
    ['more than half', Math.floor(MAX_RPC_LEN / 2) + 1],
    ['exactly', MAX_RPC_LEN],
  ])(
    'caps the probe length at MAX_RPC_LEN, the most tags one node query takes, after a probe %s that long',
    (_, len) => {
      const longProbe = { start: 0, end: len };
      expect(nextConstrainedProbe(longProbe, allIndexesOf(longProbe))).toEqual({ start: len, end: len + MAX_RPC_LEN });
    },
  );
});
