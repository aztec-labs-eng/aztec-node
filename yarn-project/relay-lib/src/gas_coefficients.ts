/**
 * Gas costs of the initial L1 executor, which depend on its bytecode. Each one is the higher one of the gas rules before
 * and after Amsterdam. They come from the measurements of the tests in `RelayExecutorCalibration.t.sol`. The Solidity and
 * Noir libraries have the same values, and the tests of all three compare them through `fixtures/v1/gas.json`.
 */
export const EXECUTOR_GAS_COEFFICIENTS = {
  /**
   * Work outside of the sections that the executor meters, such as writing the receipt and emitting the event. It is
   * added to every charge, so it covers the cost of the longest calls and nothing more.
   */
  unmeasuredGas: 115_200,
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

/**
 * Most gas that the vault takes to settle requests, besides their calldata. Each value is the higher one of the gas rules
 * before and after Amsterdam, for accounts that the vault never paid before. They come from the measurements of the tests
 * in `RelaySettlementGas.t.sol`, which fail if `fixtures/v1/gas.json` has lower values than what a settlement takes.
 */
export const SETTLEMENT_GAS_COEFFICIENTS = {
  /** The cost of the transaction, and what the vault does once in it. */
  baseGas: 165_000,
  /** Consuming the message of a request, paying its relayer and crediting its app. */
  perRequestGas: 360_000,
  /** Hashing a sibling of the path of a message. */
  perSiblingGas: 1_300,
  /** Finding out who earned a latency tip, which may need to record a proof, and accruing it. */
  perLatencyTipGas: 480_000,
} as const;

/** Gas allowance per request for quoting and pricing settlement. */
export const MARGINAL_SETTLEMENT_GAS = 230_000n;

/**
 * Extra post-target gas reserved by `RelayExecutor.executeAndSettle` for in-transaction vault settlement.
 * Together with `EXECUTOR_GAS_COEFFICIENTS.finishGas`, covers cold singleton settlement with a latency tip and max path.
 */
export const ATOMIC_SETTLE_GAS = 1_000_000;
