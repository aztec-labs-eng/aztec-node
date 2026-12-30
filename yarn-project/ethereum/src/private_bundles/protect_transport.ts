import type { SecretValue } from '@aztec-labs/foundation/config';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { HttpPostError, postJson } from '@aztec-labs/foundation/http-post';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { type Hex, numberToHex } from 'viem';
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';

import type { RecordedOffer } from './offer.js';
import { createSignedRequest, tryParseJson } from './signed_request.js';
import {
  type EndpointDelivery,
  type EndpointErrorCause,
  type IL1BuilderMetrics,
  type OfferDelivery,
  type OfferShape,
  type PrivateTransport,
  alreadyOffered,
  getEndpointErrorCause,
  getSendProblem,
  notSent,
  toOfferDelivery,
} from './transport.js';

/** Identifies the endpoint in logs and journals. In lowercase, so that no builder has it. */
export const PROTECT_ENDPOINT_ID = 'private-rpc';

/** Short enough for a node to stop in time. Does not end with the target block, as for the builders. */
const REQUEST_TIMEOUT_MS = 3000;
const MAX_ANSWER_BYTES = 16 * 1024;

const answerSchema = z.union([
  z.object({ error: z.object({ code: z.number(), message: z.unknown().optional() }) }),
  z.object({ result: z.string() }),
]);

/**
 * Part of the MEV refund to ask for, in percent, which are the shares that Flashbots documents for each mode. The rest goes
 * to the block, so a larger share would make the transaction less likely to be mined.
 */
const MEV_REFUND_PERCENT = { standard: 90, fast: 50 };

/** An endpoint with the API of Flashbots Protect, and what to ask of it. */
export type ProtectEndpoint = {
  url: SecretValue<string>;
  /** Whether the endpoint can share the transactions with more builders and searchers. */
  fast: boolean;
  /**
   * Returns the account that identifies the sender of the requests, which needs no funds. Without it, there is a new one for
   * each transport, which nobody can use later.
   */
  getIdentity?: () => PrivateKeyAccount;
  /** Gets the MEV refunds, in place of whoever signs the request. Only for Flashbots, since others may not take it. */
  mevRefundRecipient?: EthAddress;
};

/**
 * Sends single transactions to a private endpoint with the API of Flashbots Protect. An ordinary RPC that was configured by
 * mistake does not have `eth_sendPrivateTransaction`, and would show to everyone what it gets by `eth_sendRawTransaction`.
 */
export class ProtectTransport implements PrivateTransport {
  private readonly getIdentity: () => PrivateKeyAccount;

  constructor(
    private readonly endpoint: ProtectEndpoint,
    private readonly timeoutMs = REQUEST_TIMEOUT_MS,
    private readonly dateProvider = new DateProvider(),
    private readonly metrics?: IL1BuilderMetrics,
  ) {
    this.getIdentity = endpoint.getIdentity ?? useNewIdentity();
  }

  public getEndpointsFor({ hasExits, hasProposal }: OfferShape): string[] {
    return hasExits || hasProposal ? [] : [PROTECT_ENDPOINT_ID];
  }

  public async submit(
    recorded: RecordedOffer,
    { targetTimeMs = Infinity, signal }: { targetTimeMs?: number; signal?: AbortSignal },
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
    const problem = getSendProblem({ targetTimeMs, signal }, this.dateProvider.now());
    if (problem) {
      return notSent(problem);
    }
    const [tx] = recorded.takeSignedTransactions();
    const request = await this.createRequest(tx, targetBlockNumber);
    const lateProblem = getSendProblem({ targetTimeMs, signal }, this.dateProvider.now());
    if (lateProblem) {
      return notSent(lateProblem, [], 'taken-not-sent');
    }
    const delivery = await this.send(request, signal);
    this.metrics?.recordAnswer(delivery.endpointId, delivery.status, delivery.cause);
    return toOfferDelivery([delivery]);
  }

  private createRequest(tx: Hex, maxBlock: bigint): ReturnType<typeof createSignedRequest> {
    const { fast, mevRefundRecipient } = this.endpoint;
    const percent = fast ? MEV_REFUND_PERCENT.fast : MEV_REFUND_PERCENT.standard;
    const params = {
      tx,
      maxBlockNumber: numberToHex(maxBlock),
      preferences: {
        // The endpoint has defaults for both, and its default hints show parts of the call.
        fast,
        privacy: { hints: ['hash'] },
        ...(mevRefundRecipient && {
          validity: { refund: [{ address: mevRefundRecipient.toChecksumString(), percent }] },
        }),
      },
    };
    return createSignedRequest(this.getIdentity(), 'eth_sendPrivateTransaction', [params]);
  }

  private async send(
    { body, headers }: Awaited<ReturnType<typeof createSignedRequest>>,
    signal?: AbortSignal,
  ): Promise<EndpointDelivery> {
    const sentAtMs = this.dateProvider.now();
    const toDelivery = (
      status: EndpointDelivery['status'],
      reason?: string,
      cause?: EndpointErrorCause,
    ): EndpointDelivery => ({
      endpointId: PROTECT_ENDPOINT_ID,
      status,
      reason,
      cause,
      sentAtMs,
      answeredAtMs: this.dateProvider.now(),
    });
    try {
      const limits = { timeoutMs: this.timeoutMs, maxBytes: MAX_ANSWER_BYTES, signal };
      const { status, body: text } = await postJson(this.endpoint.url.getValue(), body, limits, headers);
      const answer = answerSchema.safeParse(tryParseJson(text));
      if (answer.success && 'error' in answer.data) {
        const { code, message } = answer.data.error;
        const cause = getEndpointErrorCause(message);
        return toDelivery('refused', `error ${code}, ${cause} (HTTP status ${status})`, cause);
      }
      return answer.success && status >= 200 && status < 300
        ? toDelivery('accepted')
        : toDelivery('unknown', `the answer is not valid (HTTP status ${status})`);
    } catch (err) {
      return toDelivery('unknown', err instanceof HttpPostError ? err.message : 'the request was interrupted');
    }
  }
}

function useNewIdentity(): () => PrivateKeyAccount {
  const identity = privateKeyToAccount(generatePrivateKey());
  return () => identity;
}
