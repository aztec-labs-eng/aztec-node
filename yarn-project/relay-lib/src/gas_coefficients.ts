/**
 * Gas costs of the initial L1 executor, which depend on its bytecode. Each one is the higher one of the gas rules before
 * and after Amsterdam. They come from the measurements of the tests in `RelayExecutorCalibration.t.sol`. The Solidity and
 * Noir libraries have the same values, and the tests of all three compare them through `fixtures/v1/gas.json`.
 */
export const EXECUTOR_GAS_COEFFICIENTS = {
  /**
   * Work outside of the sections that the executor meters, such as writing the receipt and emitting the event. It is
   * added to every charge, so it has to be the cost of an ordinary execution, with no margin.
   */
  unmeasuredGas: 115_100,
  /** Metered work that does not depend on the request, such as reading the price and accessing the target. */
  meteredBaseGas: 49_000,
  /** Exposing the request to the target. */
  exposeContextGas: 1_800,
  /** Validating and expanding a witness, besides what each of its words costs. */
  perMessageGas: 3_700,
  /** Validating, copying and hashing a word of the executor's calldata. */
  perCalldataWordGas: 16,
  /** Assembling a word of the target's arguments. */
  perTargetArgsWordGas: 8,
  /** Verifying the request's own message, with a path of the maximum length and besides what each of its words costs. */
  requestProofGas: 51_000,
  /** Peak memory of the executor, in words, besides a copy of its calldata and one of the target's arguments. */
  baseMemoryWords: 96,
  /** Most gas that starting the target call takes, besides what the target gets. It has to be left before the call. */
  callGas: 5_000,
  /** Most gas that finishing the execution takes after the target call. It has to be left before the call too. */
  finishGas: 150_000,
} as const;
