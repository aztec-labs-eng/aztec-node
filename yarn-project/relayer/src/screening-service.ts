import { LruMap, times } from '@aztec-labs/foundation/collection';
import type { SecretValue } from '@aztec-labs/foundation/config';
import { HttpPostError, postJson } from '@aztec-labs/foundation/http-post';
import { sleep } from '@aztec-labs/foundation/sleep';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { Hex } from 'viem';
import { z } from 'zod';

/** Where to ask about addresses, and what goes in each request besides the address. */
export type ScreeningServiceConfig = {
  /** Used as it is. Can hold credentials. */
  url: SecretValue<string>;
  /** Sent in the `x-api-key` header. */
  apiKey?: SecretValue<string>;
  chain?: string;
  verificationHash?: string;
};

export type ScreeningServiceLimits = {
  /** For the answer about an address. */
  requestTimeoutMs: number;
  /** For all the addresses of a call. */
  callTimeoutMs: number;
  /** Before asking again about an address after a failure, which it only does once. */
  retryDelayMs: number;
  /** Addresses of a call to ask about at once. */
  concurrency: number;
  /** How long to use an answer, in milliseconds. */
  answerTtlMs: number;
  /** Most answers that the calls of a relay request can take in all. */
  maxAnswersPerRequest: number;
};

/** The addresses do not have to be right for longer than this, since a call can change them anyway before it is mined. */
const ANSWER_TTL_MS = 5 * 60 * 1000;
const MAX_CACHED_ANSWERS = 10_000;
const MAX_COUNTED_REQUESTS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;

export const DEFAULT_SCREENING_SERVICE_LIMITS: Omit<ScreeningServiceLimits, 'maxAnswersPerRequest'> = {
  requestTimeoutMs: 5000,
  callTimeoutMs: 12_000,
  retryDelayMs: 250,
  concurrency: 4,
  answerTtlMs: ANSWER_TTL_MS,
};

/** The service did not say whether an address can be used. The message never has its URL, the key or its answer. */
export class ScreeningServiceError extends Error {
  constructor(
    reason: string,
    public readonly canRetry: boolean,
  ) {
    super(`The screening service did not give a clear answer: ${reason}`);
    this.name = 'ScreeningServiceError';
  }
}

/**
 * What the service says about the addresses of a call:
 * - `accepted`: it cleared all of them, and the first of these answers gets too old at `expiresAtMs`.
 * - `refused`: it did not clear this one. It may not have been asked about the others.
 * - `too-many`: the relay request has already needed so many answers that it is not worth more.
 */
export type ServiceVerdict =
  | { status: 'accepted'; expiresAtMs?: number }
  | { status: 'refused'; address: Hex }
  | { status: 'too-many' };

// eslint-disable-next-line camelcase
const answerSchema = z.object({ is_compliant: z.boolean() });

/**
 * Asks a service of the operator about the addresses of a call, one by one. An address is only cleared by an HTTP status
 * 2xx whose JSON has `is_compliant: true`. Anything that is not a clear answer is an error.
 *
 * Its URL can be on a private network, so it does not go through the client for the servers that apps choose.
 */
export class ScreeningService {
  private readonly limits: ScreeningServiceLimits;
  private readonly answers = new LruMap<Hex, { isCompliant: boolean; expiresAt: number }>(MAX_CACHED_ANSWERS);
  /** Number of answers that each relay request took. */
  private readonly answerCounts = new LruMap<string, number>(MAX_COUNTED_REQUESTS);

  constructor(
    private readonly config: ScreeningServiceConfig,
    private readonly dateProvider: DateProvider,
    limits: Partial<ScreeningServiceLimits> & Pick<ScreeningServiceLimits, 'maxAnswersPerRequest'>,
  ) {
    this.limits = { ...DEFAULT_SCREENING_SERVICE_LIMITS, ...limits };
  }

