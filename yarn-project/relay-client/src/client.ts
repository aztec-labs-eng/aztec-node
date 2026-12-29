import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { RelayDeployment, RelayDepositRecord, RelayManifest } from '@aztec-labs/relay-lib';
import { type AppBalance, type AppBalanceOptions, readAppBalance } from '@aztec-labs/relay-lib/client';
import type { Hex } from 'viem';

import { type RelayClientContext, type RelayClientOptions, createContext } from './context.js';
import { type CreditRecovery, type RecoverCreditsOptions, recoverCredits } from './credits.js';
import { type FundingOptions, type FundingResult, fundApp, resumeFunding } from './funding.js';

/**
 * What an app needs of a relay deployment. It saves nothing: the methods that send
 * something give a record to save, which is what it takes to go on after a failure.
 */
export class RelayClient {
  private constructor(private readonly context: RelayClientContext) {}

  /**
   * Finds a deployment and checks that the L1 client, the node, the wallet and the compiled ledger are of it. It does not
   * compare the code of the L1 contracts, which `aztec relay-contracts verify` does.
   * @param options - Without a wallet or an L1 account, the client only reads that chain.
   */
  static async create(options: RelayClientOptions): Promise<RelayClient> {
    return new RelayClient(await createContext(options));
  }

  get deployment(): RelayDeployment {
    return this.context.deployment;
  }

  get manifest(): RelayManifest {
    return this.context.manifest;
  }

  /**
   * Makes a deposit of AZTEC for an app from the L1 account, and delivers it to the balance of the app. Each call makes
   * another deposit: to go on with one after a failure, use {@link resumeFunding}. If the allowance of the vault is lower
   * than the amount, it is set to exactly the amount.
   * @param app - The L2 contract that makes the requests. Nobody can take back a deposit for a wrong address.
   * @param amount - In AZTEC base units.
   */
  fundApp(app: AztecAddress, amount: bigint, options?: FundingOptions): Promise<FundingResult> {
    return fundApp(this.context, app, amount, options);
  }

  /** Goes on with a deposit, from its record or from the hash of its transaction. It never makes another one. */
  resumeFunding(deposit: RelayDepositRecord | { txHash: Hex }, options?: FundingOptions): Promise<FundingResult> {
    return resumeFunding(this.context, deposit, options);
  }

  /** Reads where the AZTEC of an app is. */
  getAppBalance(app: AztecAddress, options: AppBalanceOptions = {}): Promise<AppBalance> {
    const { l1, node, deployment, manifest, chainTip } = this.context;
    const defaults = { chainTip, fromBlock: BigInt(manifest.preparedAtBlock) };
    return readAppBalance(app, deployment, { l1, node }, { ...defaults, ...options });
  }

  /**
   * Brings to the balance of an app all that the vault owes it or sent it. Repeating it never pays anything twice. If a
   * transaction was sent and its result is not known, repeating it can cost gas again.
   */
  recoverCredits(app: AztecAddress, options?: RecoverCreditsOptions): Promise<CreditRecovery> {
    return recoverCredits(this.context, app, options);
  }
}
