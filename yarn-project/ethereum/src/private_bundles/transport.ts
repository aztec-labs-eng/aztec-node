import type { Hex } from 'viem';

import type { OfferDeliveryStage, RecordedOffer } from './offer.js';

/**
 * What the error of an endpoint is about, as far as its message tells:
 * - `replacement-fee`: the fees are too low to replace another transaction with the same nonce.
 * - `nonce`: the nonce was used, or cannot be used yet.
 */
export const ENDPOINT_ERROR_CAUSES = ['replacement-fee', 'nonce', 'other'] as const;

export type EndpointErrorCause = (typeof ENDPOINT_ERROR_CAUSES)[number];

/**
 * Returns the cause of an error, instead of its message, which could repeat the transactions or the URL in any form.
 */
export function getEndpointErrorCause(message: unknown): EndpointErrorCause {
  const text = typeof message === 'string' ? message.toLowerCase() : '';
  if (text.includes('replacement')) {
    return 'replacement-fee';
  }
  return text.includes('nonce') ? 'nonce' : 'other';
}

/**
 * What an endpoint did with an offer. **None of these says whether anything will be mined**, which only L1 can:
 * - `accepted`: it said that it got the offer. It may still drop it, or never look at it.
 * - `refused`: it said that it did not take the offer, which it has seen.
 * - `unknown`: anything else, such as no answer in time. The offer may be on its way.
 * - `skipped`: nothing was sent to it.
 */
export type EndpointDelivery = {
  endpointId: string;
  status: 'accepted' | 'refused' | 'unknown' | 'skipped';
  reason?: string;
  /** What it did not like, if it answered with an error. */
  cause?: EndpointErrorCause;
  /** Hash that the endpoint gave to the bundle. */
  bundleHash?: Hex;
  /** When the request started, from which the endpoint may have the offer. Unset if nothing was sent. */
  sentAtMs?: number;
  /** When it answered, or when the wait for its answer ended. */
  answeredAtMs?: number;
};

/**
 * What became of an offer, over all of its endpoints:
 * - `accepted`: some endpoint accepted it.
 * - `refused`: no endpoint took it, or nothing was sent. The proof can go another way at once.
 * - `unknown`: none accepted it yet, and some may have it.
 */
export type OfferDelivery = {
  status: 'accepted' | 'refused' | 'unknown';
  /**
   * How far the submission got. Defaults to `maybe-sent` when omitted, so only an explicit not-sent stage (`untouched`
   * or `taken-not-sent`) says that no endpoint write began.
   */
  stage?: OfferDeliveryStage;
  reason?: string;
  /** What was known of each endpoint by then. Those that had not answered yet are `unknown`. */
  endpoints: EndpointDelivery[];
};

/** What an offer has, as far as it matters to choose its endpoints. */
export type OfferShape = {
  type: 'proof' | 'exit';
  hasExits?: boolean;
  hasProposal?: boolean;
  /** Whether it ends with a check, so that the proof must not land without its exits. */
  isGuarded?: boolean;
  /** Length of its calldata, as far as it is known. */
  dataBytes: number;
};

/** Counts what each endpoint answered to the offers that it was sent. Must not throw. */
export interface IL1BuilderMetrics {
  recordAnswer(endpointId: string, status: EndpointDelivery['status'], cause?: EndpointErrorCause): void;
}

/**
 * Takes an offer to private endpoints, for its target block, or until then for an endpoint that takes single transactions.
 * It does not choose, sign or price transactions, and neither retries nor sends anything elsewhere. Only the HTTP client
 * can repeat a request, the same one to the same endpoint, if that answers with HTTP 421. What to do after a miss is up to
 * the caller, with two limits:
 * - The exits must never go to a public RPC. The proof can.
 * - Any transaction of the offer can still be mined until its nonce is used, so another one for the same proof or exit has
 *   to use the same account and nonce.
 */
export interface PrivateTransport {
  /** Returns the IDs of the endpoints that can take an offer. Ask before signing it, since not every offer has one. */
  getEndpointsFor(shape: OfferShape): string[];

  /**
   * Sends an offer once to all of its endpoints at the same time. Any time left before the target block is enough. Resolves
   * once one of them accepts it, or once all of them are done, which can be a few seconds after the target block if they do
   * not answer. Never throws. Sends nothing if it was already offered, which is `unknown` whatever the first outcome was.
   * @param opts.targetTimeMs - Earliest time that the target block can have. Nothing is sent from then on.
   */
  submit(offer: RecordedOffer, opts: { targetTimeMs: number; signal?: AbortSignal }): Promise<OfferDelivery>;
}

/** Returns why an offer cannot be sent any more, or undefined if it can, however little time is left. */
export function getSendProblem(
  { targetTimeMs, signal }: { targetTimeMs: number; signal?: AbortSignal },
  nowMs: number,
): string | undefined {
  if (signal?.aborted) {
    return 'the sender is stopping';
  }
  return targetTimeMs > nowMs ? undefined : 'the time of the target block has come';
}

/** Returns the explicit delivery stage of an offer, defaulting to `maybe-sent` when omitted. */
export function getOfferDeliveryStage(delivery: Pick<OfferDelivery, 'stage'>): OfferDeliveryStage {
  return delivery.stage ?? 'maybe-sent';
}

/** Returns the outcome of an offer that was not sent. */
export function notSent(
  problem: string,
  endpoints: EndpointDelivery[] = [],
  stage: 'untouched' | 'taken-not-sent' = 'untouched',
): OfferDelivery {
  return { status: 'refused', stage, reason: `not sent, since ${problem}`, endpoints };
}

/** Returns the outcome of an offer that something else sent before. */
export function alreadyOffered(): OfferDelivery {
  return {
    status: 'unknown',
    stage: 'maybe-sent',
    reason: 'not sent, since it was already offered once',
    endpoints: [],
  };
}

/** Returns what the outcomes of the endpoints mean for the offer. */
export function toOfferDelivery(endpoints: EndpointDelivery[]): OfferDelivery {
  if (endpoints.some(({ status }) => status === 'accepted')) {
    return { status: 'accepted', stage: 'maybe-sent', endpoints };
  }
  const status = endpoints.some(({ status }) => status === 'unknown') ? 'unknown' : 'refused';
  return {
    status,
    stage: 'maybe-sent',
    reason: endpoints.map(({ endpointId, reason }) => `${endpointId}: ${reason}`).join('; '),
    endpoints,
  };
}