  /**
   * Asks about the addresses that it does not know yet. Stops at the first one that is refused, or without an answer.
   * @param requestId - The relay request whose execution needs them. The answers count for its limit. Without one, there is
   *   no limit, and the caller must not ask too often.
   * @throws ScreeningServiceError if there is no clear answer about one.
   */
  public async screen(
    requestId: string | undefined,
    addresses: readonly Hex[],
    signal?: AbortSignal,
  ): Promise<ServiceVerdict> {
    const now = this.dateProvider.now();
    // Those that it still has to ask for get old later than this.
    let expiresAtMs = now + this.limits.answerTtlMs;
    const pending: Hex[] = [];
    for (const address of addresses) {
      const answer = this.answers.get(address);
      if (!answer || answer.expiresAt <= now) {
        pending.push(address);
      } else if (!answer.isCompliant) {
        return { status: 'refused', address };
      } else {
        expiresAtMs = Math.min(expiresAtMs, answer.expiresAt);
      }
    }
    if (requestId !== undefined && this.getAnswerCount(requestId) + pending.length > this.limits.maxAnswersPerRequest) {
      return { status: 'too-many' };
    }
    const address = await this.findRefused(requestId, pending, signal);
    return address ? { status: 'refused', address } : { status: 'accepted', expiresAtMs };
  }

  /** Whether the last answer about an address, if it is not too old, did not clear it. Does not ask. */
  public isRefused(address: Hex): boolean {
    const known = this.answers.get(address);
    return known !== undefined && !known.isCompliant && known.expiresAt > this.dateProvider.now();
  }

  private getAnswerCount(requestId: string): number {
    return this.answerCounts.get(requestId) ?? 0;
  }

  private async findRefused(
    requestId: string | undefined,
    pending: Hex[],
    signal?: AbortSignal,
  ): Promise<Hex | undefined> {
    const { callTimeoutMs, concurrency } = this.limits;
    const done = new AbortController();
    const timeout = AbortSignal.timeout(callTimeoutMs);
    const anySignal = AbortSignal.any([done.signal, timeout, ...(signal ? [signal] : [])]);
    let end: { refused: Hex } | { error: unknown } | undefined;

    const askInTurn = async () => {
      for (let address = pending.shift(); address && !end; address = pending.shift()) {
        try {
          const isCompliant = await this.ask(address, anySignal);
          this.answers.set(address, { isCompliant, expiresAt: this.dateProvider.now() + this.limits.answerTtlMs });
          if (requestId !== undefined) {
            this.answerCounts.set(requestId, this.getAnswerCount(requestId) + 1);
          }
          if (isCompliant) {
            continue;
          }
          end ??= { refused: address };
        } catch (error) {
          end ??= { error };
        }
        done.abort();
      }
    };
    await Promise.all(times(concurrency, askInTurn));

    const result = end as { refused: Hex } | { error: unknown } | undefined;
    if (!result) {
      return undefined;
    } else if ('refused' in result) {
      return result.refused;
    }
    signal?.throwIfAborted();
    throw timeout.aborted ? new ScreeningServiceError(`it took more than ${callTimeoutMs}ms`, true) : result.error;
  }

  private async ask(address: Hex, signal: AbortSignal): Promise<boolean> {
    try {
      return await this.askOnce(address, signal);
    } catch (err) {
      if (!(err instanceof ScreeningServiceError) || !err.canRetry) {
        throw err;
      }
    }
    await sleep(this.limits.retryDelayMs);
    return this.askOnce(address, signal);
  }

  private async askOnce(address: Hex, signal: AbortSignal): Promise<boolean> {
    const { url, apiKey, chain, verificationHash } = this.config;
    const body = {
      from: address,
      ...(chain === undefined ? {} : { chain }),
      // eslint-disable-next-line camelcase
      ...(verificationHash === undefined ? {} : { verification_hash: verificationHash }),
    };
    const limits = { timeoutMs: this.limits.requestTimeoutMs, maxBytes: MAX_ANSWER_BYTES, signal };
    const headers = apiKey ? { 'x-api-key': apiKey.getValue() } : undefined;
    const { status, body: text } = await postJson(url.getValue(), body, limits, headers).catch(err => {
      throw err instanceof HttpPostError ? new ScreeningServiceError(err.message, err.canRetry) : err;
    });
    if (status < 200 || status > 299) {
      throw new ScreeningServiceError(`HTTP status ${status}`, status === 429 || status >= 500);
    }
    const answer = answerSchema.safeParse(parseJson(text));
    if (!answer.success) {
      throw new ScreeningServiceError('its answer does not have a boolean is_compliant', false);
    }
    return answer.data.is_compliant;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
