import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { AssembledRelayCall } from './call-assembler.js';
import type { RelayPayment, RelayPrice } from './call-price.js';
import type { L1Fees } from './l1-state.js';
import type { PreparedRelayCall } from './prepared-call.js';
import type { RelayRejection, RelayResult } from './rejection.js';

/**
 * What a sender did with a call:
 * - `sent`: it recorded a signed transaction in the journal, and may have sent it. That is no promise that it lands.
 * - `rejected`: it did not sign anything.
 */
export type RelaySendResult = { status: 'sent' } | { status: 'rejected'; rejection: RelayRejection };

/** An L1 account that is reserved to send one call. If it was not used, the account is free again when this is disposed. */
export interface RelaySendSlot extends Disposable {
  readonly account: EthAddress;
  /** What the transaction has to pay per gas. The call is simulated with these fees. */
  readonly fees: L1Fees;

  /**
   * Called with what the simulation of the call says, before it is screened, since that can cost more. Does not replace
   * the checks of `send`.
   * @throws RelayRejectedError if the call is not worth it.
   */
  assertWorthIt(price: RelayPrice, call: AssembledRelayCall): void;

  /**
   * Decides whether a call is worth it, and signs and sends its transaction if so. The store holds the request by then.
   *
   * It has to record the transaction in the journal, with the key of `getExecutionWorkKey`, before anything signed
   * leaves the process. If it throws, the journal alone says whether something may have been sent. It has to settle in
   * a limited time, and does not wait for the transaction to be mined.
   * @param signal - Aborted when the relayer stops. Nothing can be signed after that.
   */
  send(call: PreparedRelayCall, signal: AbortSignal): Promise<RelaySendResult>;
}

/** Sends the calls that the worker prepares, and follows their transactions until their outcome is final. */
export interface RelaySender {
  /** Returns the accounts that can sign a transaction now. It is called often, so it must not read L1. */
  getFreeAccounts(): EthAddress[];

  /**
   * Whether a request that no account tried yet can use one of the free ones now. If not, they are for something that
   * cannot wait. It is called often, like the previous one.
   */
  canUseAnyAccount(): boolean;

  /**
   * Rejects a payment that is not worth it whatever the call does. This does not count as work of the worker, so what it
   * reads from L1 has to be the same for all the requests of a block.
   * @param account - The only account that can send it, if there is one.
   */
  checkPayment(payment: RelayPayment, account?: EthAddress): Promise<RelayResult<void>>;

  /**
   * Reserves an account for a call that was not simulated yet, without waiting for one. Rejects calls that are not worth
   * a simulation from that account. Returns `busy` if no account can send it now.
   * @param account - The only account to use, because an earlier transaction for the same request can still be mined.
   */
  tryReserve(call: AssembledRelayCall, account?: EthAddress): Promise<RelayResult<RelaySendSlot> | { status: 'busy' }>;
}
