/** Why something was not sent. */
export type RelayClientErrorReason =
  /** The clients, the manifest or the artifact of the ledger are not of the same deployment. */
  | 'wrong_deployment'
  /** The client was created without what is needed to send transactions on that chain. */
  | 'no_l1_account'
  | 'no_l2_account'
  /** The L1 account does not have enough AZTEC, or enough ETH for the gas. */
  | 'insufficient_funds'
  /** The L1 transaction is not one deposit in the vault. */
  | 'not_a_deposit'
  /** The transaction would fail. */
  | 'simulation_failed';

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
