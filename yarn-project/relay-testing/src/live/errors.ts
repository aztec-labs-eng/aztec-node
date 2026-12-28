/** Why a command of the live tests stops. */
export type LiveTestErrorReason =
  /** The network, the deployment or the account is not one that the tests can use. */
  | 'refused'
  /** The journal is of something else, or another process has it. */
  | 'journal'
  /** What the command would send can cost more than its limits. */
  | 'over_limit'
  /** Something is not in the chain yet. Running the same command again goes on with it. */
  | 'not_included'
  /** A transaction failed in the chain. */
  | 'reverted';

/** A live test cannot go on. The message has no URLs or keys. */
export class LiveTestError extends Error {
  constructor(
    public readonly reason: LiveTestErrorReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'LiveTestError';
  }
}
