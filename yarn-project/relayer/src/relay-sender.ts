import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { AssembledRelayCall } from './call-assembler.js';
import type { RelayPayment, RelayPrice } from './call-price.js';
import type { L1Fees } from './l1-state.js';
import type { PreparedRelayCall } from './prepared-call.js';
import type { RelayRejection, RelayResult } from './rejection.js';

/**
 * What a sender did with a call:
 * - `recorded`: it recorded a signed transaction in the journal, and may have sent it. That is no promise that it lands.
 *   `lastBlock` is the last L1 block that it can be in.
 * - `rejected`: it did not sign anything.
 */
export type RelaySendResult =
  | { status: 'recorded'; outcome: SendOutcome; lastBlock: bigint }
  | { status: 'rejected'; rejection: RelayRejection };

/**
 * How the transaction of a call left the process:
 * - `accepted-privately`: a private endpoint said that it took it. If it does not land, most likely another builder made
 *   those blocks, so the request is not to blame.
 * - `public`: it went to the public mempool, whatever the L1 RPC answered.
 * - `uncertain`: a private endpoint refused it or did not give a clear answer, so it may have it.
 * - `not-sent`: nobody has it.
 */
export type SendOutcome = 'accepted-privately' | 'public' | 'uncertain' | 'not-sent';

/** Outcome of checking a simulated call against a {@link RelaySendQuote}. */
export type RelayQuoteCheck = { status: 'reprice'; quote: RelaySendQuote };

/**
 * Immutable fee quote for one execution window on a reserved {@link RelaySendSlot}. If a simulation shows only a
 * shorter window pays, {@link checkPrice} returns a new quote for that window instead of mutating this one.
 */
export interface RelaySendQuote {
  /** What the transaction has to pay per gas. The call is simulated with these fees. */
  readonly fees: Readonly<L1Fees>;

  /**
   * Checks what the simulation of the call says, before it is screened, since that can cost more. Does not replace the
   * checks of {@link send}.
   */
  checkPrice(price: RelayPrice): RelayQuoteCheck | undefined;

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

/** An L1 account that is reserved to send one call. If it was not used, the account is free again when this is disposed. */
export interface RelaySendSlot extends Disposable {
  readonly account: EthAddress;
  /** Initial immutable fee quote for the call. */
  readonly quote: RelaySendQuote;
}

/** How to reserve an account for a call. */
export type ReserveOptions = {
  /** The only account to use, because an earlier transaction for the same request can still be mined. */
  account?: EthAddress;
  /**
   * Time after which nothing should be executed any more, in seconds. The transaction can be in the next L1 block in any
   * case, but not in later ones that are expected after this time.
   */
  endsAt?: bigint;
  /** Whether that account can only be used if {@link RelaySender.canUseAccount} says so. */
  givesWay?: boolean;
};

/** Sends the calls that the worker prepares, and follows their transactions until their outcome is final. */
export interface RelaySender {
  /** Returns the accounts that can sign a transaction now. It is called often, so it must not read L1. */
  getFreeAccounts(): EthAddress[];

  /**
   * Whether a request that no account tried yet can use one of the free ones now. If not, they are for something that
   * cannot wait. It is called often, like the previous one.
   */
  canUseAnyAccount(): boolean;

  /** The same for one of the free accounts, and a request that gives way to what cannot wait. */
  canUseAccount(account: EthAddress): boolean;

  /**
   * Rejects a payment that is not worth it whatever the call does. This does not count as work of the worker, so what it
   * reads from L1 has to be the same for all the requests of a block.
   * @param account - The only account that can send it, if there is one.
   */
  checkPayment(payment: RelayPayment, account?: EthAddress): Promise<RelayResult<void>>;

  /**
   * Reserves an account for a call that was not simulated yet, without waiting for one. Rejects calls that are not worth
   * a simulation from that account. Returns `busy` if no account can send it now.
   */
  tryReserve(call: AssembledRelayCall, opts?: ReserveOptions): Promise<RelayResult<RelaySendSlot> | { status: 'busy' }>;
}
