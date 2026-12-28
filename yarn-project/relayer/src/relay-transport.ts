import { isAlreadyKnownTxError } from '@aztec-labs/ethereum/client';
import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { type OfferDelivery, ProtectTransport, toExitOffer } from '@aztec-labs/ethereum/private-bundles';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { redactFromError } from '@aztec-labs/ethereum/utils';
import { execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import { getErrorCause } from '@aztec-labs/foundation/types';
import { type Hex, RpcRequestError, size } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';

import { describeError } from './errors.js';
import type { RelayPublisherLease, UnsentTransaction } from './publisher-lease.js';
import type { PrivateRelayRoute, RelayRoute } from './sender-config.js';

/** Short enough for the relayer to stop in time, and for the transaction to reach the next block. */
const DELIVERY_TIMEOUT_MS = 3000;
const MAX_REASON_LENGTH = 200;

/** Longer than a hash, so it could be part of a signed transaction. */
const LONG_HEX = /(0x)?[0-9a-f]{65,}/gi;

/**
 * What the endpoint said about a transaction. **None of these says whether it will be mined**, except for `not-sent`: no
 * request with it began, so nobody has it.
 */
export type Delivery = { status: OfferDelivery['status'] | 'not-sent'; reason?: string };

/** A transaction that is in the journal, and can only go to the endpoint that it was signed for. */
export type DeliverableTransaction = {
  attempt: L1Attempt;
  /** Offers it to the endpoint, and waits a limited time for the answer. Call it once. Never throws. */
  deliver: (signal: AbortSignal) => Promise<Delivery>;
};

/** Signs the transactions for a route, and takes them there. */
export interface RelayTransport {
  /** Signs a transaction and records it in the journal, without sending it. */
  sign(
    lease: Pick<RelayPublisherLease, 'signPrivate' | 'signForMempool'>,
    tx: UnsentTransaction,
  ): Promise<DeliverableTransaction>;
}

/**
 * Creates the transport of a route.
 * @param getIdentity - Returns the account that signs the requests to a private endpoint. Defaults to a new one.
 */
export function createRelayTransport(
  route: RelayRoute,
  client: ViemPublicClient,
  getIdentity?: () => PrivateKeyAccount,
): RelayTransport {
  switch (route.type) {
    case 'private':
      return new PrivateRelayTransport(route, getIdentity);
    case 'ordinary':
      return new MempoolTransport(client);
    default: {
      // So that a route that the types do not know never makes a transaction public.
      const { type }: { type?: unknown } = route satisfies never;
      throw new Error(`There is no way to send executions with the route '${type}'`);
    }
  }
}

/** Sends through the L1 RPC of the node, where everyone can see the transactions. Cannot sign executions for mainnet. */
export class MempoolTransport implements RelayTransport {
  constructor(private readonly client: ViemPublicClient) {}

  public async sign(
    lease: Pick<RelayPublisherLease, 'signForMempool'>,
    tx: UnsentTransaction,
  ): Promise<DeliverableTransaction> {
    const { attempt, serializedTransaction } = await lease.signForMempool(tx);
    return { attempt, deliver: signal => this.deliver(serializedTransaction, signal) };
  }

  private deliver(serializedTransaction: Hex, signal: AbortSignal): Promise<Delivery> {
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

  constructor(
    { url, fast, refunds }: Pick<PrivateRelayRoute, 'url' | 'fast' | 'refunds'>,
    getIdentity?: () => PrivateKeyAccount,
    timeoutMs?: number,
  ) {
    this.transport = new ProtectTransport(
      { url, fast, getIdentity, mevRefundRecipient: refunds?.recipient },
      timeoutMs,
    );
  }

  public async sign(
    lease: Pick<RelayPublisherLease, 'signPrivate'>,
    tx: UnsentTransaction,
  ): Promise<DeliverableTransaction> {
    const endpointIds = this.transport.getEndpointsFor({ type: 'exit', dataBytes: size(tx.data ?? '0x') });
    const { attempt, serializedTransaction } = await lease.signPrivate({ ...tx, endpointIds });
    // Only one, since it gives the signed transaction once.
    const offer = toExitOffer(attempt, serializedTransaction);
    const deliver = async (signal: AbortSignal) => {
      const { status, reason, endpoints } = await this.transport.submit(offer, { signal });
      const wasSent = status !== 'refused' || endpoints.some(({ sentAtMs }) => sentAtMs !== undefined);
      return { status: wasSent ? status : ('not-sent' as const), reason };
    };
    return { attempt, deliver };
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
