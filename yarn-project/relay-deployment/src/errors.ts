/** Why the relay contracts cannot be deployed. */
export type RelayDeploymentErrorReason =
  /** The client, the release or the ledger is not the one that the manifest is for. */
  | 'wrong_manifest'
  /** The rollup is not what the caller says, or not the one of the network. */
  | 'wrong_rollup'
  /** The account does not have enough ETH. */
  | 'insufficient_funds'
  /** Somebody deployed other contracts at the addresses of the manifest. */
  | 'addresses_taken'
  /** The answers of the RPC are not from the same chain, or it is behind. Trying again can work. */
  | 'inconsistent_rpc'
  /** The factory has to make other deployments before the one of the manifest. */
  | 'not_next'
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
