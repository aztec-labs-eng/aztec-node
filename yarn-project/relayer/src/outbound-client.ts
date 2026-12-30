import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { DateProvider, execWithSignal } from '@aztec-labs/foundation/timer';
import { parseServerUrl } from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import { Buffer } from 'buffer';
import { Client, type Dispatcher, type buildConnector } from 'undici';

import type { AllowedHosts } from './allowed-hosts.js';
import { OutboundMetrics } from './metrics.js';
import { OutboundError, type OutboundResponse } from './outbound-error.js';
import { OutboundLimiter, type OutboundRateLimits, type Preemption, SLOT_RETRY_MS } from './outbound-limiter.js';
import { type OpenConnection, openPublicConnection } from './public-connection.js';
import type { RelayRequestStore } from './request-store.js';
import type { RelayRequest } from './request.js';

export type OutboundLimits = OutboundRateLimits & {
  /** Most tries for a relay request in its whole life, over all its servers and callbacks. */
  maxAttempts: number;
  /** Those that an early lookup cannot use. */
  reservedAttempts: number;
  /** Time for a whole request, from the DNS lookup to the last byte of the response. */
  timeoutMs: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  /** Wait after the first failure. Each one after it waits for three times as long. */
  initialRetryDelayMs: number;
  maxRetryDelayMs: number;
};

export const DEFAULT_OUTBOUND_LIMITS: OutboundLimits = {
  maxAttempts: 8,
  reservedAttempts: 1,
  timeoutMs: 5000,
  // The longest arguments take 128 KiB in hexadecimal. A request also has the witnesses, and the JSON around them.
  maxRequestBytes: 256 * 1024,
  maxResponseBytes: 256 * 1024,
  // All the tries take about an hour and a half, so that a server can come back in the meantime.
  initialRetryDelayMs: 5000,
  maxRetryDelayMs: 3600 * 1000,
  // Up to 16 MiB of requests and responses in memory, without those that have other limits.
  maxConcurrent: 32,
  maxConcurrentPerApp: 4,
  maxConcurrentPerDestination: 8,
  destinationIntervalMs: 500,
  destinationBurst: 10,
};

/**
 * Limits of a kind of request that needs others. It has places of its own, so that it cannot take all the shared ones, and
 * each request also needs a shared one.
 */
export type OutboundProfile = Pick<OutboundLimits, 'timeoutMs' | 'maxRequestBytes' | 'reservedAttempts'> & {
  /** Counts the requests in the places of the profile. Those with the same limiter share them. */
  limiter: OutboundLimiter;
};

const HTTPS_PORT = 443;
/** Longest URL of a request, in characters. */
export const MAX_URL_LENGTH = 16 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;
/** What a connection can receive besides the body: headers, interim responses, and the sizes of the chunks. */
const MAX_OVERHEAD_BYTES = 2 * MAX_HEADER_BYTES;

const FIXED_HEADERS = {
  'user-agent': 'aztec-relayer',
  // Responses are small, and refusing compression leaves nothing to decompress.
  'accept-encoding': 'identity',
};

/** The only headers that a request can add. `x-oxide-tee` names a member of an Oxide fleet. */
const ALLOWED_HEADERS = ['content-type', 'x-oxide-tee'];

/** Statuses below 500 that another try can change. */
const RETRIABLE_STATUSES = [408, 425, 429];

/** Codes of undici for headers and bodies over the limits. */
const TOO_LARGE_CODES = ['UND_ERR_HEADERS_OVERFLOW', 'UND_ERR_RES_EXCEEDED_MAX_SIZE'];

/** A request to a server. */
export type OutboundRequest = {
  url: string;
  method: 'GET' | 'POST';
  /** Only `content-type` and `x-oxide-tee`. */
  headers?: Headers | Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
};

