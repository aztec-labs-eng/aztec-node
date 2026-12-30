import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { TimeoutError } from '@aztec-labs/foundation/error';
import { retryUntil } from '@aztec-labs/foundation/retry';

import { LiveTestError } from './errors.js';

/** How long to wait for something, and how often to look. */
export type PollOptions = { timeoutS: number; pollingIntervalS: number };

/**
 * Tries until there is a result. A failure of an RPC is no reason to stop before the time is over, but an error of the
 * tests is.
 */
export async function poll<T>(
  name: string,
  { timeoutS, pollingIntervalS }: PollOptions,
  tryGet: () => Promise<T | undefined>,
): Promise<T> {
  let lastError: unknown;
  const attempt = async () => {
    try {
      const result = await tryGet();
      lastError = undefined;
      return result;
    } catch (err) {
      if (err instanceof LiveTestError) {
        throw err;
      }
      lastError = err;
      return undefined;
    }
  };
  try {
    return await retryUntil(attempt, name, timeoutS, pollingIntervalS);
  } catch (err) {
    if (!(err instanceof TimeoutError)) {
      throw err;
    }
    const reason = lastError ? ` The last error was: ${describeErrorWithoutUrls(lastError)}` : '';
    throw new LiveTestError(
      'not_included',
      `Stopped waiting after ${timeoutS}s: ${name}. Run this again to go on.${reason}`,
    );
  }
}
