import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { Logger } from '@aztec-labs/foundation/log';
import {
  type DebitCall,
  type ExecutionPayload,
  type IssuedRelayRequest,
  RelayCodecError,
  type RelayDeployment,
  decodeRequestPayload,
  findIssuedRequests,
  indexDebitCalls,
  unpackRelayTerms,
  validateDispatch,
} from '@aztec-labs/relay-lib';
import type { Tx, TxEffect, TxHash } from '@aztec-labs/stdlib/tx';

import type { CapturedPayload } from './request-store.js';

/** What the effects of a transaction say about its requests. */
export type FoundRequests = {
  requests: IssuedRelayRequest[];
  /** Why each of the other request events is not one. */
  rejectedReasons: string[];
};

/** Finds the requests that a transaction issued. Never throws, whatever the transaction has. */
export async function findRequests(
  effects: TxEffect,
  deployment: RelayDeployment,
  log: Logger,
): Promise<FoundRequests> {
  try {
    const { requests, rejected } = await findIssuedRequests(effects, deployment);
    return { requests, rejectedReasons: rejected.map(({ reason }) => reason) };
  } catch (err) {
    log.error('Unexpected error looking for relay requests in a transaction', err, { txHash: effects.txHash });
    return { requests: [], rejectedReasons: ['unexpected_error'] };
  }
}

/** Returns what is known about the payload of a request without its full transaction. */
export function getPayloadWithoutTx({ core }: IssuedRelayRequest): CapturedPayload {
  return core.payloadHash.isZero() ? { status: 'none' } : { status: 'awaiting' };
}

/** Indexes the first surviving debit call per request ID in a transaction. Never throws. */
export function indexTransactionDebits(
  tx: Tx,
  effects: Pick<TxEffect, 'revertCode'>,
  deployment: RelayDeployment,
  log: Logger,
): Map<string, DebitCall & { id: Fr }> {
  try {
    return indexDebitCalls(tx, effects, deployment);
  } catch (err) {
    log.error('Unexpected error reading debit calls of a transaction', err, { txHash: tx.txHash });
    return new Map();
  }
}

/**
 * Validates payload fields against the request commitment and dispatch rules, returning the durable fields and the
 * decoded payload on success. Never throws, whatever the fields contain.
 */
export function capturePayloadFields(
  request: Pick<IssuedRelayRequest, 'id' | 'core'>,
  fields: Fr[] | undefined,
  txHash: TxHash,
  log: Logger,
): { captured: CapturedPayload; payload?: ExecutionPayload } {
  if (request.core.payloadHash.isZero()) {
    return { captured: { status: 'none' } };
  }
  if (!fields) {
    return { captured: { status: 'unavailable', reason: 'invalid', detail: 'missing_payload' } };
  }
  let reason: 'invalid' | 'unsupported' = 'invalid';
  try {
    const payload = decodeRequestPayload(request.core, fields);
    reason = 'unsupported';
    if (!payload) {
      return { captured: { status: 'none' } };
    }
    validateDispatch(payload, unpackRelayTerms(request.core).maxArgsLen);
    return { captured: { status: 'available', fields }, payload };
  } catch (err) {
    if (err instanceof RelayCodecError) {
      return { captured: { status: 'unavailable', reason, detail: err.reason } };
    }
    log.error(`Unexpected error reading the payload of relay request ${request.id}`, err, { txHash });
    return { captured: { status: 'unavailable', reason } };
  }
}
