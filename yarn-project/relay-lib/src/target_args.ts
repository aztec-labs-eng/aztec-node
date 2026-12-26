import { sum, times } from '@aztec-labs/foundation/collection';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { Buffer } from 'buffer';
import { type Hex, encodeAbiParameters, hexToBytes, parseAbiParameters } from 'viem';

import { MAX_TARGET_ARGS_LENGTH } from './core.js';
import { RelayCodecError } from './errors.js';
import { RelayFlag, hasFlag } from './flags.js';
import { MIN_WITNESS_PATH_LENGTH, type OutboxWitness, assertWitness } from './witness.js';

const WORD = 32;
const SELECTOR_LENGTH = 4;

const WITNESS_STRUCT =
  'struct OutboxWitness { uint256 epoch; uint256 numCheckpointsInEpoch; uint256 leafIndex; bytes32[] path; }';
const RELAY_INPUTS_STRUCT = 'struct RelayInputs { OutboxWitness[] witnesses; bytes relayerResolvedArgs; }';

const WITNESSES_ABI = parseAbiParameters(['OutboxWitness[] witnesses', WITNESS_STRUCT]);
const RESOLVED_ARGS_ABI = parseAbiParameters('bytes relayerResolvedArgs');
const RELAY_INPUTS_ABI = parseAbiParameters(['RelayInputs inputs', RELAY_INPUTS_STRUCT, WITNESS_STRUCT]);

/** What the executor appends to the fixed arguments of the target call. */
export type AppendedArgs = {
  /** Witnesses of the referenced messages, in order. */
  witnesses: readonly OutboxWitness[];
  relayerResolvedArgs: Buffer;
};

/**
 * Computes the length in bytes of the arguments of the target call, excluding its selector.
 * @param pathLengths - Path length of each witness.
 */
export function computeTargetArgsLength(params: {
  flags: number;
  fixedArgsLength: number;
  pathLengths: readonly number[];
  resolvedArgsLength: number;
}): number {
  const { flags, fixedArgsLength, pathLengths, resolvedArgsLength } = params;
  const witnessesLength = WORD + sum(pathLengths.map(length => 6 * WORD + length * WORD));
  const resolvedLength = padToWords(resolvedArgsLength);
  const takesWitnesses = hasFlag(flags, RelayFlag.WITNESSES);
  const takesResolvedArgs = hasFlag(flags, RelayFlag.RESOLVED_ARGS);
  if (takesWitnesses && takesResolvedArgs) {
    return fixedArgsLength + 3 * WORD + witnessesLength + resolvedLength;
  }
  if (takesWitnesses) {
    return fixedArgsLength + witnessesLength;
  }
  return takesResolvedArgs ? fixedArgsLength + WORD + resolvedLength : fixedArgsLength;
}

/** Computes the length of the shortest arguments that the target can get, whatever the relayer appends to them. */
export function computeMinTargetArgsLength(params: {
  flags: number;
  fixedArgsLength: number;
  messageCount: number;
}): number {
  const { flags, fixedArgsLength, messageCount } = params;
  return computeTargetArgsLength({
    flags,
    fixedArgsLength,
    pathLengths: times(messageCount, () => MIN_WITNESS_PATH_LENGTH),
    resolvedArgsLength: 0,
  });
}

/** Rounds a length in bytes up to whole ABI words. */
export function padToWords(length: number): number {
  return Math.ceil(length / WORD) * WORD;
}

/** Rejects target arguments above the limit of the request, and a limit above the one of the protocol. */
export function assertTargetArgsLength(length: number, maxArgsLen: number): void {
  if (maxArgsLen > MAX_TARGET_ARGS_LENGTH) {
    throw new RelayCodecError(
      'max_args_len_out_of_range',
      `Maximum arguments length ${maxArgsLen} exceeds ${MAX_TARGET_ARGS_LENGTH}`,
    );
  }
  if (length > maxArgsLen) {
    throw new RelayCodecError('args_too_long', `Target arguments need ${length} bytes but the limit is ${maxArgsLen}`);
  }
}

/**
 * Builds the arguments of the target call as the executor does, excluding its selector. Only the tail of the last
 * argument is appended, since the fixed arguments already have its offset.
 */
export function assembleTargetArgs(
  flags: number,
  fixedArgs: Buffer,
  appended: AppendedArgs,
  maxArgsLen: number,
): Buffer {
  const { witnesses, relayerResolvedArgs } = appended;
  const length = computeTargetArgsLength({
    flags,
    fixedArgsLength: fixedArgs.length,
    pathLengths: witnesses.map(witness => witness.path.length),
    resolvedArgsLength: relayerResolvedArgs.length,
  });
  assertTargetArgsLength(length, maxArgsLen);
  witnesses.forEach(assertWitness);
  return Buffer.concat([fixedArgs, encodeAppendedTail(flags, appended)]);
}

/**
 * Splits the calldata of a target call into the selector and the fixed arguments of a payload.
 * @param calldata - The call encoded with an empty value for the last argument, if the executor appends it: no witnesses,
 * no bytes, or a tuple of both.
 */
export function splitTargetCalldata(flags: number, calldata: Buffer): { selector: number; fixedArgs: Buffer } {
  const placeholder = encodeAppendedTail(flags, { witnesses: [], relayerResolvedArgs: Buffer.alloc(0) });
  const fixedArgsEnd = calldata.length - placeholder.length;
  if (fixedArgsEnd < SELECTOR_LENGTH || !calldata.subarray(fixedArgsEnd).equals(placeholder)) {
    throw new RelayCodecError('invalid_placeholder', 'Calldata does not end with an empty value for its last argument');
  }
  return { selector: calldata.readUInt32BE(0), fixedArgs: calldata.subarray(SELECTOR_LENGTH, fixedArgsEnd) };
}

/** Returns the calldata that {@link splitTargetCalldata} splits into some fixed arguments. */
export function joinTargetCalldata(payload: { selector: number; flags: number; fixedArgs: Buffer }): Buffer {
  const selector = Buffer.alloc(SELECTOR_LENGTH);
  selector.writeUInt32BE(payload.selector);
  const placeholder = encodeAppendedTail(payload.flags, { witnesses: [], relayerResolvedArgs: Buffer.alloc(0) });
  return Buffer.concat([selector, payload.fixedArgs, placeholder]);
}

/** Encodes the last argument on its own and drops its offset, which is the first word. */
function encodeAppendedTail(flags: number, appended: AppendedArgs): Buffer {
  const encoded = encodeAppendedArg(flags, appended);
  return encoded ? Buffer.from(hexToBytes(encoded)).subarray(WORD) : Buffer.alloc(0);
}

function encodeAppendedArg(flags: number, appended: AppendedArgs): Hex | undefined {
  const { witnesses } = appended;
  const relayerResolvedArgs = bufferToHex(appended.relayerResolvedArgs);
  const takesWitnesses = hasFlag(flags, RelayFlag.WITNESSES);
  const takesResolvedArgs = hasFlag(flags, RelayFlag.RESOLVED_ARGS);
  if (takesWitnesses && takesResolvedArgs) {
    return encodeAbiParameters(RELAY_INPUTS_ABI, [{ witnesses, relayerResolvedArgs }]);
  }
  if (takesWitnesses) {
    return encodeAbiParameters(WITNESSES_ABI, [witnesses]);
  }
  return takesResolvedArgs ? encodeAbiParameters(RESOLVED_ARGS_ABI, [relayerResolvedArgs]) : undefined;
}
