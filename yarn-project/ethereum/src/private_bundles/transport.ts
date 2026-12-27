import type { Hex } from 'viem';

import type { RecordedL1Bundle } from './l1_bundle_journal.js';

/**
 * What an endpoint did with a bundle. **None of these says whether anything will be mined**, which only L1 can:
 * - `accepted`: it said that it got the bundle. It may still drop it, or never look at it.
 * - `refused`: it surely did not take the bundle, or never got it. The proof can go another way at once.
 * - `unknown`: anything else, such as no answer in time. The bundle may be on its way.
 */
export type BundleDelivery =
  | { status: 'accepted'; bundleHash: Hex }
  | { status: 'refused'; reason: string }
  | { status: 'unknown'; reason: string };

/**
 * Takes a bundle to a private endpoint, for one block. It does not choose, sign or price transactions, and neither retries
 * nor sends anything elsewhere. What to do after a miss is up to its caller, with two limits:
 * - The exits must never go to a public RPC. The proof can.
 * - Any transaction of the bundle can still be mined until its nonce is used, so another one for the same proof or exit
 *   has to use the same account and nonce.
 */
export interface PrivateBundleTransport {
  /** Name of the endpoint for logs and the journal. Not its URL, which can hold credentials. */
  readonly provider: string;

  /**
   * Offers a bundle to the endpoint once, and waits for the answer until shortly before the target block. Never throws.
   * Sends nothing if the bundle was already offered, which is `unknown` whatever the first answer was.
   * @param targetTimeMs - Earliest time that the target block can have.
   */
  submit(bundle: RecordedL1Bundle, opts: { targetTimeMs: number; signal?: AbortSignal }): Promise<BundleDelivery>;
}