export type OutboundClientDeps = {
  tracker: { readonly requests: Pick<RelayRequestStore, 'recordLookupAttempt'> };
  /** The hosts that the operator allows. The other rules for URLs and addresses also hold for them. */
  allowedHosts: AllowedHosts;
  limits?: OutboundLimits;
  /** Opens the connections. Defaults to one that only reaches the public Internet. */
  connect?: OpenConnection;
  telemetry?: TelemetryClient;
  dateProvider?: DateProvider;
  log?: Logger;
};

/** Which relay request the lookup is for, and whether it could be executed now with the result. */
export type LookupContext = {
  request: Pick<RelayRequest, 'id' | 'core'>;
  isExecutable: boolean;
  /**
   * Only for a lookup without a request that can be executed: whether one that can waits for it by now. Until then, it
   * loses its place to any request that needs it.
   */
  isNeeded?: () => boolean;
  profile?: OutboundProfile;
};

/**
 * Makes the HTTPS requests to servers that apps choose, for the arguments of their relay requests. **Trusts neither the
 * URL nor the server.** All those requests have to go through one instance, which limits them together. Requests to the
 * servers of the operator never do, and this has none of their URLs or credentials.
 */
export class OutboundClient {
  private readonly limits: OutboundLimits;
  private readonly connect: OpenConnection;
  private readonly dateProvider: DateProvider;
  private readonly limiter: OutboundLimiter;
  private readonly metrics: OutboundMetrics;
  private readonly log: Logger;

  constructor(private readonly deps: OutboundClientDeps) {
    this.limits = deps.limits ?? DEFAULT_OUTBOUND_LIMITS;
    this.connect = deps.connect ?? openPublicConnection;
    this.dateProvider = deps.dateProvider ?? new DateProvider();
    this.limiter = new OutboundLimiter(this.limits, this.dateProvider);
    this.metrics = new OutboundMetrics(deps.telemetry ?? getTelemetryClient());
    this.log = deps.log ?? createLogger('relayer:outbound');
  }

  /**
   * Sends a request once, and returns the response if its status is a success.
   * @throws OutboundError otherwise, which says when to try again. The caller decides if it does, or if it goes on with
   * another server, which does not have to wait. If the signal of the request aborts, throws its reason instead.
   */
  public async send(context: LookupContext, request: OutboundRequest): Promise<OutboundResponse> {
    const { id } = context.request;
    try {
      const response = await this.trySend(context, request);
      this.metrics.recordRequest('ok');
      return response;
    } catch (err) {
      if (err instanceof OutboundError) {
        this.metrics.recordRequest(err.reason);
        this.log.debug(`Lookup for relay request ${id} failed`, { id, error: err.message });
      }
      throw err;
    }
  }

  /**
   * Returns a function like `fetch` for the lookups of a relay request, to give to a library. As `fetch` does, it returns
   * the responses with an error status. For everything else that fails, it throws the same as {@link send}.
   */
  public createFetch(context: LookupContext): typeof fetch {
    return async (input, init) => {
      // Checked as it was given, since `Request` would accept others, or throw errors of its own.
      const url = input instanceof Request ? input.url : input.toString();
      if (!parseServerUrl(url)) {
        throw new OutboundError('invalid-url');
      }
      const request = new Request(input, init);
      const { method } = request;
      if (method !== 'GET' && method !== 'POST') {
        throw new TypeError(`Cannot send a ${method} request to the server of an app`);
      }
      const { status, ...response } = await this.send(context, {
        url,
        method,
        headers: request.headers,
        body: await request.bytes(),
        signal: request.signal,
      }).catch(getErrorResponse);
      const body = response.body.length > 0 ? new Uint8Array(response.body) : null;
      return new Response(body, { status, headers: response.headers });
    };
  }

