import type { SecretValue } from '@aztec-labs/foundation/config';
import { HttpPostError, postJson } from '@aztec-labs/foundation/http-post';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { type Hex, numberToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';

import { hashEndpointRequest, signEndpointRequest } from '../private_endpoint.js';
import type { RecordedOffer } from './offer.js';
import {
  type EndpointDelivery,
  type OfferDelivery,
  type OfferShape,
  type PrivateTransport,
  alreadyOffered,
  notSent,
  toOfferDelivery,
} from './transport.js';

/** Identifies the endpoint in logs and journals. In lowercase, so that no builder has it. */
export const PROTECT_ENDPOINT_ID = 'private-rpc';

/** Short enough for a node to stop in time, and for the transaction to reach the next block. */
const REQUEST_TIMEOUT_MS = 3000;
const MAX_ANSWER_BYTES = 16 * 1024;

const answerSchema = z.union([z.object({ error: z.object({ code: z.number() }) }), z.object({ result: z.string() })]);

/**
 * Sends single transactions to a private endpoint with the API of Flashbots Protect. An ordinary RPC that was configured by
 * mistake does not have `eth_sendPrivateTransaction`, and would show to everyone what it gets by `eth_sendRawTransaction`.
 */
export class ProtectTransport implements PrivateTransport {
  /** Identifies the sender of the requests, as the endpoint demands. It holds no funds, and changes on each start. */
  private readonly identity = privateKeyToAccount(generatePrivateKey());

  /** @param endpoint.fast - Whether the endpoint can share the transactions with more builders and searchers. */
  constructor(
    private readonly endpoint: { url: SecretValue<string>; fast: boolean },
    private readonly timeoutMs = REQUEST_TIMEOUT_MS,
    private readonly dateProvider = new DateProvider(),
  ) {}

  public getEndpointsFor({ hasExits, hasProposal }: OfferShape): string[] {
    return hasExits || hasProposal ? [] : [PROTECT_ENDPOINT_ID];
  }

  public async submit(
    recorded: RecordedOffer,
    { targetTimeMs, signal }: { targetTimeMs?: number; signal?: AbortSignal },
  ): Promise<OfferDelivery> {
    const { endpointIds, targetBlockNumber, transactions } = recorded.offer;
    if (recorded.wasOffered) {
      return alreadyOffered();
    }
    if (!endpointIds.includes(PROTECT_ENDPOINT_ID) || transactions.length !== 1) {
      return notSent('it is not for this endpoint');
    }
    if (!(targetBlockNumber > 0n)) {
      return notSent('it has no target block');
    }
    if (signal?.aborted) {
      return notSent('the sender is stopping');
    }
    const timeLeftMs = targetTimeMs === undefined ? Infinity : targetTimeMs - Math.ceil(this.dateProvider.now());
    const timeoutMs = Math.min(this.timeoutMs, timeLeftMs);
    if (!(timeoutMs > 0)) {
      return notSent('the target block is too close');
    }
    const [tx] = recorded.takeSignedTransactions();
    return toOfferDelivery([await this.send(tx, targetBlockNumber, timeoutMs, signal)]);
  }

  private async send(tx: Hex, maxBlock: bigint, timeoutMs: number, signal?: AbortSignal): Promise<EndpointDelivery> {
    const params = {
      tx,
      maxBlockNumber: numberToHex(maxBlock),
      // The endpoint has defaults for both, and its default hints show parts of the call.
      preferences: { fast: this.endpoint.fast, privacy: { hints: ['hash'] } },
    };
    const body = { jsonrpc: '2.0', id: 1, method: 'eth_sendPrivateTransaction', params: [params] };
    // `postJson` turns the body into the same text.
    const headers = await signEndpointRequest(this.identity, hashEndpointRequest(JSON.stringify(body)));
    const sentAtMs = this.dateProvider.now();
    const toDelivery = (status: EndpointDelivery['status'], reason?: string): EndpointDelivery => ({
      endpointId: PROTECT_ENDPOINT_ID,
      status,
      reason,
      sentAtMs,
      answeredAtMs: this.dateProvider.now(),
    });
    try {
      const limits = { timeoutMs, maxBytes: MAX_ANSWER_BYTES, signal };
      const { status, body: text } = await postJson(this.endpoint.url.getValue(), body, limits, headers);
      const answer = answerSchema.safeParse(tryParseJson(text));
      if (answer.success && 'error' in answer.data) {
        // Without its message, which could repeat the transaction or the URL in any form.
        return toDelivery('refused', `error ${answer.data.error.code} (HTTP status ${status})`);
      }
      return answer.success && status >= 200 && status < 300
        ? toDelivery('accepted')
        : toDelivery('unknown', `the answer is not valid (HTTP status ${status})`);
    } catch (err) {
      return toDelivery('unknown', err instanceof HttpPostError ? err.message : 'the request was interrupted');
    }
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
