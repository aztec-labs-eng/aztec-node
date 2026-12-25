import type { Fr } from '@aztec-labs/foundation/curves/bn254';

import { type BuiltRelayRequest, type ExecutionTerms, buildExecutionRequest } from './builders.js';
import { unpackRelayTerms } from './core.js';
import { RelayCodecError } from './errors.js';
import { type RelayRequestRecord, getRecordId, getRecordPayload } from './record.js';

/**
 * Builds another request for the call of an earlier one, such as an exit that nobody executed before its deadline. It
 * consumes the same messages, which are still in the transaction of the earlier request, so the app only needs a function
 * that requests a relay for them, and sends no message again.
 *
 * Both requests can be open at once, and whichever executes first wins: the other call fails because its messages were
 * consumed, and its request is refunded after its deadline. This is only safe if the target consumes its messages, as
 * portals do. A request without any is rejected, since both calls would succeed.
 *
 * A relayer can use any message with the same hash, from any transaction. If the app sent the same message twice, both
 * requests can execute, each with one of them, so the contents of each message should be unique.
 * @param options - What tells the new request apart, and the time in seconds of the L2 block that its transaction is built
 * on.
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
