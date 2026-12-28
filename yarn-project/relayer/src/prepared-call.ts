import type { L1AttemptTarget } from '@aztec-labs/ethereum/l1-attempts';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from 'viem';

import type { AssembledRelayCall, ProjectedRelayCall, RelayCall } from './call-assembler.js';
import type { RelayPrice } from './call-price.js';
import type { L1Fees, RelayTransaction } from './l1-state.js';
import { RelayRejectedError, type RelayResult, toRelayResult } from './rejection.js';
import type { RelayRequestStore } from './request-store.js';

/** A transaction as `RelayPublisherLease.signPrivate` takes it. */
export type TransactionToSign = L1Fees & {
  to: Hex;
  data: Hex;
  value: bigint;
  gasLimit: bigint;
  /** The block that it was simulated in. */
  target: L1AttemptTarget;
};

/**
 * A call that succeeded in a simulation. The transaction can only be had from {@link getTransactionToSign}, which
 * checks that the simulation still holds. Success is no promise for execution: a target can tell a simulation from a
 * real block, and other transactions can come first.
 */
export class PreparedRelayCall {
  readonly #tx: RelayTransaction;

  constructor(
    /** What was simulated, with the L1 block, the roots, the L2 block and the deadline that it depends on. */
    public readonly call: AssembledRelayCall,
    tx: RelayTransaction,
    public readonly price: RelayPrice,
  ) {
    this.#tx = tx;
  }

  /** The most that the transaction can cost, in wei. */
  public get maxSpend(): bigint {
    return this.#tx.gasLimit * this.#tx.maxFeePerGas;
  }

  /**
   * Returns the simulated transaction if it is still for the next L1 block and for the same request. Never throws.
   * Sign it at once, with these fees: others need another simulation.
   * @param sender - The account that will sign it.
   * @param requests - The current store of the tracker, where the request has to be retained.
   */
  public getTransactionToSign(
    sender: EthAddress,
    requests: Pick<RelayRequestStore, 'get'>,
  ): Promise<RelayResult<TransactionToSign>> {
    return toRelayResult(async () => {
      const { state } = this.call;
      const tx = await getCurrentTransaction(this.call, this.#tx, sender, requests);
      const target = { blockNumber: state.nextBlock.number, parentHash: state.block.hash };
      return { ...tx, value: 0n, target };
    });
  }
}

/**
 * A call that succeeded in a simulation right after a proof. It is another class so that nothing that sends calls by
 * themselves takes it.
 */
export class PreparedBundledCall {
  readonly #tx: RelayTransaction;

  constructor(
    public readonly projected: ProjectedRelayCall,
    tx: RelayTransaction,
    public readonly price: RelayPrice,
  ) {
    this.#tx = tx;
  }

  /** The most that the transaction can cost, in wei. */
  public get maxSpend(): bigint {
    return this.#tx.gasLimit * this.#tx.maxFeePerGas;
  }

  /**
   * Returns the simulated transaction, to sign it at once for a bundle with the proof, if L1 has no other block since and
   * the request is still the same. Its target is the block of the simulation. Never throws.
   */
  public getTransactionToSign(
    sender: EthAddress,
    requests: Pick<RelayRequestStore, 'get'>,
  ): Promise<RelayResult<TransactionToSign>> {
    return toRelayResult(async () => {
      const tx = await getCurrentTransaction(this.projected.call, this.#tx, sender, requests);
      const { block, nextBlock } = this.projected.call.state;
      const isNext = nextBlock.number === block.number + 1n;
      return {
        ...tx,
        value: 0n,
        target: { blockNumber: nextBlock.number, ...(isNext ? { parentHash: block.hash } : {}) },
      };
    });
  }
}

/** Returns a simulated transaction if its simulation still holds. Throws a RelayRejectedError if not. */
async function getCurrentTransaction(
  { request, state }: RelayCall,
  { sender: simulatedSender, ...tx }: RelayTransaction,
  sender: EthAddress,
  requests: Pick<RelayRequestStore, 'get'>,
): Promise<Omit<RelayTransaction, 'sender'>> {
  if (sender.toString() !== simulatedSender) {
    throw stale(`The simulation was for sender ${simulatedSender}`);
  }
  const current = await requests.get(request.id);
  const isSameRequest =
    current !== undefined &&
    current.txHash.equals(request.txHash) &&
    current.inclusion?.blockHash === request.inclusion?.blockHash &&
    current.payload.status === 'available' &&
    current.attempted;
  if (!isSameRequest) {
    throw stale('The L2 chain or the store no longer has the request as it was simulated, or it is not retained');
  }
  // Last, so that as little time as possible passes until it is signed.
  if (!(await state.isLatest())) {
    throw stale(`L1 block ${state.block.number} is not the last one any more`);
  }
  return tx;
}

function stale(message: string): RelayRejectedError {
  return new RelayRejectedError('stale', 'new-state', message);
}
