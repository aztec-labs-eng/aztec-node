import type { Fr } from '@aztec-labs/foundation/curves/bn254';

import { type BuiltRelayRequest, type ExecutionTerms, buildExecutionRequest } from './builders.js';
import { unpackRelayTerms } from './core.js';
import { RelayCodecError } from './errors.js';
import { type RelayRequestRecord, getRecordId, getRecordPayload } from './record.js';

/**
 * Builds another request for the call of an earlier one, such as to offer a higher tip for an exit that nobody
 * executed. It references the messages of the earlier transaction, so the app must not send them or withdraw again. It
 * does not cancel the earlier request: both can be open at once, each with its own reservation.
 *
 * This is only safe if the contents of each message are unique, and if the target consumes its messages. Otherwise both
 * requests can execute. This function cannot check that. It only rejects a request without messages, and one that
 * repeats the ID of the earlier request. "Requesting an exit again", in the README of this package, has the rules and
 * an example.
 * @param options - A fresh salt for the new request, which is not the one of the withdrawal, and the time in seconds of
 * the L2 block that its transaction is built on.
 * @param terms - The new terms. The limit of the arguments defaults to the one of the earlier request.
 */
export function buildRetryRequest(
  record: RelayRequestRecord,
  { salt, anchorTimestamp }: { salt: Fr; anchorTimestamp: bigint },
  terms: ExecutionTerms,
): BuiltRelayRequest {
  const payload = getRecordPayload(record);
  if (!payload || payload.messages.length === 0) {
    throw new RelayCodecError('retry_without_messages', 'Only a call that consumes messages can be requested again');
  }
  const { deployment, core, txHash } = record;
  const request = buildExecutionRequest(
    { deployment, app: core.app, salt, anchorTimestamp },
    { ...payload, messages: payload.messages.map(message => ({ ...message, txHash: message.txHash ?? txHash })) },
    { ...terms, maxArgsLen: terms.maxArgsLen ?? unpackRelayTerms(core).maxArgsLen },
  );
  if (request.id.equals(getRecordId(record))) {
    throw new RelayCodecError('duplicate_request', `Request ${request.id} was already made: change its salt`);
  }
  return request;
}
