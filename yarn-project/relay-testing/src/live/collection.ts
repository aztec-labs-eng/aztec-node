import { type JsonRpcFetch, createSafeJsonRpcClient, makeFetch } from '@aztec-labs/foundation/json-rpc/client';
import { type ApiSchemaFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import { z } from 'zod';

import { LiveTestError } from './errors.js';
import { type PollOptions, poll } from './poll.js';

/** The part that this uses of what a relayer says about what the vault owes to its operator. */
export type OwedToRelayer = {
  /** `unknown` if the relayer could not find out, which is never the same as `done`. */
  completion: 'done' | 'pending' | 'unknown';
  /** Why the relayer does not know everything. */
  problems: string[];
  /** What it can collect now, in AZTEC base units. */
  collectible?: { amount: bigint };
  /** What it cannot collect now, by reason. */
  waiting?: { reason: string; count: number; amount: bigint; estimate: bigint }[];
  /** The last collection that somebody asked for. */
  run?: { state: string; transactions: { hash: string; state: string }[]; blockers: string[] };
};

/** The admin methods with which an operator retires its relayer. */
export interface RelayerCollector {
  getPendingCollection(): Promise<OwedToRelayer>;
  /** Starts to collect all that can be, even if it is worth less than its gas, and returns before that ends. */
  collectPending(): Promise<{ status: string }>;
}

// Only what is here gets to the output, whatever else a relayer sends.
const relayerCollectorSchema: ApiSchemaFor<RelayerCollector> = {
  getPendingCollection: z.function({
    input: z.tuple([]),
    output: z.object({
      completion: z.enum(['done', 'pending', 'unknown']),
      problems: z.array(z.string()),
      collectible: optional(z.object({ amount: schemas.BigInt })),
      waiting: optional(
        z.array(z.object({ reason: z.string(), count: z.number(), amount: schemas.BigInt, estimate: schemas.BigInt })),
      ),
      run: optional(
        z.object({
          state: z.string(),
          transactions: z.array(z.object({ hash: z.string(), state: z.string() })),
          blockers: z.array(z.string()),
        }),
      ),
    }),
  }),
  collectPending: z.function({ input: z.tuple([]), output: z.object({ status: z.string() }) }),
};

/**
 * Connects to the admin API of a node with a relayer.
 * @param fetch - The default one logs the URL whenever a request fails.
 */
export function createRelayerCollector(
  url: string,
  apiKey?: string,
  fetch: JsonRpcFetch = makeFetch([1, 2, 3], false),
): RelayerCollector {
  return createSafeJsonRpcClient<RelayerCollector>(url, relayerCollectorSchema, {
    namespaceMethods: 'relayer',
    fetch,
    extraHeaders: apiKey ? { 'x-api-key': apiKey } : {},
  });
}

/**
 * Makes a relayer collect all that it is owed, and waits until nothing is left. Its operator has to stop it from taking
 * new requests first. After this, it can be stopped for good. Fails if a collection that this started gives up.
 * @param onProgress - Gets what is owed each time that it is read.
 */
export async function collectAll(
  collector: RelayerCollector,
  options: PollOptions,
  onProgress: (owed: OwedToRelayer) => void = () => {},
): Promise<void> {
  let hasStarted = false;
  await poll('the relayer collects all that it is owed', options, async () => {
    const owed = await collector.getPendingCollection();
    onProgress(owed);
    if (owed.completion === 'done') {
      return true;
    }
    if (hasStarted && (owed.run?.state === 'incomplete' || owed.run?.state === 'interrupted')) {
      // Another one could fail in the same way, and each can cost gas.
      const reasons = owed.run.blockers.join('. ');
      throw new LiveTestError(
        'not_included',
        `The relayer did not collect everything, so look at it first. ${reasons}`,
      );
    }
    // More can be collected after each run, such as when another epoch is proven.
    if (owed.collectible && owed.collectible.amount > 0n && owed.run?.state !== 'running') {
      await collector.collectPending();
      hasStarted = true;
    }
    return undefined;
  });
}
