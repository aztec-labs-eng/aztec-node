import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { DateProvider } from '@aztec-labs/foundation/timer';

import type { L1TxUtils } from './l1_tx_utils/index.js';

/**
 * State of a publisher lease:
 * - `reserved`: the holder is preparing a transaction. The lease ends if it is not signing by its expiry.
 * - `signing`: a signature may exist or be on its way, so the lease only ends when its holder releases it.
 * - `released`: the lease ended, by release or by expiry, and the publisher may belong to someone else.
 */
export type PublisherLeaseState = 'reserved' | 'signing' | 'released';

/** Thrown when a lease is used in a state that does not allow it. */
export class PublisherLeaseError extends Error {
  constructor(
    message: string,
    public readonly address: EthAddress,
    public readonly generation: number,
  ) {
    super(`${message} (lease ${generation} on publisher ${address})`);
    this.name = 'PublisherLeaseError';
  }
}

/**
 * Exclusive hold on one publisher of a PublisherManager, which does not hand out the publisher again until the lease
 * ends. An ended lease never becomes valid again, and has no effect on later leases on the same publisher.
 *
 * Declare it with `using` to release it if preparation is abandoned. That never ends a lease that is signing.
 */
export class PublisherLease<UtilsType extends L1TxUtils = L1TxUtils> implements Disposable {
  private currentState: PublisherLeaseState = 'reserved';

  /**
   * @param generation - Identifies the lease within its manager. Later leases have higher generations.
   * @param expiresAtMs - Time from which the lease is no longer valid if it is still reserved.
   */
  constructor(
    private readonly leasedPublisher: UtilsType,
    public readonly generation: number,
    public readonly expiresAtMs: number,
    private readonly dateProvider: DateProvider,
  ) {}

  /** Address of the leased publisher. Available also after the lease ends. */
  public get address(): EthAddress {
    return this.leasedPublisher.getSenderAddress();
  }

  public get state(): PublisherLeaseState {
    // Expiry is recorded once seen, so that a clock that moves back cannot revive a lease that was given to another.
    if (this.currentState === 'reserved' && this.dateProvider.now() >= this.expiresAtMs) {
      this.currentState = 'released';
    }
    return this.currentState;
  }

  /**
   * The leased publisher. Throws unless the lease is signing, since a reservation could expire halfway through a send.
   * Do not keep the returned reference after releasing the lease.
   */
  public get publisher(): UtilsType {
    this.assertNotEnded();
    if (this.currentState !== 'signing') {
      throw new PublisherLeaseError('Publisher lease is not signing yet', this.address, this.generation);
    }
    return this.leasedPublisher;
  }

  /**
   * Stops the lease from expiring and gives access to the publisher. Must be called before any signer is, since a remote
   * signer can still answer after a timeout. Throws if the lease has ended or is already signing.
   */
  public startSigning(): void {
    this.assertNotEnded();
    if (this.currentState === 'signing') {
      throw new PublisherLeaseError('Publisher lease is already signing', this.address, this.generation);
    }
    this.currentState = 'signing';
  }

  /**
   * Ends the lease. No-op if it has already ended. Once signing, call it only when no transaction signed under the
   * lease can conflict with the next holder of the publisher.
   */
  public release(): void {
    this.currentState = 'released';
  }

  /** Releases the lease if it is still reserved. */
  public [Symbol.dispose](): void {
    if (this.state === 'reserved') {
      this.release();
    }
  }

  private assertNotEnded(): void {
    if (this.state === 'released') {
      throw new PublisherLeaseError('Publisher lease has expired or was released', this.address, this.generation);
    }
  }
}
