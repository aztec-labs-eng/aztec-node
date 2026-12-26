/** Why the relay contracts cannot be deployed. */
export type RelayDeploymentErrorReason =
  /** The client, the account, the release or the ledger is not the one that the manifest is for. */
  | 'wrong_manifest'
  /** The rollup is not what the caller says, or not the one of the network. */
  | 'wrong_rollup'
  /** The account has code, transactions that are not included, or not enough ETH. */
  | 'unusable_account'
  /** The nonce of the manifest was used for something else, so the contracts can never have its addresses. */
  | 'nonce_used'
  /** The deployment fails, or cannot be simulated. */
  | 'simulation_failed'
  /** The transaction is not included yet. Trying again continues the same deployment. */
  | 'not_included'
  /** The contracts are not where the manifest says. */
  | 'not_deployed';

/** The relay contracts cannot be deployed as asked. The message has no URLs or keys. */
export class RelayDeploymentError extends Error {
  constructor(
    public readonly reason: RelayDeploymentErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'RelayDeploymentError';
  }
}
