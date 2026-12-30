import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from 'viem';

import { computeSignedTransactionHash } from '../blob_tx.js';
import type { L1Attempt } from '../l1_attempts/attempt.js';

/** A transaction of an offer. */
export type OfferedTransaction = { role: 'proposal' | 'proof' | 'exit' | 'check'; hash: Hex; sender: EthAddress };

/** What to offer to private endpoints, without its signed bytes, once a journal has it. */
export type PrivateOffer = {
  /**
   * - `proof`: an epoch proof with what goes with it, which an endpoint can leave out: the proposal that it needs, before
   *   it, and exits after it. If a check goes last, it cannot be left out. An `L1BundleJournal` has it.
   * - `exit`: an exit alone, which cannot be left out. The `L1AttemptJournal` of its account has it.
   */
  type: 'proof' | 'exit';
  /** Identifies the offer in its journal and in the logs. */
  id: string;
  /** The only endpoints that can get it. */
  endpointIds: string[];
  /**
   * Last block that they are asked to include it in. The only one for a proof. An exit alone can also land in those before,
   * from the next one on.
   */
  targetBlockNumber: bigint;
  /** In the order in which they have to be mined. */
  transactions: OfferedTransaction[];
};

/** Returns whether an endpoint can leave a transaction out of an offer. The proof and its check never, nor an exit alone. */
export function canBeLeftOut(
  { type }: Pick<PrivateOffer, 'type'>,
  { role }: Pick<OfferedTransaction, 'role'>,
): boolean {
  return type === 'proof' && role !== 'proof' && role !== 'check';
}

/**
 * How far a recorded offer got during submission:
 * - `untouched`: the signed transactions were never taken, so nothing was sent and the journal may still discard it.
 * - `taken-not-sent`: the signed transactions were taken to prepare requests, but no endpoint write began on this
 *   call. Nothing left the process here, though the bundle journal still forbids discarding after consumption.
 * - `maybe-sent`: an endpoint write started, or the offer was already offered earlier, so an endpoint may have it even
 *   after a refusal or timeout.
 */
export type OfferDeliveryStage = 'untouched' | 'taken-not-sent' | 'maybe-sent';

/**
 * An offer that a journal has, and the only thing that a private transport accepts. It has the signed bytes, which are
 * never stored, so nothing can be offered again after a restart.
 */
export class RecordedOffer {
  #signedTransactions: Hex[] | undefined;

  /** Only for those who write to the journal of the offer. */
  constructor(
    public readonly offer: PrivateOffer,
    signedTransactions: Hex[],
  ) {
    this.#signedTransactions = signedTransactions;
  }

  /** Whether something took the signed transactions, so an endpoint may have them. */
  public get wasOffered(): boolean {
    return this.#signedTransactions === undefined;
  }

  /** Returns the signed transactions in order, only once. Whoever takes them sends them to all the endpoints. */
  public takeSignedTransactions(): Hex[] {
    const signedTransactions = this.#signedTransactions;
    if (!signedTransactions) {
      throw new Error(`${this.offer.id} was already offered`);
    }
    this.#signedTransactions = undefined;
    return signedTransactions;
  }
}

/** Returns the offer of an exit alone, from what the journal of its account returned. */
export function toExitOffer({ hash, sender, route, target }: L1Attempt, serializedTransaction: Hex): RecordedOffer {
  if (route.type !== 'private') {
    throw new Error(`L1 transaction ${hash} was not recorded for a private endpoint`);
  }
  if (computeSignedTransactionHash(serializedTransaction) !== hash) {
    throw new Error(`The signed transaction is not the recorded one, ${hash}`);
  }
  const offer: PrivateOffer = {
    type: 'exit',
    id: hash,
    endpointIds: route.endpointIds,
    targetBlockNumber: target.blockNumber,
    transactions: [{ role: 'exit', hash, sender }],
  };
  return new RecordedOffer(offer, [serializedTransaction]);
}
