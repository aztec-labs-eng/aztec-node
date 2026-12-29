const MAX_BLOCK_RANGE = 50_000n;
const MIN_BLOCK_RANGE = 100n;

/**
 * Reads events in several requests, since RPCs limit the blocks or the events of each one. The limits and the errors are
 * different in each RPC, so it asks for fewer blocks after any error, and fails if that does not help.
 * @param read - Reads the events of a range of blocks, both included.
 */
export async function readInRanges<T>(
  fromBlock: bigint,
  toBlock: bigint,
  read: (range: { fromBlock: bigint; toBlock: bigint }) => Promise<T[]>,
): Promise<T[]> {
  const events: T[] = [];
  let size = MAX_BLOCK_RANGE;
  let from = fromBlock;
  while (from <= toBlock) {
    const to = from + size - 1n < toBlock ? from + size - 1n : toBlock;
    try {
      events.push(...(await read({ fromBlock: from, toBlock: to })));
      from = to + 1n;
    } catch (err) {
      if (size <= MIN_BLOCK_RANGE) {
        throw err;
      }
      size /= 5n;
    }
  }
  return events;
}
