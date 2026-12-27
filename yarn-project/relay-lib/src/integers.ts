import { toBufferBE } from '@aztec-labs/foundation/bigint-buffer';
import { type Hex, hexToBigInt } from 'viem';

import { RelayCodecError } from './errors.js';

/** Serializes an unsigned integer as big-endian bytes, rejecting the values that do not fit. */
export function uintToBuffer(value: number | bigint, bytes: number, name: string): Buffer {
  assertUint(value, bytes * 8, name);
  return toBufferBE(BigInt(value), bytes);
}

/** Rejects a value that is not an unsigned integer of the given width. */
export function assertUint(value: number | bigint, bits: number, name: string): void {
  const isInteger = typeof value === 'bigint' || Number.isSafeInteger(value);
  if (!isInteger || value < 0 || BigInt(value) >> BigInt(bits) !== 0n) {
    throw new RelayCodecError('value_out_of_range', `${name} is not a uint${bits}: ${value}`);
  }
}

/** Reads a 32-byte word, or returns undefined if the string is anything else. */
export function parseWord(word: Hex): bigint | undefined {
  return /^0x[0-9a-fA-F]{64}$/.test(word) ? hexToBigInt(word) : undefined;
}
