import type { Logger } from '@aztec-labs/foundation/log';
import { execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';

import { describeError } from './errors.js';
import type { CanonicalL1State } from './l1-state.js';
import type {
  PrivateTransaction,
  RelayPublisherLease,
  SignedTransaction,
  UnsentTransaction,
} from './publisher-lease.js';
import type { Delivery, RelayTransport } from './relay-transport.js';

/** A remote signer could never answer. What it signs after this is not sent, and until then nobody else signs it. */
const SIGN_TIMEOUT_MS = 5000;

/**
 * Signs transactions that were just simulated, and offers each one once. Nothing is sent if there is another L1 block by
 * the time it is signed, or if anything else that it depends on changed. Whatever happens after the signature, the
 * journal of L1 attempts has the transaction.
 */
export class TransactionDispatcher {
  /** Work that a signer has, even after the dispatcher gave up on it. */
  private readonly signing = new Set<string>();

  constructor(
    private readonly transport: RelayTransport,
    private readonly log: Logger,
    private readonly signTimeoutMs = SIGN_TIMEOUT_MS,
  ) {}

  /** Whether a signer may still sign something for some work, so that nothing else can be signed for it. */
  public isSigning(workKey: string): boolean {
    return this.signing.has(workKey);
  }

  /** Whether a signer may still sign something for any work whose key passes a check. */
  public isSigningAny(matches: (workKey: string) => boolean): boolean {
    return [...this.signing].some(matches);
  }

  /**
   * Signs a transaction, records it and sends it.
   * @param state - The one on which it was simulated.
   * @param signal - Aborted when the relayer stops. Nothing is sent after that.
   * @param confirm - Throws if something else that the transaction depends on changed while it was signed.
   * @returns What the endpoint said, or undefined if it was not sent because something changed.
   */
  public async dispatch(
    lease: RelayPublisherLease,
    tx: UnsentTransaction,
    state: Pick<CanonicalL1State, 'isLatest'>,
    signal: AbortSignal,
    confirm?: () => Promise<void>,
  ): Promise<Delivery | undefined> {
    const signed = await this.sign(tx, () => this.transport.sign(lease, tx), signal);
    const { hash } = signed.attempt;
    const context = { hash, work: tx.work.map(({ key }) => key) };
    // The signer may have been slow. The transaction is tried again after its target, since the journal has it.
    try {
      await execWithSignal(() => confirm?.() ?? Promise.resolve(), signal);
    } catch (err) {
      signal.throwIfAborted();
      const reason = describeError(err);
      this.log.info(`Not sending L1 transaction ${hash}, since it could not be confirmed`, { ...context, reason });
      return undefined;
    }
    if (!(await execWithSignal(() => state.isLatest(), signal))) {
      this.log.info(`Not sending L1 transaction ${hash}, since there was a new L1 block while it was signed`, context);
      return undefined;
    }
    const delivery = await this.transport.deliver(signed, signal);
    if (delivery.status !== 'accepted') {
      this.log.warn(`The endpoint did not accept L1 transaction ${hash}, which can be mined anyway`, {
        ...context,
        ...delivery,
      });
    }
    return delivery;
  }

  /**
   * Signs a transaction for a bundle and records it, without sending it anywhere.
   * @param signal - Aborted when nobody wants it any more. What is signed after that is thrown away.
   */
  public signForBundle(
    lease: RelayPublisherLease,
    tx: PrivateTransaction & { bundleId: string },
    signal: AbortSignal,
  ): Promise<SignedTransaction> {
    return this.sign(tx, () => lease.signPrivate(tx), signal);
  }

  private sign(
    { work }: Pick<UnsentTransaction, 'work'>,
    sign: () => Promise<SignedTransaction>,
    signal: AbortSignal,
  ): Promise<SignedTransaction> {
    const run = async () => {
      const keys = work.map(({ key }) => key);
      keys.forEach(key => this.signing.add(key));
      try {
        return await sign();
      } finally {
        keys.forEach(key => this.signing.delete(key));
      }
    };
    return executeTimeout(() => execWithSignal(run, signal), this.signTimeoutMs, 'signature of a relay transaction');
  }
}