  private async trySend(context: LookupContext, request: OutboundRequest) {
    const { limiter, deps } = this;
    const { isExecutable, profile } = context;
    const { id, core } = context.request;
    const limits = { ...this.limits, ...profile };
    const preempted = new AbortController();
    const signal = isExecutable
      ? request.signal
      : AbortSignal.any([...(request.signal ? [request.signal] : []), preempted.signal]);
    const url = parseServerUrl(request.url);
    if (!url || url.href.length > MAX_URL_LENGTH) {
      throw new OutboundError('invalid-url');
    }
    if (!deps.allowedHosts.has(url)) {
      throw new OutboundError('host-not-allowed');
    }
    const body = Buffer.from(request.body ?? '');
    if (body.length > limits.maxRequestBytes) {
      throw new OutboundError('request-too-large');
    }
    const headers = { ...getAllowedHeaders(request.headers), ...FIXED_HEADERS };
    signal?.throwIfAborted();

    const preemption: Preemption | undefined = isExecutable
      ? undefined
      : {
          canPreempt: () => !context.isNeeded?.(),
          preempt: () => preempted.abort(new OutboundError('preempted', { retryAfterMs: SLOT_RETRY_MS })),
        };
    // Before the places of the profile, so that no early lookup stops for a request that cannot leave anyway.
    const retryAfterMs = profile && limiter.getRetryDelay(core.app.toString(), url.hostname, preemption);
    if (retryAfterMs !== undefined) {
      throw new OutboundError('busy', { retryAfterMs });
    }
    using _profileSlot = profile && acquireSlot(profile.limiter, core.app, url, preemption);
    using _slot = acquireSlot(limiter, core.app, url, preemption);
    const maxAttempts = limits.maxAttempts - (isExecutable ? 0 : limits.reservedAttempts);
    const attempt = await deps.tracker.requests.recordLookupAttempt(id, maxAttempts);
    if (attempt === undefined) {
      throw new OutboundError('no-attempts-left');
    }

    const deadline = AbortSignal.timeout(limits.timeoutMs);
    const either = signal ? AbortSignal.any([signal, deadline]) : deadline;
    // A connection of its own, so that nothing of another request can reach it.
    const client = new Client(url.origin, {
      connect: this.createConnector(either),
      maxHeaderSize: MAX_HEADER_BYTES,
      maxResponseSize: limits.maxResponseBytes,
    });
    try {
      const options = { path: `${url.pathname}${url.search}`, method: request.method, headers, body, signal: either };
      // The client does not notice the signal if the connection closes at the wrong time.
      return await execWithSignal(() => exchange(client, options), either);
    } catch (err) {
      signal?.throwIfAborted();
      throw this.toOutboundError(err, deadline.aborted, attempt);
    } finally {
      // Closes the connection now. Waiting for it could take forever, for the same reason.
      void client.destroy();
    }
  }

  /** Returns what opens the connection of a client, and closes it if it receives too much. */
  private createConnector(signal: AbortSignal): buildConnector.connector {
    const maxBytes = this.limits.maxResponseBytes + MAX_OVERHEAD_BYTES;
    let isUsed = false;
    return ({ hostname }, callback) => {
      if (isUsed) {
        // If the connection fails before the request leaves, the client would try again until the time is over.
        callback(new OutboundError('no-response', { code: 'ECONNRESET' }), null);
        return;
      }
      isUsed = true;
      const socket = this.connect(hostname, HTTPS_PORT, signal);
      socket.on('error', err => callback(err, null));
      socket.once('secureConnect', () => {
        // A server can choose a protocol that was not offered, and the client has no limits for the responses of HTTP/2.
        if (socket.alpnProtocol && socket.alpnProtocol !== 'http/1.1') {
          socket.destroy(new OutboundError('no-response', { code: 'UNEXPECTED_PROTOCOL' }));
          return;
        }
        // The limits of the client leave out the sizes of chunks and the interim responses, which can go on forever.
        socket.on('readable', () => {
          if (socket.bytesRead > maxBytes) {
            socket.destroy(new OutboundError('response-too-large'));
          }
        });
        callback(null, socket);
      });
    };
  }

