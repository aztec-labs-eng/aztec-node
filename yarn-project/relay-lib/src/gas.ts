import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';

import type { RelayTerms } from './core.js';
import { RelayCodecError } from './errors.js';
import type { RelayExecutionMode } from './executor.js';
import { RelayFlag, assertRelayFlags, hasFlag } from './flags.js';
import { ATOMIC_SETTLE_GAS, EXECUTOR_GAS_COEFFICIENTS } from './gas_coefficients.js';
import { assertUint } from './integers.js';
import { assertMessageCount } from './references.js';
import { assertTargetArgsLength, computeMinTargetArgsLength, padToWords } from './target_args.js';
import { MAX_WITNESS_PATH_LENGTH, MIN_WITNESS_PATH_LENGTH, WITNESS_HEADER_LENGTH } from './witness.js';

const WORD = 32;

/** Cost of a transaction before its calldata and execution. */
const BASE_TX_GAS = 21_000;
/** Cost of a byte of calldata. Zero bytes cost the same as the others, so that nobody has to count them. */
export const CALLDATA_BYTE_GAS = 16;
/** Cost of a byte of calldata in a transaction whose execution is so cheap that it pays the calldata floor. */
const CALLDATA_BYTE_FLOOR_GAS = 64;

/** Calldata of an `execute` call whose four byte strings are empty. */
const EXECUTE_BASE_LENGTH = 580;

/**
 * Highest gas limit of a transaction to the executor (2^24). Above it, Amsterdam puts the excess in a reservoir for state
 * gas that contracts cannot see, so the executor could not meter it.
 */
export const MAX_OUTER_GAS_LIMIT = 16_777_216n;

/** The committed parameters of a request that determine the most that the executor can spend around the target call. */
export type OverheadParams = {
  /** Limit on the encoded arguments of the target call, in bytes. */
  maxArgsLen: number;
  /** Length of the arguments that the request commits to, in bytes. */
  fixedArgsLength: number;
  /** Combination of {@link RelayFlag}. */
  flags: number;
  messageCount: number;
};

/** The longest data that the executor can handle for a request, whatever the relayer adds to it. */
export type ExecutionSizeBounds = {
  /** Arguments of the target call, in bytes and excluding its selector. */
  maxTargetArgsLength: number;
  /** Canonical calldata of the executor, in bytes and including its selector. */
  maxCalldataLength: number;
};

/** Returns the longest target arguments and executor calldata of a request, rejecting one that cannot be executed. */
export function computeExecutionSizeBounds(params: OverheadParams): ExecutionSizeBounds {
  const { maxArgsLen, fixedArgsLength, flags, messageCount } = params;
  assertUint(maxArgsLen, 32, 'maxArgsLen');
  assertUint(fixedArgsLength, 32, 'fixedArgsLength');
  assertUint(flags, 8, 'flags');
  assertUint(messageCount, 8, 'messageCount');
  assertMessageCount(messageCount);
  assertRelayFlags(flags, messageCount);
  const minTargetArgsLength = computeMinTargetArgsLength(params);
  assertTargetArgsLength(minTargetArgsLength, maxArgsLen);

  // The siblings above the shortest paths and the resolved arguments share the words that are left.
  const freeLength = Math.floor((maxArgsLen - minTargetArgsLength) / WORD) * WORD;
  const maxExtraSiblings = (MAX_WITNESS_PATH_LENGTH - MIN_WITNESS_PATH_LENGTH) * messageCount;
  const extraLength = hasFlag(flags, RelayFlag.RESOLVED_ARGS)
    ? freeLength
    : Math.min(freeLength, maxExtraSiblings * WORD);

  const requestWitnessLength = hasFlag(flags, RelayFlag.REQUIRE_PROVEN)
    ? padToWords(WITNESS_HEADER_LENGTH + MAX_WITNESS_PATH_LENGTH * WORD)
    : 0;
  return {
    maxTargetArgsLength: minTargetArgsLength + extraLength,
    maxCalldataLength:
      EXECUTE_BASE_LENGTH +
      padToWords(fixedArgsLength) +
      padToWords(WITNESS_HEADER_LENGTH * messageCount) +
      MIN_WITNESS_PATH_LENGTH * WORD * messageCount +
      extraLength +
      requestWitnessLength,
  };
}

/**
 * Returns the most gas that the initial executor can spend around the target call. It only depends on what the request
 * commits to, so an app knows it before a relayer executes the request.
 */
