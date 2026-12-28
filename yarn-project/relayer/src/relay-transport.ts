import { isAlreadyKnownTxError } from '@aztec-labs/ethereum/client';
import { type OfferDelivery, ProtectTransport, toExitOffer } from '@aztec-labs/ethereum/private-bundles';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { redactFromError } from '@aztec-labs/ethereum/utils';
import { execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import { getErrorCause } from '@aztec-labs/foundation/types';
import { type Hex, RpcRequestError, size } from 'viem';

import { describeError } from './errors.js';
import type { RelayPublisherLease, SignedTransaction, UnsentTransaction } from './publisher-lease.js';
import type { RelayRoute } from './sender-config.js';

/** Short enough for the relayer to stop in time, and for the transaction to reach the next block. */
const DELIVERY_TIMEOUT_MS = 3000;
const MAX_REASON_LENGTH = 200;

/** Longer than a hash, so it could be part of a signed transaction. */
const LONG_HEX = /(0x)?[0-9a-f]{65,}/gi;

/**
 * What the endpoint said about a transaction. Only for logs and metrics, since **none of these says whether it will be
 * mined**.
 */
export type Delivery = Pick<OfferDelivery, 'status' | 'reason'>;

/**
 * Signs the transactions for a route, and takes them there. Both are here so that what is signed for a private endpoint
 * cannot be given to anyone else.
 */
export interface RelayTransport {
  /** Signs a transaction and records it in the journal. */
  sign(lease: RelayPublisherLease, tx: UnsentTransaction): Promise<SignedTransaction>;

  /** Offers a signed transaction to the endpoint once, and waits a limited time for the answer. Never throws. */
  deliver(tx: SignedTransaction, signal: AbortSignal): Promise<Delivery>;
}

/** Creates the transport of a route. */
export function createRelayTransport(route: RelayRoute, client: ViemPublicClient): RelayTransport {
  return route.type === 'private' ? new PrivateRelayTransport(route) : new MempoolTransport(client);
}

/** Sends through the L1 RPC of the node, where everyone can see the transactions. Cannot sign executions for mainnet. */
export class MempoolTransport implements RelayTransport {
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

/** Sends each execution alone to a private endpoint with the API of Flashbots Protect. */
export class PrivateRelayTransport implements RelayTransport {
  private readonly transport: ProtectTransport;

  constructor(endpoint: Omit<Extract<RelayRoute, { type: 'private' }>, 'type'>, timeoutMs?: number) {
    this.transport = new ProtectTransport(endpoint, timeoutMs);
  }

  public sign(lease: RelayPublisherLease, tx: UnsentTransaction): Promise<SignedTransaction> {
    const endpointIds = this.transport.getEndpointsFor({ type: 'exit', dataBytes: size(tx.data ?? '0x') });
    return lease.signPrivate({ ...tx, endpointIds });
  }

  public async deliver({ attempt, serializedTransaction }: SignedTransaction, signal: AbortSignal): Promise<Delivery> {
    const offer = toExitOffer(attempt, serializedTransaction);
    const { status, reason } = await this.transport.submit(offer, { signal });
    return { status, reason };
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
    return { status: getErrorCause(err, RpcRequestError) ? 'refused' : 'unknown', reason };
  }
}
