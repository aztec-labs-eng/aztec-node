import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import type { Fr } from '@aztec-labs/aztec.js/fields';
import type { TxHash } from '@aztec-labs/aztec.js/tx';
import type {
  RelayDeployment,
  RelayDepositRecord,
  RelayManifest,
  RelayQuote,
  RelayRequestDraft,
  RelayRequestRecord,
  RelayWithdrawalRecord,
  TargetCall,
} from '@aztec-labs/relay-lib';
import {
  type AppBalance,
  type AppBalanceOptions,
  type RelayMarketSnapshot,
  type RelayRequestStatus,
  type RequestStatusOptions,
  type SearchResult,
  type WithdrawalStatus,
  type WithdrawalStatusOptions,
  getRequestStatus,
  getWithdrawalStatus,
  readAppBalance,
} from '@aztec-labs/relay-lib/client';
import type { Hex } from 'viem';

import { type RelayClientContext, type RelayClientOptions, assertDeployment, createContext } from './context.js';
import { type CreditRecovery, type RecoverCreditsOptions, recoverCredits } from './credits.js';
import { type FundingOptions, type FundingResult, fundApp, resumeFunding } from './funding.js';
import {
  type ExecutionQuoteOptions,
  type ExecutionResult,
  type QuotedRequest,
  type RequestOptions,
  type SendRequestOptions,
  type VanillaRequestOptions,
  type WaitForExecutionOptions,
  buildRequest,
  buildVanillaRequest,
  findRequestById,
  findRequestsByTxHash,
  quoteExecution,
  sendRequest,
  waitForExecution,
} from './requests.js';
import {
  type FundsRecovery,
  type RecoverFundsOptions,
  type SettleOptions,
  type SettlementResult,
  recoverFunds,
  settle,
} from './settlement.js';
import { type FinalizeWithdrawalOptions, finalizeWithdrawal } from './withdrawals.js';

/**
 * What an app needs of a relay deployment: funds, requests, and how they are. It saves nothing: the methods that send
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
    const { l1, node, deployment, chainTip } = this.context;
    return readAppBalance(app, deployment, { l1, node }, { chainTip, ...this.getDefaultRange(), ...options });
  }

  /**
   * Brings to the balance of an app all that the vault owes it or sent it. Repeating it never pays anything twice. If a
   * transaction was sent and its result is not known, repeating it can cost gas again.
   */
  recoverCredits(app: AztecAddress, options?: RecoverCreditsOptions): Promise<CreditRecovery> {
    return recoverCredits(this.context, app, options);
  }

  /** Tells what a request for a call would offer and cost with the current prices, before there is one. */
  quoteExecution(options: ExecutionQuoteOptions): Promise<RelayQuote<RelayMarketSnapshot>> {
    return quoteExecution(this.context, options);
  }

  /** Builds a request for an L1 call whose arguments are all known, with the current prices, and tells its costs. */
  buildVanillaRequest(app: AztecAddress, call: TargetCall, options: VanillaRequestOptions): Promise<QuotedRequest> {
    return buildVanillaRequest(this.context, app, call, options);
  }

  /** Builds a request with one of the builders of `relay-lib`, with the current prices, and tells its costs. */
  buildRequest(
    app: AztecAddress,
    options: RequestOptions,
    build: Parameters<typeof buildRequest>[3],
    targetGas?: number,
  ): Promise<QuotedRequest> {
    return buildRequest(this.context, app, options, build, targetGas);
  }

  /** Sends the transaction of the app that makes a request, if a simulation makes that request. */
  async sendRequest(
    request: RelayRequestDraft & { anchorTimestamp?: bigint },
    interaction: ContractFunctionInteraction,
    options: SendRequestOptions,
  ): Promise<RelayRequestRecord> {
    assertDeployment(this.context, request.deployment);
    return await sendRequest(this.context, request, interaction, options);
  }

  /**
   * Finds the record of a request that may have been sent, from its ID or from the draft that was saved before. It is
   * `not-found` if no L2 block has it, and `history-unavailable` if one does and the node lost what it did.
   */
  async findRequestById(request: Fr | RelayRequestDraft): Promise<SearchResult<{ record: RelayRequestRecord }>> {
    if ('deployment' in request) {
      assertDeployment(this.context, request.deployment);
    }
    return await findRequestById(this.context, request);
  }

  /** Finds the records of all the requests of an L2 transaction. They do not have the payloads. */
  findRequestsByTxHash(txHash: TxHash): Promise<SearchResult<{ records: RelayRequestRecord[] }>> {
    return findRequestsByTxHash(this.context, txHash);
  }

  /** Reads how a request is. */
  async getRequestStatus(record: RelayRequestRecord, options?: RequestStatusOptions): Promise<RelayRequestStatus> {
    assertDeployment(this.context, record.deployment);
    const { fromBlock = this.getDefaultRange().fromBlock } = record;
    return await getRequestStatus(record, this.context, { fromBlock, ...options });
  }

  /** Waits until somebody executes a request, or until nobody can. If the time is over, the outcome says so. */
  async waitForExecution(record: RelayRequestRecord, options: WaitForExecutionOptions): Promise<ExecutionResult> {
    assertDeployment(this.context, record.deployment);
    return await waitForExecution(this.context, record, options);
  }

  /**
   * Settles the requests that can be settled, so that the vault owes the app what they did not use. Anyone can do it, for
   * any app, and pays the gas in ETH. Repeating it pays nothing twice, also with requests that are settled. If a transaction
   * was sent and its result is not known, repeating it can cost gas again.
   * @returns How each request is, once for each one.
   */
  settle(records: RelayRequestRecord[], options?: SettleOptions): Promise<SettlementResult[]> {
    return settle(this.context, records, options);
  }

  /**
   * Settles the requests of an app and brings to its balance all that comes back. Repeating it pays nothing twice, but can
   * cost gas again, as with {@link settle}.
   */
  recoverFunds(app: AztecAddress, options: RecoverFundsOptions): Promise<FundsRecovery> {
    return recoverFunds(this.context, app, options);
  }

  /** Reads how a withdrawal is. Only a function of the app can start one. */
  async getWithdrawalStatus(
    record: RelayWithdrawalRecord,
    options?: WithdrawalStatusOptions,
  ): Promise<WithdrawalStatus> {
    assertDeployment(this.context, record.deployment);
    return await getWithdrawalStatus(record, this.context, { ...this.getDefaultRange(), ...options });
  }

  /** Has the vault pay a withdrawal, unless it did. The L1 account pays the gas, and the recipient gets the AZTEC. */
  async finalizeWithdrawal(
    record: RelayWithdrawalRecord,
    options?: FinalizeWithdrawalOptions,
  ): Promise<WithdrawalStatus> {
    assertDeployment(this.context, record.deployment);
    return await finalizeWithdrawal(record, this.context, { ...this.getDefaultRange(), ...options });
  }

  private getDefaultRange(): { fromBlock: bigint } {
    return { fromBlock: BigInt(this.context.manifest.preparedAtBlock) };
  }
}
