import type { L1Attempt, L1AttemptTarget } from '@aztec-labs/ethereum/l1-attempts';
import type { L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import type { PublisherLease, PublisherLeaseState } from '@aztec-labs/ethereum/publisher-manager';
import { pick } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from 'viem';

import type { RelayPublisher, RelayPurpose } from './publisher.js';

/** A transaction to send through a private endpoint. */
export type PrivateTransaction = RelayPurpose & {
  to: Hex;
  data?: Hex;
  value?: bigint;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** Last block that the endpoint is asked to include it in. */
  target: L1AttemptTarget;
  /** Name of the endpoint for logs. Not its URL, which can hold credentials. */
  provider: string;
};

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
   * give them only to the endpoint, and keep them out of logs, storage and errors: `redactFromError` removes them from
   * the errors of viem. The account is not used again before the target passes.
   */
  public async signPrivate(tx: PrivateTransaction): Promise<{ attempt: L1Attempt; serializedTransaction: Hex }> {
    this.lease.startSigning();
    try {
      const fees = pick(tx, 'gasLimit', 'maxFeePerGas', 'maxPriorityFeePerGas');
      const nonce = this.publisher.getNextNonce();
      const { hash, serializedTransaction } = await this.lease.publisher.signWithoutSending(tx, { nonce, ...fees });
      const attempt = await this.publisher.journal.record({
        ...fees,
        ...pick(tx, 'role', 'work', 'target', 'value'),
        ...pick(this.publisher, 'deployment', 'payee'),
        hash,
        nonce,
        sender: this.address,
        route: { type: 'private', provider: tx.provider },
      });
      return { attempt, serializedTransaction };
    } finally {
      // If it was recorded, the journal keeps the account from being leased. If not, nobody gets the signed bytes.
      this.lease.release();
    }
  }

  /**
   * Gives access to the `L1TxUtils` of the account to send one transaction through the RPC of the node, with speed-ups.
   * The account is not leased again until monitoring ends and the journal has seen what became of the nonce.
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
}
