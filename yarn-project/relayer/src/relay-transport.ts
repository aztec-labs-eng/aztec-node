import { isAlreadyKnownTxError } from '@aztec-labs/ethereum/client';
import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import {
  type OfferDelivery,
  type PrivateTransport,
  ProtectTransport,
  getOfferDeliveryStage,
  toExitOffer,
} from '@aztec-labs/ethereum/private-bundles';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { redactFromError } from '@aztec-labs/ethereum/utils';
import { type DateProvider, execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import { getErrorCause } from '@aztec-labs/foundation/types';
import { type Hex, RpcRequestError, size } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';

import { describeError } from './errors.js';
import type { CanonicalL1State } from './l1-state.js';
import type { RelayPublisherLease, UnsentTransaction } from './publisher-lease.js';
import { RelayRejectedError } from './rejection.js';
import type { ProtectRelayRoute, RelayRoute } from './sender-config.js';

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
  /**
   * Signs a transaction and records it in the journal, without sending it.
   * @param state - The one on which it was simulated.
   */
  sign(
    lease: Pick<RelayPublisherLease, 'signPrivate' | 'signForMempool'>,
    tx: UnsentTransaction,
    state: Pick<CanonicalL1State, 'nextBlock'>,
  ): Promise<DeliverableTransaction>;
}

export type RelayTransportDeps = {
  /** The L1 RPC of the node. Only for the route `ordinary`. */
  client: ViemPublicClient;
  /** Returns the account that signs the requests to the endpoint of the route `private`. Defaults to a new one. */
  getIdentity?: () => PrivateKeyAccount;
  /** Length of an L1 slot, in seconds. */
  slotDurationS: number;
  dateProvider: DateProvider;
};

/** Creates the transport of a route. */
export function createRelayTransport(
  route: RelayRoute,
  { client, getIdentity, slotDurationS, dateProvider }: RelayTransportDeps,
): RelayTransport {
  switch (route.type) {
    case 'protect':
      return createProtectRelayTransport(route, getIdentity);
    case 'builders':
      return new PrivateRelayTransport(route.transport, timestamp =>
        getReachableSlotTimeMs(timestamp, slotDurationS, dateProvider.now()),
      );
    case 'public':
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

/** Sends each execution alone to private endpoints. */
export class PrivateRelayTransport implements RelayTransport {
  /**
   * @param getTargetTimeMs - Returns until when an endpoint can take a transaction, from the timestamp of the next L1
   *   block in seconds.
   */
  constructor(
    private readonly transport: PrivateTransport,
    private readonly getTargetTimeMs: (nextTimestamp: bigint) => number,
  ) {}

  public async sign(
    lease: Pick<RelayPublisherLease, 'signPrivate'>,
    tx: UnsentTransaction,
    { nextBlock }: Pick<CanonicalL1State, 'nextBlock'>,
  ): Promise<DeliverableTransaction> {
    const dataBytes = size(tx.data ?? '0x');
    const endpointIds = this.transport.getEndpointsFor({ type: 'exit', dataBytes });
    if (endpointIds.length === 0) {
      throw new RelayRejectedError('unavailable', 'after-error', `No endpoint takes a call with ${dataBytes} bytes`);
    }
    const { attempt, serializedTransaction } = await lease.signPrivate({ ...tx, endpointIds });
    // Only one, since it gives the signed transaction once.
    const offer = toExitOffer(attempt, serializedTransaction);
    const deliver = async (signal: AbortSignal) => {
      const delivery = await this.transport.submit(offer, {
        targetTimeMs: this.getTargetTimeMs(nextBlock.timestamp),
        signal,
      });
      const wasSent = delivery.status !== 'refused' || getOfferDeliveryStage(delivery) === 'maybe-sent';
      return { status: wasSent ? delivery.status : ('not-sent' as const), reason: delivery.reason };
    };
    return { attempt, deliver };
  }
}

/** Creates the transport to an endpoint with the API of Flashbots Protect. */
export function createProtectRelayTransport(
  { url, fast, mevRefundRecipient }: Pick<ProtectRelayRoute, 'url' | 'fast' | 'mevRefundRecipient'>,
  getIdentity?: () => PrivateKeyAccount,
  timeoutMs?: number,
): PrivateRelayTransport {
  const endpoint = { url, fast, getIdentity, mevRefundRecipient };
  // The endpoint tries until the last block of each transaction, so it does not matter when the next one is.
  return new PrivateRelayTransport(new ProtectTransport(endpoint, timeoutMs), () => Infinity);
}

/** With less time than this until a slot, it could start before the request is signed, and then nothing would be sent. */
const MIN_TIME_TO_SLOT_MS = 750;

/**
 * Returns the time of the first L1 slot that a transaction for the next block can still reach. If slots are missed, or the
 * next one is too close, the block can be in a later one.
 */
function getReachableSlotTimeMs(nextTimestamp: bigint, slotDurationS: number, nowMs: number): number {
  const nextMs = Number(nextTimestamp) * 1000;
  const slotMs = slotDurationS * 1000;
  const missingMs = nowMs + MIN_TIME_TO_SLOT_MS - nextMs;
  return nextMs + Math.max(0, Math.ceil(missingMs / slotMs)) * slotMs;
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