  /** Describes a failure without what the app or the server chose, and says when to try again. */
  private toOutboundError(err: unknown, isTimeout: boolean, attempt: number): OutboundError {
    const { reason, code, response } = classifyError(err, isTimeout);
    const isRetriable =
      reason === 'timeout' ||
      reason === 'no-response' ||
      (response !== undefined && (response.status >= 500 || RETRIABLE_STATUSES.includes(response.status)));
    const retryAfterMs = isRetriable ? this.getRetryDelay(attempt, response) : undefined;
    return new OutboundError(reason, { code, response, retryAfterMs });
  }

  /** Returns the wait after a failed attempt, or the one that the server asks for if it is longer. */
  private getRetryDelay(attempt: number, response: OutboundResponse | undefined): number {
    const { initialRetryDelayMs, maxRetryDelayMs } = this.limits;
    const backoffMs = Math.min(initialRetryDelayMs * 3 ** (attempt - 1), maxRetryDelayMs);
    // Between half of it and all, so that the relayers of a request do not come back at the same time.
    const delayMs = backoffMs * (0.5 + Math.random() / 2);
    const retryAfter = response?.headers.get('retry-after') ?? '';
    const askedMs = /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1000
      : new Date(retryAfter).getTime() - this.dateProvider.now();
    return askedMs > delayMs ? Math.min(askedMs, maxRetryDelayMs) : delayMs;
  }
}

function acquireSlot(
  limiter: OutboundLimiter,
  app: AztecAddress,
  { hostname }: URL,
  preemption: Preemption | undefined,
): Disposable {
  const admission = limiter.tryAcquire(app.toString(), hostname, preemption);
  if (admission.status === 'busy') {
    throw new OutboundError('busy', { retryAfterMs: admission.retryAfterMs });
  }
  return admission.slot;
}

async function exchange(client: Client, options: Dispatcher.RequestOptions): Promise<OutboundResponse> {
  const response = await client.request(options);
  // Without this, a response that is not read to the end would throw where nothing can catch it.
  response.body.on('error', () => {});
  const { statusCode: status } = response;
  if (status === 205 || status > 599) {
    // A `Response` cannot have them, or not with a body, so they would fail later as if it was a bug.
    throw new OutboundError('no-response', { code: 'INVALID_STATUS' });
  }
  if (status >= 300 && status < 400) {
    throw new OutboundError('redirect');
  }
  const headers = toHeaders(response.headers);
  if ((response.headers['content-encoding'] ?? 'identity') !== 'identity') {
    // Proxies compress their errors even if nobody asks for it, and the status says enough.
    throw status >= 400
      ? new OutboundError('http-status', { response: { status, headers, body: Buffer.alloc(0) } })
      : new OutboundError('unsupported-encoding');
  }
  const result = { status, headers, body: Buffer.from(await response.body.arrayBuffer()) };
  if (status >= 400) {
    throw new OutboundError('http-status', { response: result });
  }
  return result;
}

function classifyError(err: unknown, isTimeout: boolean): OutboundError {
  if (err instanceof OutboundError) {
    return err;
  }
  if (isTimeout) {
    return new OutboundError('timeout');
  }
  const code = getErrorCode(err);
  return code && TOO_LARGE_CODES.includes(code)
    ? new OutboundError('response-too-large')
    : new OutboundError('no-response', { code });
}

function getErrorCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

function getErrorResponse(err: unknown): OutboundResponse {
  if (err instanceof OutboundError && err.response) {
    return err.response;
  }
  throw err;
}

/** Rejects other headers instead of dropping them, since only a mistake in the relayer can add one. */
function getAllowedHeaders(headers: Headers | Record<string, string> = {}): Record<string, string> {
  const allowed: Record<string, string> = {};
  new Headers(headers).forEach((value, name) => {
    if (!ALLOWED_HEADERS.includes(name)) {
      throw new Error(`Requests to the servers of apps cannot have the header ${name}`);
    }
    allowed[name] = value;
  });
  return allowed;
}

function toHeaders(headers: Record<string, string | string[] | undefined>): Headers {
  const result = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    [value ?? []].flat().forEach(item => result.append(name, item));
  }
  return result;
}
