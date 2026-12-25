import type { Logger } from '@aztec-labs/foundation/log';
import {
  type IssuedRelayRequest,
  RelayCodecError,
  type RelayDeployment,
  decodeRequestPayload,
  findIssuedRequests,
  findPayloadFields,
  unpackRelayTerms,
  validateDispatch,
} from '@aztec-labs/relay-lib';
import type { Tx, TxEffect } from '@aztec-labs/stdlib/tx';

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

/**
 * Reads the payload of a request from the transaction that issued it, and checks that it is the one that the request
 * commits to and that a relayer of this version can execute it. Never throws, whatever the transaction has.
 */
export function readPayload(
  request: Pick<IssuedRelayRequest, 'id' | 'core'>,
  tx: Tx,
  effects: Pick<TxEffect, 'revertCode'>,
  deployment: RelayDeployment,
  log: Logger,
): CapturedPayload {
  if (request.core.payloadHash.isZero()) {
    return { status: 'none' };
  }
  let reason: 'invalid' | 'unsupported' = 'invalid';
  try {
    const fields = findPayloadFields(request, tx, effects, deployment);
    const payload = decodeRequestPayload(request.core, fields);
    reason = 'unsupported';
    if (payload) {
      validateDispatch(payload, unpackRelayTerms(request.core).maxArgsLen);
    }
    return { status: 'available', fields };
  } catch (err) {
    if (err instanceof RelayCodecError) {
      return { status: 'unavailable', reason, detail: err.reason };
    }
    log.error(`Unexpected error reading the payload of relay request ${request.id}`, err, { txHash: tx.txHash });
    return { status: 'unavailable', reason };
  }
}
