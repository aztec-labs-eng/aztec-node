/** Why something was not sent. */
export type RelayClientErrorReason =
  /** The clients, the manifest or the artifact of the ledger are not of the same deployment. */
  | 'wrong_deployment'
  /** The client was created without what is needed to send transactions on that chain. */
  | 'no_l1_account'
  | 'no_l2_account'
  /** The L1 account does not have enough AZTEC, or enough ETH for the gas. */
  | 'insufficient_funds'
  /** The app does not have enough AZTEC in the ledger. */
  | 'insufficient_balance'
  /** A request is not of the app whose funds to recover. */
  | 'wrong_app'
  /** The L1 transaction is not one deposit in the vault. */
  | 'not_a_deposit'
  /** The transaction would fail. */
  | 'simulation_failed'
  /** The node does not have the blocks that this needs. Another one can. */
  | 'history_unavailable'
  /** The prices or the deadlines of a request are too old. Build it again. */
  | 'stale_request'
  /** The function of the app does not make the request that was built. */
  | 'request_mismatch';

/** Thrown before sending something that would not work. Branch on `reason`, not on the message. */
export class RelayClientError extends Error {
  constructor(
    public readonly reason: RelayClientErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'RelayClientError';
  }
}
