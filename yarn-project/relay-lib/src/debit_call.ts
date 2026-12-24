import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { FunctionSelector } from '@aztec-labs/stdlib/abi';

import {
  type RelayCore,
  computeReservation,
  getRelayMode,
  relayCoreFromFields,
  relayCoreToFields,
  unpackRelayTerms,
} from './core.js';
import { RelayCodecError } from './errors.js';
import type { ExecutionPayload } from './payload.js';
import { assertPayloadHash, encodeExecutionPayload } from './payload_stream.js';

/** Number of fields before the payload in the calldata of a debit call, including the selector. */
export const DEBIT_PREFIX_FIELDS = 7;

/** A debit call whose payment terms are valid and whose payload is yet to be decoded. */
export type DebitCall = {
  core: RelayCore;
  /** Amount taken from the app's balance, in AZTEC base units. */
  reservation: bigint;
  /** Unchecked. Read them with `decodeRequestPayload`. */
  payloadFields: Fr[];
};

/**
 * Serializes the arguments of the public call by which the ledger debits an app, without the selector: app, reservation,
 * salt, payload hash, words A and B, and the payload if there is one.
 * @param payload - The payload that the core commits to. Undefined for a proof-only request.
 */
export function encodeDebitArgs(core: RelayCore, payload: ExecutionPayload | undefined): Fr[] {
  const isProofOnly = getRelayMode(core) === 'proof-only';
  if (isProofOnly && payload) {
    throw new RelayCodecError('unexpected_payload', 'A proof-only request cannot have a payload');
  }
  if (!isProofOnly && !payload) {
    throw new RelayCodecError('missing_payload', 'A request with a payload hash must have a payload');
  }
  if (payload) {
    assertPayloadHash(core, payload);
  }
  const [app, ...rest] = relayCoreToFields(core);
  const reservation = new Fr(computeReservation(unpackRelayTerms(core)));
  return [app, reservation, ...rest, ...(payload ? encodeExecutionPayload(payload) : [])];
}

/**
 * Serializes the calldata of a debit call.
 * @param selector - Selector of the ledger's debit function, such as `RELAY_DEBIT_SELECTOR_V1`.
 */
export function encodeDebitCalldata(
  selector: FunctionSelector,
  core: RelayCore,
  payload: ExecutionPayload | undefined,
): Fr[] {
  return [selector.toField(), ...encodeDebitArgs(core, payload)];
}

/**
 * Reads the arguments of a debit call, without the selector, and checks its payment terms. It does not look at the
 * payload, so that a request can still be settled if its payload is unknown or malformed.
 */
export function decodeDebitArgs(args: Fr[]): DebitCall {
  const coreEnd = DEBIT_PREFIX_FIELDS - 1;
  if (args.length < coreEnd) {
    throw new RelayCodecError('truncated_debit_call', `Debit call has ${args.length} arguments`);
  }
  const [app, reservationField, ...rest] = args.slice(0, coreEnd);
  const core = relayCoreFromFields([app, ...rest]);
  getRelayMode(core);
  const reservation = reservationField.toBigInt();
  const expectedReservation = computeReservation(unpackRelayTerms(core));
  if (reservation !== expectedReservation) {
    throw new RelayCodecError(
      'reservation_mismatch',
      `Debit call reserves ${reservation} but its terms need ${expectedReservation}`,
    );
  }
  return { core, reservation, payloadFields: args.slice(coreEnd) };
}

/** Reads the calldata of a debit call as {@link decodeDebitArgs} does, after checking its selector. */
export function decodeDebitCalldata(selector: FunctionSelector, calldata: Fr[]): DebitCall {
  if (!calldata.at(0)?.equals(selector.toField())) {
    throw new RelayCodecError('debit_selector_mismatch', `Calldata does not start with selector ${selector}`);
  }
  return decodeDebitArgs(calldata.slice(1));
}