export function computeMaxOverheadGas(params: OverheadParams): number {
  const { maxTargetArgsLength, maxCalldataLength } = computeExecutionSizeBounds(params);
  const executionGas = computeMaxExecutorGas(params, maxTargetArgsLength, maxCalldataLength);
  return computeTransactionGas(maxCalldataLength, executionGas);
}

/**
 * Returns the `maxTotalGasLimit` with which the initial executor gives the target exactly `targetGas`. It rejects one with
 * which an execution could need more than {@link MAX_OUTER_GAS_LIMIT}: no relayer would send it, and the funds of the
 * request would be locked until its deadline.
 */
export function computeMaxTotalGasLimit(params: OverheadParams, targetGas: number): number {
  assertUint(targetGas, 32, 'targetGas');
  const maxTotalGasLimit = targetGas + computeMaxOverheadGas(params);
  assertUint(maxTotalGasLimit, 32, 'maxTotalGasLimit');
  assertOuterGasLimit(computeRequiredGasLimit(params, maxTotalGasLimit));
  return maxTotalGasLimit;
}

/**
 * Returns a gas limit with which a transaction that calls the initial executor directly can execute a request, whatever
 * the relayer adds to it and however much gas its target takes. It is higher than what the request pays for, since the
 * executor reverts unless it has some gas left on top of the one of the target. A call through another contract needs
 * more.
 * @param mode - Selects `execute` (default) or atomic `executeAndSettle`, which additionally reserves post-target gas
 *   for cold singleton settlement without changing the sponsor's committed `maxTotalGasLimit`.
 */
export function computeRequiredGasLimit(
  params: OverheadParams,
  maxTotalGasLimit: number,
  mode: RelayExecutionMode = 'execute',
): bigint {
  if (mode === 'execute-and-settle' && !hasFlag(params.flags, RelayFlag.REQUIRE_PROVEN)) {
    throw new RelayCodecError(
      'settle_requires_proven',
      'Atomic execution via executeAndSettle requires the REQUIRE_PROVEN flag',
    );
  }
  const targetGas = computeTargetGas(params, maxTotalGasLimit);
  const { maxTargetArgsLength, maxCalldataLength } = computeExecutionSizeBounds(params);
  const { unmeasuredGas, callGas, finishGas } = EXECUTOR_GAS_COEFFICIENTS;
  const requiredFinishGas = mode === 'execute-and-settle' ? finishGas + ATOMIC_SETTLE_GAS : finishGas;
  const gasBeforeCall = computeMaxExecutorGas(params, maxTargetArgsLength, maxCalldataLength) - unmeasuredGas;
  // A call cannot take the last 1/64 of the gas left.
  const gasForCall = targetGas + callGas + Math.max(Math.ceil(targetGas / 63), requiredFinishGas);
  return BigInt(computeTransactionGas(maxCalldataLength, gasBeforeCall + gasForCall));
}

/** Returns the worst-case outer gas limit for an atomic `executeAndSettle` call to the initial executor. */
export function computeAtomicRequiredGasLimit(params: OverheadParams, maxTotalGasLimit: number): bigint {
  return computeRequiredGasLimit(params, maxTotalGasLimit, 'execute-and-settle');
}

/** Returns the gas that the initial executor gives the target, rejecting a total that does not cover the overhead. */
export function computeTargetGas(params: OverheadParams, maxTotalGasLimit: number): number {
  assertUint(maxTotalGasLimit, 32, 'maxTotalGasLimit');
  const maxOverheadGas = computeMaxOverheadGas(params);
  if (maxTotalGasLimit < maxOverheadGas) {
    throw new RelayCodecError(
      'total_gas_limit_too_low',
      `Total gas limit ${maxTotalGasLimit} is below the maximum overhead ${maxOverheadGas}`,
    );
  }
  return maxTotalGasLimit - maxOverheadGas;
}

/**
 * Returns the gas that the initial executor charges for an execution. It is the one of a transaction that calls the
 * executor directly, even if the actual one goes through another contract.
 * @param calldataLength - Length of the canonical `execute` calldata.
 * @param measuredGas - Gas of the sections that the executor meters, which include the target call.
 */
