import type { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { HttpPostError, postJson } from '@aztec-labs/foundation/http-post';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { Buffer } from 'buffer';
import { type Hex, isHash, numberToHex } from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';

import { signEndpointRequest } from '../private_endpoint.js';
import type { RecordedL1Bundle } from './l1_bundle_journal.js';
import type { BundleDelivery, PrivateBundleTransport } from './transport.js';

/** Longest wait for an answer, if the target block is not earlier. */
const REQUEST_TIMEOUT_MS = 3000;
/** Time between the end of a request and the target block. */
const TARGET_MARGIN_MS = 500;
/** With less time than this, a request would most likely end without an answer. */
const MIN_REQUEST_MS = 250;
/** Far above what a proof and its exits take, and below the limit of the endpoint. */
const MAX_REQUEST_BYTES = 1024 * 1024;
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

/**
 * Sends bundles with `eth_sendBundle` as BuilderNet documents it. Not for endpoints without `droppingTxHashes`, such as
 * the Flashbots relay: there, a bundle is only valid if every transaction succeeds, or if the exit is allowed to revert,
 * which would be mined and paid for. The answer of an endpoint does not say whether it knows that field.
 */
export class BuilderNetTransport implements PrivateBundleTransport {
  public readonly provider = 'buildernet';

  private readonly url: SecretValue<string>;
  private readonly identity: PrivateKeyAccount;
  private readonly dateProvider: DateProvider;
  private requestCount = 0;
  private isBusy = false;

  /** @param deps.authKey - Only signs requests. Must not be the key of an account that sends transactions. */
  constructor(deps: { url: SecretValue<string>; authKey: SecretValue<Hex>; dateProvider?: DateProvider }) {
    this.url = deps.url;
    this.identity = privateKeyToAccount(deps.authKey.getValue());
    this.dateProvider = deps.dateProvider ?? new DateProvider();
  }

  public async submit(
    recorded: RecordedL1Bundle,
    { targetTimeMs, signal }: { targetTimeMs: number; signal?: AbortSignal },
  ): Promise<BundleDelivery> {
    if (recorded.wasOffered) {
      return { status: 'unknown', reason: 'not sent, since it was already offered once' };
    }
    if (this.isBusy) {
      return notSent('another bundle is being sent');
    }
    this.isBusy = true;
    try {
      return await this.send(recorded, targetTimeMs, signal);
    } finally {
      this.isBusy = false;
    }
  }

  private async send(recorded: RecordedL1Bundle, targetTimeMs: number, signal?: AbortSignal): Promise<BundleDelivery> {
    // Builders can take a bundle without a block number, or with 0, as valid for any block.
    if (!(recorded.bundle.targetBlockNumber > 0n)) {
      return notSent('it has no target block');
    }
    const getTimeout = () =>
      Math.min(REQUEST_TIMEOUT_MS, targetTimeMs - TARGET_MARGIN_MS - Math.ceil(this.dateProvider.now()));
    if (signal?.aborted) {
      return notSent('the sender is stopping');
    }
    if (!(getTimeout() >= MIN_REQUEST_MS)) {
      return notSent('the target block is too close');
    }

    const authAddress = EthAddress.fromString(this.identity.address);
    if (recorded.bundle.transactions.some(({ sender }) => sender.equals(authAddress))) {
      return notSent('the key that signs the requests is the one of an account in it');
    }

    const id = ++this.requestCount;
    let body: object;
    let headers: Record<string, string>;
    try {
      body = this.buildRequest(id, recorded);
      // `postJson` turns the body into the same text.
      const text = JSON.stringify(body);
      if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) {
        return notSent(`it is larger than ${MAX_REQUEST_BYTES} bytes`);
      }
      headers = await signEndpointRequest(this.identity, text);
    } catch {
      // Without the error, which could have the signed bytes.
      return notSent('the request could not be signed');
    }

    const timeoutMs = getTimeout();
    if (timeoutMs < MIN_REQUEST_MS) {
      return notSent('the target block is too close');
    }
    try {
      const limits = { timeoutMs, maxBytes: MAX_ANSWER_BYTES, signal };
      return this.readAnswer(id, await postJson(this.url.getValue(), body, limits, headers));
    } catch (err) {
      return { status: 'unknown', reason: err instanceof HttpPostError ? err.message : 'the request was interrupted' };
    }
  }

  private buildRequest(id: number, recorded: RecordedL1Bundle): object {
    const { targetBlockNumber, transactions } = recorded.bundle;
    const params = {
      txs: recorded.takeSignedTransactions(),
      blockNumber: numberToHex(targetBlockNumber),
      // Leaves out an exit that fails. Never `revertingTxHashes`, which would include it, at the expense of its account.
      droppingTxHashes: transactions.filter(({ role }) => role === 'exit').map(({ hash }) => hash),
    };
    return { jsonrpc: '2.0', id, method: 'eth_sendBundle', params: [params] };
  }

  private readAnswer(id: number, { status, body }: { status: number; body: string }): BundleDelivery {
    const unknown = (problem: string): BundleDelivery => ({
      status: 'unknown',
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
        ? { status: 'accepted', bundleHash: accepted.data.bundleHash }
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
      ? { status: 'refused', reason: `error ${code} (HTTP status ${status})` }
      : unknown(`error ${code}`);
  }
}

function notSent(problem: string): BundleDelivery {
  return { status: 'refused', reason: `not sent, since ${problem}` };
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
