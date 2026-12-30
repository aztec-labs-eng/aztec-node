export const OUTBOUND_ERROR_REASONS = [
  'invalid-url',
  'host-not-allowed',
  'request-too-large',
  'busy',
  'no-attempts-left',
  'preempted',
  'blocked-address',
  'timeout',
  'no-response',
  'redirect',
  'http-status',
  'unsupported-encoding',
  'response-too-large',
] as const;

/**
 * Why a request to a server of an app has no usable response. The first five do not use up an attempt:
 * - `invalid-url`: not a URL that relayers send requests to, or too long.
 * - `host-not-allowed`: the operator does not allow requests to its host.
 * - `request-too-large`: the body to send is over the limit.
 * - `busy`: there are too many requests at the moment, in total or for this app or destination.
 * - `no-attempts-left`: the relay request used up its attempts, or is no longer in the store. An early lookup leaves some
 *   for when the request can be executed.
 * - `preempted`: it was for an early lookup, and gave its place to one for a request that can be executed.
 * - `blocked-address`: some address of the host is not on the public Internet.
 * - `timeout`: the response was not complete in time.
 * - `no-response`: DNS, the connection, its certificate or the response is not valid. `code` says more.
 * - `redirect`: the server answered with a redirect, which is never followed.
 * - `http-status`: any other status that is not a success. `response` has it, without its body if that is compressed.
 * - `unsupported-encoding`: a success is compressed, although the request does not accept it.
 * - `response-too-large`: the response or its headers are over the limit.
 */
export type OutboundErrorReason = (typeof OUTBOUND_ERROR_REASONS)[number];

/** What a server answered. */
export type OutboundResponse = { status: number; headers: Headers; body: Buffer };

type OutboundErrorDetails = {
  /** Code of the error of Node.js or undici. */
  code?: string;
  /** What the server answered. */
  response?: OutboundResponse;
  /** How long to wait before the same request can have another result. Unset if it would not. */
  retryAfterMs?: number;
};

/** A request to a server of an app that failed. Logging it shows nothing that the app or the server chose. */
export class OutboundError extends Error {
  public readonly code: string | undefined;
  /** How long to wait before the same request can have another result, or undefined if it would not. */
  public readonly retryAfterMs: number | undefined;
  /** Private, so that a logger does not find it. */
  readonly #response: OutboundResponse | undefined;

  constructor(
    public readonly reason: OutboundErrorReason,
    { code, response, retryAfterMs }: OutboundErrorDetails = {},
  ) {
    const detail = response?.status ?? code;
    super(`Request to the server of an app failed: ${reason}${detail === undefined ? '' : ` (${detail})`}`);
    this.name = 'OutboundError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.#response = response;
  }

  /** What the server answered, if the reason is its status. */
  public get response(): OutboundResponse | undefined {
    return this.#response;
  }
}
