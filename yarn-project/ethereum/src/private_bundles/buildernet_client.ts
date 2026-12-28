import type { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { HttpPostError, postJson } from '@aztec-labs/foundation/http-post';
import { type Hex, isHash } from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';

import { signEndpointRequest } from '../private_endpoint.js';
import type { L1Builder } from './builder_settings.js';
import type { EndpointDelivery } from './transport.js';

const MAX_ANSWER_BYTES = 16 * 1024;

/** The request is not valid, or the endpoint does not have the method, so it did not look at the bundle. */
const REFUSAL_CODES = [-32700, -32600, -32601, -32602];
/** The endpoint uses this code for faults of its own too. Only the HTTP status tells them apart. */
const INTERNAL_ERROR_CODE = -32603;

const answerSchema = z.object({
  id: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const resultSchema = z.object({ bundleHash: z.custom<Hex>(value => typeof value === 'string' && isHash(value)) });
/** Without its message, which could repeat the signed transactions or the URL in any form. */
const errorSchema = z.object({ code: z.number().int() });

/** A request with `eth_sendBundle`, the same for all the endpoints that get it. */
export type BundleRequestBody = { jsonrpc: '2.0'; id: number; method: 'eth_sendBundle'; params: [object] };

/**
 * Sends requests with `eth_sendBundle` to one endpoint, as BuilderNet documents it, and says what it answered. It does not
 * retry, but the HTTP client can repeat a request to the same endpoint after HTTP 421.
 */
export class BuilderNetClient {
  public readonly id: string;
  /** Address of the key that signs the requests. */
  public readonly authAddress: EthAddress;

  private readonly url: SecretValue<string>;
  private readonly identity: PrivateKeyAccount;

  /** @param builder.authKey - Only signs requests. Must not be the key of an account that sends transactions. */
  constructor({ id, url, authKey }: Pick<L1Builder, 'id' | 'url' | 'authKey'>) {
    this.id = id;
    this.url = url;
    this.identity = privateKeyToAccount(authKey.getValue());
    this.authAddress = EthAddress.fromString(this.identity.address);
  }

  /** Returns the headers that a request needs, whose body has the given hash. */
  public sign(bodyHash: Hex): Promise<Record<string, string>> {
    return signEndpointRequest(this.identity, bodyHash);
  }

  /** Sends a request. Never throws, whether or not the endpoint got it. */
  public async send(
    body: BundleRequestBody,
    headers: Record<string, string>,
    limits: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<Pick<EndpointDelivery, 'status' | 'reason' | 'bundleHash'>> {
    try {
      const answer = await postJson(this.url.getValue(), body, { ...limits, maxBytes: MAX_ANSWER_BYTES }, headers);
      return this.readAnswer(body.id, answer);
    } catch (err) {
      return { status: 'unknown', reason: err instanceof HttpPostError ? err.message : 'the request was interrupted' };
    }
  }

  private readAnswer(id: number, { status, body }: { status: number; body: string }) {
    const unknown = (problem: string) => ({
      status: 'unknown' as const,
      reason: `${problem} (HTTP status ${status})`,
    });

    const answer = answerSchema.safeParse(tryParseJson(body));
    if (!answer.success) {
      return unknown('the answer is not valid');
    }
    const { result, error } = answer.data;
    const hasError = error !== undefined && error !== null;
    if (hasError === (result !== undefined && result !== null)) {
      return unknown('the answer has to have either a result or an error');
    }
    // An endpoint that could not read the request does not know its ID.
    if (answer.data.id !== id && !(hasError && (answer.data.id === null || answer.data.id === undefined))) {
      return unknown('the answer is for another request');
    }

    if (!hasError) {
      const accepted = resultSchema.safeParse(result);
      return accepted.success && status >= 200 && status < 300
        ? { status: 'accepted' as const, bundleHash: accepted.data.bundleHash }
        : unknown('the answer has no bundle hash');
    }
    const parsed = errorSchema.safeParse(error);
    if (!parsed.success) {
      return unknown('the error in the answer is not valid');
    }
    const { code } = parsed.data;
    const isRefusal =
      (REFUSAL_CODES.includes(code) && [200, 400, 404].includes(status)) ||
      (code === INTERNAL_ERROR_CODE && [400, 403].includes(status));
    return isRefusal
      ? { status: 'refused' as const, reason: `error ${code} (HTTP status ${status})` }
      : unknown(`error ${code}`);
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
