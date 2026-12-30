import { DomainSeparator } from '@aztec-labs/constants';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EventSelector } from '@aztec-labs/stdlib/abi';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeLogTag } from '@aztec-labs/stdlib/hash';
import type { PublicLog } from '@aztec-labs/stdlib/logs';
import type { Tx, TxEffect } from '@aztec-labs/stdlib/tx';

import { type RelayDeployment, computeLedgerMessageLeaf, computeRelayRequestId } from './commitments.js';
import { type RelayCore, relayCoreFromFields } from './core.js';
import { type DebitCall, decodeDebitCalldata } from './debit_call.js';
import { RelayCodecError } from './errors.js';
import { RELAY_DEBIT_SELECTOR_V1, RELAY_REQUESTED_EVENT_SELECTOR_V1 } from './ledger.js';

/** A request that the ledger issued in a transaction, with what it takes to settle it. */
export type IssuedRelayRequest = {
  id: Fr;
  core: RelayCore;
  /** Hash of the message by which the ledger sends the ID to the vault. */
  messageHash: Fr;
  /** Index of that message among the L2-to-L1 messages of the transaction. */
  messageIndex: number;
};

/** The public calls of a transaction. */
export type TxPublicCalls = Pick<
  Tx,
  'getNonRevertiblePublicCallRequestsWithCalldata' | 'getRevertiblePublicCallRequestsWithCalldata'
>;

/** Returns the fields of each event of a type that the ledger emitted, without the tag that they start with. */
export async function getLedgerEvents(
  publicLogs: PublicLog[],
  ledger: AztecAddress,
  selector: EventSelector,
): Promise<Fr[][]> {
  const logs = publicLogs.filter(log => log.contractAddress.equals(ledger));
  if (logs.length === 0) {
    return [];
  }
  const tag = await computeLogTag(selector.toField(), DomainSeparator.EVENT_LOG_TAG);
  return logs.filter(log => log.fields.at(0)?.equals(tag)).map(log => log.fields.slice(1));
}

/**
 * Finds the requests that a transaction issued, from its effects alone. Each one needs an event of the ledger, and the
 * message with its ID from the ledger to the vault. Withdrawals are not requests, and are ignored.
 * @returns The requests, and why each of the other `RelayRequested` events of the ledger is not one.
 */
export async function findIssuedRequests(
  { publicLogs, l2ToL1Msgs }: Pick<TxEffect, 'publicLogs' | 'l2ToL1Msgs'>,
  deployment: RelayDeployment,
): Promise<{ requests: IssuedRelayRequest[]; rejected: RelayCodecError[] }> {
  const requests: IssuedRelayRequest[] = [];
  const rejected: RelayCodecError[] = [];
  for (const fields of await getLedgerEvents(publicLogs, deployment.ledger, RELAY_REQUESTED_EVENT_SELECTOR_V1)) {
    try {
      const request = readIssuedRequest(fields, l2ToL1Msgs, deployment);
      if (!requests.some(({ id }) => id.equals(request.id))) {
        requests.push(request);
      }
    } catch (err) {
      if (!(err instanceof RelayCodecError)) {
        throw err;
      }
      rejected.push(err);
    }
  }
  return { requests, rejected };
}

/**
 * Returns the debit calls of a transaction that the ledger made to itself in a phase that did not revert. Any contract
 * can enqueue a call to the debit function, which reverts but is still part of the transaction.
 */
export function findDebitCalls(
  tx: TxPublicCalls,
  { revertCode }: Pick<TxEffect, 'revertCode'>,
  ledger: AztecAddress,
): DebitCall[] {
  // A revert in any phase after the setup undoes all of them. The ledger never makes a debit in the teardown.
  const calls = [
    ...tx.getNonRevertiblePublicCallRequestsWithCalldata(),
    ...(revertCode.isOK() ? tx.getRevertiblePublicCallRequestsWithCalldata() : []),
  ];
  return calls
    .filter(({ request }) => request.contractAddress.equals(ledger) && request.msgSender.equals(ledger))
    .flatMap(({ calldata }) => tryDecodeDebitCalldata(calldata));
}

/**
 * Indexes the first surviving debit call per request ID in a transaction, preserving the first-match rule if a
 * transaction repeats an ID.
 */
export function indexDebitCalls(
  tx: TxPublicCalls,
  effects: Pick<TxEffect, 'revertCode'>,
  deployment: RelayDeployment,
): Map<string, DebitCall & { id: Fr }> {
  const calls = new Map<string, DebitCall & { id: Fr }>();
  for (const call of findDebitCalls(tx, effects, deployment.ledger)) {
    const id = computeRelayRequestId(call.core, deployment);
    const key = id.toString();
    if (!calls.has(key)) {
      calls.set(key, { ...call, id });
    }
  }
  return calls;
}

/**
 * Finds the payload of a request in the transaction that issued it. Use `decodeRequestPayload` to check and read it.
 * @param effects - The effects of the same transaction.
 */
export function findPayloadFields(
  { id }: Pick<IssuedRelayRequest, 'id'>,
  tx: TxPublicCalls,
  effects: Pick<TxEffect, 'revertCode'>,
  deployment: RelayDeployment,
): Fr[] {
  const call = findDebitCalls(tx, effects, deployment.ledger).find(({ core }) =>
    computeRelayRequestId(core, deployment).equals(id),
  );
  if (!call) {
    throw new RelayCodecError('missing_payload', `The transaction has no debit call of the ledger for request ${id}`);
  }
  return call.payloadFields;
}

function readIssuedRequest(eventFields: Fr[], messages: Fr[], deployment: RelayDeployment): IssuedRelayRequest {
  const core = relayCoreFromFields(eventFields);
  const id = computeRelayRequestId(core, deployment);
  const messageHash = computeLedgerMessageLeaf(id, deployment);
  const messageIndex = messages.findIndex(message => message.equals(messageHash));
  if (messageIndex === -1) {
    throw new RelayCodecError('message_not_found', `The transaction has no message to the vault for request ${id}`);
  }
  return { id, core, messageHash, messageIndex };
}

function tryDecodeDebitCalldata(calldata: Fr[]): DebitCall[] {
  try {
    return [decodeDebitCalldata(RELAY_DEBIT_SELECTOR_V1, calldata)];
  } catch (err) {
    if (err instanceof RelayCodecError) {
      return [];
    }
    throw err;
  }
}