export function computeReimbursableGas(params: {
  maxTotalGasLimit: number;
  calldataLength: number;
  measuredGas: number;
}): number {
  const { maxTotalGasLimit, calldataLength, measuredGas } = params;
  assertUint(maxTotalGasLimit, 32, 'maxTotalGasLimit');
  assertUint(calldataLength, 32, 'calldataLength');
  assertUint(measuredGas, 32, 'measuredGas');
  const executionGas = measuredGas + EXECUTOR_GAS_COEFFICIENTS.unmeasuredGas;
  return Math.min(maxTotalGasLimit, computeTransactionGas(calldataLength, executionGas));
}

/**
 * Converts the gas of an execution to AZTEC base units, rounding up and applying both price caps of the request.
 * @param gasPrice - What the transaction pays per gas, in wei.
 * @param baseFee - Base fee of its block, in wei.
 * @param ethPerFeeAsset - Price of AZTEC in ETH, with the 12 decimals that the rollup uses.
 */
export function computeGasPayment(
  params: Pick<RelayTerms, 'maxAztecPerGas' | 'maxPriorityAztecPerGas'> & {
    reimbursableGas: number;
    gasPrice: bigint;
    baseFee: bigint;
    ethPerFeeAsset: bigint;
  },
): bigint {
  const { reimbursableGas, gasPrice, baseFee, ethPerFeeAsset, maxAztecPerGas, maxPriorityAztecPerGas } = params;
  assertUint(reimbursableGas, 32, 'reimbursableGas');
  assertUint(gasPrice, 256, 'gasPrice');
  assertUint(baseFee, 256, 'baseFee');
  assertUint(ethPerFeeAsset, 256, 'ethPerFeeAsset');
  assertUint(maxAztecPerGas, 64, 'maxAztecPerGas');
  assertUint(maxPriorityAztecPerGas, 64, 'maxPriorityAztecPerGas');
  if (ethPerFeeAsset === 0n) {
    throw new RelayCodecError('zero_fee_asset_price', 'The price of AZTEC in ETH is zero');
  }

  const gas = BigInt(reimbursableGas);
  const toAztec = (wei: bigint) => (wei * ETH_PER_FEE_ASSET_PRECISION + ethPerFeeAsset - 1n) / ethPerFeeAsset;
  const candidates = [
    toAztec(gas * gasPrice),
    toAztec(gas * baseFee) + gas * maxPriorityAztecPerGas,
    gas * maxAztecPerGas,
  ];
  return candidates.reduce((lowest, candidate) => (candidate < lowest ? candidate : lowest));
}

/**
 * Rejects the gas limit of a transaction to the executor if it is above 2^24. Call it before signing any transaction,
 * including replacements, with the limit to sign: the one that already has all headroom and the gas of any wrapper.
 */
export function assertOuterGasLimit(gasLimit: bigint): void {
  if (gasLimit > MAX_OUTER_GAS_LIMIT) {
    throw new RelayCodecError(
      'outer_gas_limit_too_high',
      `Transaction gas limit ${gasLimit} exceeds ${MAX_OUTER_GAS_LIMIT}`,
    );
  }
}

/**
 * Gas of a transaction that calls the executor, given the gas of its execution. Each price is the higher one of the gas
 * rules before and after Amsterdam, so the result does not change when it activates.
 */
function computeTransactionGas(calldataLength: number, executionGas: number): number {
  return (
    BASE_TX_GAS + Math.max(CALLDATA_BYTE_GAS * calldataLength + executionGas, CALLDATA_BYTE_FLOOR_GAS * calldataLength)
  );
}

function computeMaxExecutorGas(
  { flags, messageCount }: OverheadParams,
  maxTargetArgsLength: number,
  maxCalldataLength: number,
): number {
  const gas = EXECUTOR_GAS_COEFFICIENTS;
  const calldataWords = Math.ceil(maxCalldataLength / WORD);
  const targetArgsWords = Math.ceil(maxTargetArgsLength / WORD);
  return (
    gas.unmeasuredGas +
    gas.meteredBaseGas +
    (hasFlag(flags, RelayFlag.EXPOSE_CONTEXT) ? gas.exposeContextGas : 0) +
    (hasFlag(flags, RelayFlag.REQUIRE_PROVEN) ? gas.requestProofGas : 0) +
    gas.perMessageGas * messageCount +
    gas.perCalldataWordGas * calldataWords +
    gas.perTargetArgsWordGas * targetArgsWords +
    computeMemoryGas(gas.baseMemoryWords + calldataWords + targetArgsWords)
  );
}

function computeMemoryGas(words: number): number {
  return 3 * words + Math.floor(words ** 2 / 512);
}
