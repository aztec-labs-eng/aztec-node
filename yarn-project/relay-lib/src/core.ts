import { sum } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { Hex } from 'viem';

import { RelayCodecError } from './errors.js';
import { assertUint, parseWord } from './integers.js';

/** Number of fields in the payment core. */
export const RELAY_CORE_FIELDS = 5;

/** Hard limit on the encoded arguments of a target call, excluding its selector. */
export const MAX_TARGET_ARGS_LENGTH = 65_536;

/** Payment terms of a relay request, as packed in words A and B. */
export type RelayTerms = {
  /** Gas units covering the target call and the executor's maximum overhead (uint32). */
  maxTotalGasLimit: number;
  /** Limit on the encoded arguments of the target call, in bytes (uint32, at most 65,536). */
  maxArgsLen: number;
  /** Cap on the total reimbursement per gas, in AZTEC base units (uint64). */
  maxAztecPerGas: bigint;
  /** Cap on the priority fee reimbursement per gas, in AZTEC base units (uint64). */
  maxPriorityAztecPerGas: bigint;
  /** Selects the L1 executor. Zero is the initial one (uint16). */
  executionAuthorityId: number;
  /** Paid for a successful execution, in AZTEC base units (uint80). */
  relayTip: bigint;
  /** Last second at which the request can execute. Zero when it carries no execution (uint40). */
  deadline: bigint;
  /** Paid to the first prover to cover the request in time, in AZTEC base units (uint80). */
  latencyTip: bigint;
  /** Last second at which a proof earns the latency tip. Zero when there is no latency tip (uint40). */
  latencyDeadline: bigint;
};

/** The five values that identify and price a relay request. */
export type RelayCore = {
  /** The L2 contract that pays for the request. */
  app: AztecAddress;
  /** Chosen by the app to tell its requests apart. */
  salt: Fr;
  /** Commitment to the execution payload. Zero for a request that only rewards a fast proof. */
  payloadHash: Fr;
  /** Packed gas and execution terms. */
  a: bigint;
  /** Packed tips and deadlines. */
  b: bigint;
};

/** A relay core in the layout of the L1 contracts, as viem encodes and decodes it. */
export type AbiRelayRequest = {
  app: Hex;
  salt: Hex;
  payloadHash: Hex;
  a: bigint;
  b: bigint;
};

/** An `execution` request asks for an L1 call, with an optional proof reward. A `proof-only` one just has the reward. */
export type RelayMode = 'execution' | 'proof-only';

type Slot = readonly [name: keyof RelayTerms, bits: number];

/** Both layouts go from the least significant bit up. */
const WORD_A_LAYOUT = [
  ['maxTotalGasLimit', 32],
  ['maxArgsLen', 32],
  ['maxAztecPerGas', 64],
  ['maxPriorityAztecPerGas', 64],
  ['executionAuthorityId', 16],
] as const satisfies readonly Slot[];

const WORD_B_LAYOUT = [
  ['relayTip', 80],
  ['deadline', 40],
  ['latencyTip', 80],
  ['latencyDeadline', 40],
] as const satisfies readonly Slot[];

const WORD_A_BITS = sum(WORD_A_LAYOUT.map(([, bits]) => bits));
const WORD_B_BITS = sum(WORD_B_LAYOUT.map(([, bits]) => bits));

/** Packs the terms into words A and B, rejecting the ones that exceed their width. */
export function packRelayTerms(terms: RelayTerms): Pick<RelayCore, 'a' | 'b'> {
  return { a: packWord(WORD_A_LAYOUT, terms), b: packWord(WORD_B_LAYOUT, terms) };
}

/** Unpacks words A and B, rejecting them if any unused high bit is set. */
export function unpackRelayTerms({ a, b }: Pick<RelayCore, 'a' | 'b'>): RelayTerms {
  assertUnusedBits(a, b);
  const [maxTotalGasLimit, maxArgsLen, maxAztecPerGas, maxPriorityAztecPerGas, executionAuthorityId] = unpackWord(
    WORD_A_LAYOUT,
    a,
  );
  const [relayTip, deadline, latencyTip, latencyDeadline] = unpackWord(WORD_B_LAYOUT, b);
  return {
    maxTotalGasLimit: Number(maxTotalGasLimit),
    maxArgsLen: Number(maxArgsLen),
    maxAztecPerGas,
    maxPriorityAztecPerGas,
    executionAuthorityId: Number(executionAuthorityId),
    relayTip,
    deadline,
    latencyTip,
    latencyDeadline,
  };
}

/** Returns the most the executor can be reimbursed for gas. Fits in 96 bits. */
export function computeMaxGasPayment(terms: RelayTerms): bigint {
  return BigInt(terms.maxTotalGasLimit) * terms.maxAztecPerGas;
}

/** Returns what the ledger reserves from the app's balance. Fits in 128 bits. */
export function computeReservation(terms: RelayTerms): bigint {
  return computeMaxGasPayment(terms) + terms.relayTip + terms.latencyTip;
}

