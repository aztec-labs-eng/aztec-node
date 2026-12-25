/**
 * Gas costs of the initial L1 executor, which depend on its bytecode. For each cost, take the higher one of the gas rules
 * before and after Amsterdam.
 *
 * PROVISIONAL: these are estimates, and not measurements. They have to be replaced with measurements of the deployed
 * bytecode before anyone pays for a request with them. The Solidity and Noir libraries have the same values, and the
 * tests of all three compare them through `fixtures/v1/gas.json`.
 */
export const EXECUTOR_GAS_COEFFICIENTS = {
  /**
   * Work outside of the sections that the executor meters, such as writing the receipt and emitting the event. It is
   * added to every charge, so it has to be the cost of an ordinary execution, with no margin.
   */
  unmeasuredGas: 120_000,
  /** Metered work that does not depend on the request, such as reading the price and accessing the target. */
  meteredBaseGas: 60_000,
  /** Exposing the request to the target. */
  exposeContextGas: 2_000,
  /** Validating and expanding a witness, besides what each of its words costs. */
  perMessageGas: 2_000,
  /** Validating, copying and hashing a word of the executor's calldata. */
  perCalldataWordGas: 30,
  /** Assembling a word of the target's arguments. */
  perTargetArgsWordGas: 10,
  /** Verifying the request's own message, with a path of the maximum length and besides what each of its words costs. */
  requestProofGas: 30_000,
  /** Peak memory of the executor, in words, besides a copy of its calldata and one of the target's arguments. */
  baseMemoryWords: 64,
} as const;
