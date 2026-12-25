import { isAlreadyKnownTxError } from '@aztec-labs/ethereum/client';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { redactFromError } from '@aztec-labs/ethereum/utils';
import type { SecretValue } from '@aztec-labs/foundation/config';
import { execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import { getErrorCause } from '@aztec-labs/foundation/types';
import { type Hex, RpcRequestError, keccak256, numberToHex, stringToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';

import { describeError } from './errors.js';
import type { RelayPublisherLease, SignedTransaction, UnsentTransaction } from './publisher-lease.js';
import type { RelayRoute } from './sender-config.js';

/** Short enough for the relayer to stop in time, and for the transaction to reach the next block. */
const DELIVERY_TIMEOUT_MS = 3000;
const MAX_REASON_LENGTH = 200;
/** Shorter parts of a URL are words like `v2` or `fast`. */
const MIN_CREDENTIAL_LENGTH = 6;

/** Longer than a hash, so it could be part of a signed transaction. */
const LONG_HEX = /(0x)?[0-9a-f]{65,}/gi;

/**
 * What the endpoint said about a transaction. Only for logs and metrics, since **none of these says whether it will be
 * mined**.
 */
export type Delivery =
  | { status: 'accepted' }
  /** The endpoint answered with an error. */
  | { status: 'refused'; reason: string }
  /** There was no answer, or not a valid one. */
  | { status: 'unknown'; reason: string };

/**
 * Signs the transactions for a route, and takes them there. Both are here so that what is signed for a private endpoint
 * cannot be given to anyone else.
 */
export interface RelayTransport {
  /** Whether a transaction with the same nonce as an earlier one has to pay more. */
  readonly hasMempool: boolean;

  /** Signs a transaction and records it in the journal. */
  sign(lease: RelayPublisherLease, tx: UnsentTransaction): Promise<SignedTransaction>;

  /** Offers a signed transaction to the endpoint once, and waits a limited time for the answer. Never throws. */
  deliver(tx: SignedTransaction, signal: AbortSignal): Promise<Delivery>;
}

/** Creates the transport of a route. */
export function createRelayTransport(route: RelayRoute, client: ViemPublicClient): RelayTransport {
  return route.type === 'private' ? new PrivateTransport(route.url) : new MempoolTransport(client);
}

/** Sends through the L1 RPC of the node, where everyone can see the transactions. Cannot sign for mainnet. */
export class MempoolTransport implements RelayTransport {
  public readonly hasMempool = true;

  constructor(private readonly client: ViemPublicClient) {}

  public sign(lease: RelayPublisherLease, tx: UnsentTransaction): Promise<SignedTransaction> {
    return lease.signForMempool(tx);
  }

  public deliver({ serializedTransaction }: SignedTransaction, signal: AbortSignal): Promise<Delivery> {
    return toDelivery(serializedTransaction, signal, async () => {
      try {
        await this.client.sendRawTransaction({ serializedTransaction });
      } catch (err) {
        if (!isAlreadyKnownTxError(err)) {
          throw err;
        }
      }
    });
  }
}

const privateAnswerSchema = z.union([
  z.object({ error: z.object({ code: z.number(), message: z.string() }) }),
  z.object({ result: z.string() }),
]);

/** The endpoint answered with a JSON-RPC error. */
class PrivateEndpointError extends Error {
  constructor(code: number, message: string) {
    super(`Error ${code}: ${message}`);
    this.name = 'PrivateEndpointError';
  }
}

/**
 * Sends to a private endpoint with the API of Flashbots Protect. Uses `eth_sendPrivateTransaction`, since an ordinary RPC
 * that was configured by mistake does not have it, and would show to everyone what it gets by `eth_sendRawTransaction`.
 */
export class PrivateTransport implements RelayTransport {
  public readonly hasMempool = false;

  /** Identifies the sender of the requests, as the endpoint demands. It holds no funds, and changes on each start. */
  private readonly identity = privateKeyToAccount(generatePrivateKey());

  constructor(
    private readonly url: SecretValue<string>,
    private readonly timeoutMs = DELIVERY_TIMEOUT_MS,
  ) {}

  public sign(lease: RelayPublisherLease, tx: UnsentTransaction): Promise<SignedTransaction> {
    return lease.signPrivate({ ...tx, provider: 'private-rpc' });
  }

  public deliver({ attempt, serializedTransaction }: SignedTransaction, signal: AbortSignal): Promise<Delivery> {
    const params = {
      tx: serializedTransaction,
      maxBlockNumber: numberToHex(attempt.target.blockNumber),
      // Shares it with all builders, and only its hash with others, who could otherwise copy the call.
      preferences: { fast: true, privacy: { hints: ['hash'] } },
    };
    return toDelivery(
      serializedTransaction,
      signal,
      signal => this.request('eth_sendPrivateTransaction', [params], signal),
      this.timeoutMs,
    );
  }

  private async request(method: string, params: unknown[], signal: AbortSignal): Promise<void> {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const signature = await this.identity.signMessage({ message: keccak256(stringToHex(body)) });
    const response = await fetch(this.url.getValue(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-flashbots-signature': `${this.identity.address}:${signature}`,
      },
      body,
      // Following a redirect would give the transaction to another server.
      redirect: 'error',
      signal,
    });
    const answer = privateAnswerSchema.safeParse(await response.json().catch(() => undefined));
    if (answer.success && 'error' in answer.data) {
      const { code, message } = answer.data.error;
      throw new PrivateEndpointError(code, this.redactUrl(message));
    }
    if (!response.ok || !answer.success) {
      throw new Error(`The endpoint did not give a valid answer (HTTP status ${response.status})`);
    }
  }

  /** Leaves out an answer that repeats any part of the URL, since each can be a credential. */
  private redactUrl(message: string): string {
    const { hostname, pathname, search } = new URL(this.url.getValue());
    const parts = [hostname, ...pathname.split('/'), ...search.slice(1).split(/[&=]/)];
    const hasPart = parts.some(
      part => part.length >= MIN_CREDENTIAL_LENGTH && message.toLowerCase().includes(part.toLowerCase()),
    );
    return hasPart ? '[redacted]' : message;
  }
}

/** Says what became of a request, without the transaction or any URL, which an error can mention. */
async function toDelivery(
  serializedTransaction: Hex,
  signal: AbortSignal,
  send: (signal: AbortSignal) => Promise<void>,
  timeoutMs = DELIVERY_TIMEOUT_MS,
): Promise<Delivery> {
  try {
    await executeTimeout(
      timeoutSignal => {
        const either = AbortSignal.any([signal, timeoutSignal]);
        return execWithSignal(() => send(either), either);
      },
      timeoutMs,
      'delivery of a relay transaction',
    );
    return { status: 'accepted' };
  } catch (err) {
    redactFromError(err, serializedTransaction);
    const reason = describeError(err).replace(LONG_HEX, '[redacted]').slice(0, MAX_REASON_LENGTH);
    const isAnswer = err instanceof PrivateEndpointError || getErrorCause(err, RpcRequestError) !== undefined;
    return { status: isAnswer ? 'refused' : 'unknown', reason };
  }
}