/** Serializes the core in the order used by the ledger's event. */
export function relayCoreToFields(core: RelayCore): Fr[] {
  assertRelayCoreRanges(core);
  return [core.app.toField(), core.salt, core.payloadHash, new Fr(core.a), new Fr(core.b)];
}

/**
 * Reads the core from the fields of the ledger's event, checking only the range of each value. A core that passes can be
 * identified and settled even if its payload cannot be decoded. Use {@link getRelayMode} to check its terms.
 */
export function relayCoreFromFields(fields: Fr[]): RelayCore {
  if (fields.length !== RELAY_CORE_FIELDS) {
    throw new RelayCodecError(
      'wrong_field_count',
      `A relay core has ${RELAY_CORE_FIELDS} fields but got ${fields.length}`,
    );
  }
  const [app, salt, payloadHash, a, b] = fields;
  const core = {
    app: AztecAddress.fromFieldUnsafe(app),
    salt,
    payloadHash,
    a: a.toBigInt(),
    b: b.toBigInt(),
  };
  assertRelayCoreRanges(core);
  return core;
}

/** Converts the core to the struct that the L1 contracts take. */
export function relayCoreToAbi(core: RelayCore): AbiRelayRequest {
  assertRelayCoreRanges(core);
  return {
    app: core.app.toString(),
    salt: core.salt.toString(),
    payloadHash: core.payloadHash.toString(),
    a: core.a,
    b: core.b,
  };
}

/** Reads the core from the struct that the L1 contracts take, rejecting words that are not canonical fields. */
export function relayCoreFromAbi(request: AbiRelayRequest): RelayCore {
  const core = {
    app: AztecAddress.fromFieldUnsafe(canonicalField(request.app, 'app')),
    salt: canonicalField(request.salt, 'salt'),
    payloadHash: parsePayloadHash(request.payloadHash),
    a: request.a,
    b: request.b,
  };
  assertRelayCoreRanges(core);
  return core;
}

/** Rejects a payload hash above 248 bits, and words A and B with unused bits set. */
export function assertRelayCoreRanges(core: RelayCore): void {
  parsePayloadHash(core.payloadHash.toString());
  assertUnusedBits(core.a, core.b);
}

/** Returns whether the core is for an execution or just for a proof reward, rejecting terms that fit neither. */
export function getRelayMode(core: RelayCore): RelayMode {
  assertRelayCoreRanges(core);
  const terms = unpackRelayTerms(core);
  if ((terms.latencyTip === 0n) !== (terms.latencyDeadline === 0n)) {
    throw new RelayCodecError(
      'latency_terms_mismatch',
      `Latency tip ${terms.latencyTip} and deadline ${terms.latencyDeadline} must be either both zero or both set`,
    );
  }
  if (core.payloadHash.isZero()) {
    if (core.a !== 0n || terms.relayTip !== 0n || terms.deadline !== 0n || terms.latencyTip === 0n) {
      throw new RelayCodecError(
        'invalid_proof_only_terms',
        'A request with no payload hash must have a latency tip and no execution terms',
      );
    }
    return 'proof-only';
  }
  if (terms.deadline === 0n) {
    throw new RelayCodecError('missing_deadline', 'A request with a payload hash must have an execution deadline');
  }
  if (terms.maxArgsLen > MAX_TARGET_ARGS_LENGTH) {
    throw new RelayCodecError(
      'max_args_len_out_of_range',
      `Maximum arguments length ${terms.maxArgsLen} exceeds ${MAX_TARGET_ARGS_LENGTH}`,
    );
  }
  return 'execution';
}

function packWord(layout: readonly Slot[], terms: RelayTerms): bigint {
  let word = 0n;
  let offset = 0n;
  for (const [name, bits] of layout) {
    assertUint(terms[name], bits, name);
    word |= BigInt(terms[name]) << offset;
    offset += BigInt(bits);
  }
  return word;
}

function unpackWord(layout: readonly Slot[], word: bigint): bigint[] {
  let rest = word;
  return layout.map(([, bits]) => {
    const value = BigInt.asUintN(bits, rest);
    rest >>= BigInt(bits);
    return value;
  });
}

function assertUnusedBits(a: bigint, b: bigint): void {
  if (a >> BigInt(WORD_A_BITS) !== 0n || b >> BigInt(WORD_B_BITS) !== 0n) {
    throw new RelayCodecError('unused_bits_set', `Unused high bits are set in word A (${a}) or B (${b})`);
  }
}

function canonicalField(word: Hex, name: string): Fr {
  const value = parseWord(word);
  if (value === undefined || value >= Fr.MODULUS) {
    throw new RelayCodecError('non_canonical_field', `${name} is not a canonical field: ${word}`);
  }
  return new Fr(value);
}

function parsePayloadHash(word: Hex): Fr {
  const value = parseWord(word);
  if (value === undefined || value >> 248n !== 0n) {
    throw new RelayCodecError('payload_hash_out_of_range', `Payload hash is not a word of 248 bits: ${word}`);
  }
  return new Fr(value);
}
