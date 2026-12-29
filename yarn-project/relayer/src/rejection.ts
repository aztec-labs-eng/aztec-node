import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { RelayCodecError, type RelayErrorReason } from '@aztec-labs/relay-lib';
import type { Hex } from 'viem';

import { describeError } from './errors.js';

const MAX_MESSAGE_LENGTH = 500;

/**
 * When a rejected request can have another result:
 * - `never`: only if another L2 block includes the request, so stop working on it.
 * - `when-proven`: once the node sees a proof of the L2 block in `awaitedBlock`, or prunes any block, since a prune can
 *   move the message to an earlier one.
 * - `new-state`: with the state of a later L1 block.
 * - `after-error`: at any time, since something failed before the answer was known. Wait longer after each failure.
 */
export type RelayRetry = 'never' | 'when-proven' | 'new-state' | 'after-error';

export const RELAY_REJECTION_CODES = [
  'invalid-request',
  'app-not-allowed',
  'payload-not-allowed',
  'expired',
  'already-executed',
  'unknown-executor',
  'message-not-found',
  'not-proven',
  'root-mismatch',
  'lookup-failed',
  'fee-cap-too-low',
  'insufficient-funds',
  'target-reverted',
  'executor-reverted',
  'screened-out',
  'screening-failed',
  'unprofitable',
  'spend-limit',
  'stale',
  'simulation-unsupported',
  'unavailable',
] as const;

/**
 * Why a request cannot be executed now:
 * - `invalid-request`: no call can be built from it. `reason` has the details.
 * - `app-not-allowed`: the operator does not execute the requests of its app.
 * - `payload-not-allowed`: nor its kind of payload, those for its Oxide portal, or those that need its server.
 * - `expired`: its deadline is before the next L1 block. The store closes it once that is final.
 * - `already-executed`: the executor has a receipt for it. Can be retried until that receipt is in a final block.
 * - `unknown-executor`: the vault has no executor for its authority ID.
 * - `message-not-found`: a message of another transaction is not there, at least for now.
 * - `not-proven`: L1 has no root that covers one of its messages, or the node or this state has not seen it.
 * - `root-mismatch`: L1 has another root than the one that the node just found there.
 * - `lookup-failed`: the server or the L1 contract that has some of its arguments did not give them.
 * - `fee-cap-too-low`: the next L1 block cannot include a transaction with these fees.
 * - `insufficient-funds`: the sender cannot pay for the transaction.
 * - `target-reverted`: the target of the request rejected the call. `revertData` has the start of what it returned.
 * - `executor-reverted`: the executor rejected the call, for example because the target has no code.
 * - `screened-out`: the screener refused it.
 * - `screening-failed`: the screener could not tell, because its service or the traces of L1 do not work.
 * - `unprofitable`: it does not earn the minimum of the operator at the current prices.
 * - `spend-limit`: what it can cost does not fit in what the operator accepts to have in flight.
 * - `stale`: the call was for another L1 block, L2 block or sender than the current one, or the store does not hold the
 *   request to execute it.
 * - `simulation-unsupported`: the L1 RPC cannot simulate the call as it would be mined.
 * - `unavailable`: L1 or the node did not answer.
 */
export type RelayRejectionCode = (typeof RELAY_REJECTION_CODES)[number];

type RejectionDetails = {
  reason?: RelayErrorReason;
  /** The L2 block that has to be proven. */
  awaitedBlock?: BlockNumber;
  /** Least time to wait, whatever the relayer would wait after an error. */
  retryAfterMs?: number;
  /** Whether nothing was tried, because the relayer has too many requests to servers at the moment. */
  isBusy?: boolean;
  /** The next L1 block would need a base fee as low as this for another result, unless something else changes. */
  maxBaseFee?: bigint;
  /** Whether it does not fit even with nothing else in flight, so it has to wait for cheaper gas or a higher limit. */
  exceedsWholeLimit?: boolean;
  /** At most 256 bytes, chosen by the target. */
  revertData?: Hex;
};

/** Why a request cannot be executed now, and when to try again. */
export type RelayRejection = RejectionDetails & {
  code: RelayRejectionCode;
  retry: RelayRetry;
  /** For logs. Has no URLs, and nothing long that a request or its target chose. */
  message: string;
};

/** What a step of the execution of a request returns. These steps never throw. */
export type RelayResult<T> = { status: 'ok'; value: T } | { status: 'rejected'; rejection: RelayRejection };

/** Ends a step from within. {@link toRelayResult} turns it into a result. */
export class RelayRejectedError extends Error {
  constructor(
    public readonly code: RelayRejectionCode,
    public readonly retry: RelayRetry,
    message: string,
    public readonly details: RejectionDetails = {},
  ) {
    super(message);
    this.name = 'RelayRejectedError';
  }
}

/** Runs a step, and returns whatever it throws as a rejection. */
export async function toRelayResult<T>(step: () => Promise<T>): Promise<RelayResult<T>> {
  try {
    return { status: 'ok', value: await step() };
  } catch (err) {
    return { status: 'rejected', rejection: toRejection(err) };
  }
}

/** Returns the value of a step that worked. If it did not, ends the step that called this, for the same reason. */
export function unwrapRelayResult<T>(result: RelayResult<T>): T {
  if (result.status === 'rejected') {
    const { code, retry, message, ...details } = result.rejection;
    throw new RelayRejectedError(code, retry, message, details);
  }
  return result.value;
}

function toRejection(err: unknown): RelayRejection {
  const message = describeError(err).slice(0, MAX_MESSAGE_LENGTH);
  if (err instanceof RelayRejectedError) {
    return { code: err.code, retry: err.retry, message, ...err.details };
  }
  if (err instanceof RelayCodecError) {
    return { code: 'invalid-request', retry: 'never', message, reason: err.reason };
  }
  return { code: 'unavailable', retry: 'after-error', message };
}
