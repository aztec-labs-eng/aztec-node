import { type LookupInputs, assertTargetArgsLength, computeTargetArgsLength } from '@aztec-labs/relay-lib';
import type { Buffer } from 'buffer';

import type { CanonicalL1State } from './l1-state.js';
import type { OutboundError } from './outbound-error.js';
import { RelayRejectedError } from './rejection.js';
import type { IncludedRelayRequest } from './request.js';

/** What to look up. */
export type ArgsLookup = {
  request: IncludedRelayRequest;
  inputs: LookupInputs;
  /** Any reads from L1 have to use this state, and no other. */
  state: CanonicalL1State;
  /** Aborts if the relayer stops, or if the lookup takes too long. */
  signal: AbortSignal;
};

/**
 * Gets the arguments that a payload of some type leaves for the relayer to find. Everything that it reads comes from
 * strangers, so it has to bound all its work, and can only reach servers through the `OutboundClient` of the relayer.
 */
export interface ArgsHandler {
  /**
   * Returns the arguments as the target takes them, once {@link assertArgsFit} says that the call can have them.
   * @throws RelayRejectedError if it cannot get them, or whatever L1 throws if it does not work.
   */
  lookUp(lookup: ArgsLookup): Promise<Buffer>;
}

/** Checks that the call of a request can have some arguments, with the witnesses that it also needs. */
export function assertArgsFit(args: Buffer, { payload, context, messages }: LookupInputs): void {
  const length = computeTargetArgsLength({
    flags: payload.flags,
    fixedArgsLength: payload.fixedArgs.length,
    pathLengths: messages.map(({ witness }) => witness.path.length),
    resolvedArgsLength: args.length,
  });
  assertTargetArgsLength(length, context.maxArgsLen);
}

/** Headers of the requests with a JSON body. */
export const JSON_HEADERS = { 'content-type': 'application/json' };

/** Returns whether the body of a response is JSON, according to its headers. */
export function isJson(headers: Headers): boolean {
  return /^application\/json\s*(;|$)/i.test(headers.get('content-type') ?? '');
}

/** Rejects a request until its server can have another answer, or for good if it would not. */
export function toLookupRejection({ message, retryAfterMs }: OutboundError): RelayRejectedError {
  return retryAfterMs === undefined
    ? new RelayRejectedError('lookup-failed', 'never', message)
    : new RelayRejectedError('lookup-failed', 'after-error', message, { retryAfterMs });
}
