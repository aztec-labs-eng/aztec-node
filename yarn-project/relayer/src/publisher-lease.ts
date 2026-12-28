import type { L1Attempt, L1AttemptRoute, L1AttemptTarget } from '@aztec-labs/ethereum/l1-attempts';
import type { L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import type { PublisherLease, PublisherLeaseState } from '@aztec-labs/ethereum/publisher-manager';
import { pick } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from 'viem';
import { mainnet } from 'viem/chains';

import type { RelayPublisher, RelayPurpose } from './publisher.js';
import { getVaultAction } from './work-keys.js';

/** A transaction to sign, which is sent by other means than the `L1TxUtils` of the account. */
export type UnsentTransaction = RelayPurpose & {
  to: Hex;
  data?: Hex;
  value?: bigint;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** Last block that it is meant to land in. */
  target: L1AttemptTarget;
  /** The only nonce that it can have, if something else depends on it. If unset, it gets the next one of the account. */
  nonce?: number;
};

/** A transaction to send through private endpoints, which are asked to include it no later than the target. */
export type PrivateTransaction = UnsentTransaction & {
  /** IDs of all the endpoints that will get it. Not their URLs, which can hold credentials. */
  endpointIds: string[];
  /** ID of the bundle that it will be offered in, if any. */
  bundleId?: string;
};

/** A signed transaction, once it is in the journal. */
export type SignedTransaction = { attempt: L1Attempt; serializedTransaction: Hex };

/**
 * Exclusive hold on an L1 account of the relayer, to send one transaction. Ends by itself if it is not used before its
 * expiry, or at the end of its scope if declared with `using`. Once used, the relayer frees the account when nothing that
 * was signed with it can conflict with another transaction.
 */
export class RelayPublisherLease implements Disposable {
  constructor(
    private readonly lease: PublisherLease,
    private readonly publisher: RelayPublisher,
  ) {}

  public get address(): EthAddress {
    return this.lease.address;
  }

  public get state(): PublisherLeaseState {
    return this.lease.state;
  }

  /** Time from which the lease can no longer be used, if it has not been until then. */
  public get expiresAtMs(): number {
    return this.lease.expiresAtMs;
  }

  /**
   * Signs a transaction and records it, without sending it. Whoever gets the signed bytes can send them at any time, so
   * give them only to those endpoints, and keep them out of logs, storage and errors: `redactFromError` removes them from
   * the errors of viem. The account is not used again before the target passes.
   */
  public signPrivate({ endpointIds, bundleId, ...tx }: PrivateTransaction): Promise<SignedTransaction> {
    return this.sign(tx, { type: 'private', endpointIds }, bundleId);
  }

  /**
   * Signs a transaction and records it, to send it through the RPC of the node without speed-ups. Everyone can see it
   * there and copy it, so on mainnet this is only available for calls to the vault. The account is not used again before
   * the target passes, and a later transaction with the same nonce has to pay more for the mempool to accept it.
   */
  public async signForMempool(tx: UnsentTransaction): Promise<SignedTransaction> {
    // Nobody gains by copying a call to the vault, since it pays the same accounts whoever sends it.
    const isSafeToShow = tx.work.length > 0 && tx.work.every(({ key }) => getVaultAction(key) !== undefined);
    if (this.publisher.l1ChainId === mainnet.id && !isSafeToShow) {
      throw new Error('Transactions of the relayer that others can copy are not signed on mainnet');
    }
    return await this.sign(tx, { type: 'ordinary', kind: 'initial' });
  }

  /**
   * Gives access to the `L1TxUtils` of the account to send one transaction through the RPC of the node, with speed-ups.
   * Not for executions, whose fees cannot change without another simulation. The account is not leased again until
   * monitoring ends and the journal has seen what became of the nonce.
   * @param send - Must send with `sendAndMonitorTransaction`, await it, and not keep the `L1TxUtils`. It throws
   *   `DisplacedTransactionError` if an earlier transaction of the relayer used the nonce.
   */
  public async sendOrdinary<T>(purpose: RelayPurpose, send: (l1TxUtils: L1TxUtils) => Promise<T>): Promise<T> {
    this.lease.startSigning();
    this.publisher.startOrdinaryUse(this.lease, purpose);
    try {
      return await send(this.lease.publisher);
    } finally {
      this.publisher.endOrdinaryUse(this.lease);
    }
  }

  /** Ends the lease if it was not used. */
  public [Symbol.dispose](): void {
    this.lease[Symbol.dispose]();
  }

  private async sign(tx: UnsentTransaction, route: L1AttemptRoute, bundleId?: string): Promise<SignedTransaction> {
    this.lease.startSigning();
    try {
      const fees = pick(tx, 'gasLimit', 'maxFeePerGas', 'maxPriorityFeePerGas');
      const nonce = this.publisher.getNextNonce();
      if (tx.nonce !== undefined && tx.nonce !== nonce) {
        throw new Error(`The next nonce of ${this.address} is ${nonce}, and the transaction is for ${tx.nonce}`);
      }
      const { hash, serializedTransaction } = await this.lease.publisher.signWithoutSending(tx, { nonce, ...fees });
      const attempt = await this.publisher.journal.record({
        ...fees,
        ...pick(tx, 'role', 'work', 'target', 'value'),
        ...pick(this.publisher, 'deployment', 'payee'),
        hash,
        nonce,
        sender: this.address,
        route,
        bundleId,
      });
      return { attempt, serializedTransaction };
    } finally {
      // If it was recorded, the journal keeps the account from being leased. If not, nobody gets the signed bytes.
      this.lease.release();
    }
  }
}
