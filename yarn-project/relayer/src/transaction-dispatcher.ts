import type { Logger } from '@aztec-labs/foundation/log';
import { execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import type { Hex } from 'viem';

import { describeError } from './errors.js';
import type { CanonicalL1State } from './l1-state.js';
import type {
  PrivateTransaction,
  RelayPublisherLease,
  SignedTransaction,
  UnsentTransaction,
} from './publisher-lease.js';
import type { RelayPublisherPool } from './publisher-pool.js';
import type { Delivery, RelayTransport } from './relay-transport.js';

/** A remote signer could never answer. What it signs after this is not sent, and until then nobody else signs it. */
const SIGN_TIMEOUT_MS = 5000;

/**
 * Signs transactions that were just simulated, and offers each one once. Nothing is sent if there is another L1 block by
 * the time it is signed, or if anything else that it depends on changed. Whatever happens after the signature, the
 * journal of L1 attempts has the transaction. If it is certain that nobody got it, its account only waits for the next
 * block, and not for the last one that it could be in.
 */
export class TransactionDispatcher {
  /** Work that a signer has, even after the dispatcher gave up on it. */
  private readonly signing = new Set<string>();

  constructor(
    private readonly transport: RelayTransport,
    private readonly pool: { readonly attempts: Pick<RelayPublisherPool['attempts'], 'shortenTarget'> },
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
   * @param canDeliver - Final synchronous check of policy that may change during confirmation or the L1 read.
   * @returns What the endpoint said, or undefined if it was certainly not sent, because something changed.
   */
  public async dispatch(
    lease: RelayPublisherLease,
    tx: UnsentTransaction,
    state: Pick<CanonicalL1State, 'isLatest' | 'nextBlock'>,
    signal: AbortSignal,
    confirm?: () => Promise<void>,
    canDeliver: () => boolean = () => true,
  ): Promise<Delivery | undefined> {
    const signed = await this.sign(
      tx,
      () => this.transport.sign(lease, tx, state),
      signal,
      late => this.giveUp(late.attempt.hash),
    );
    const { hash } = signed.attempt;
    let delivery: Delivery | undefined;
    // From the moment that the delivery starts, only its answer can say that nothing was sent.
    let wasSent = false;
    try {
      if ((await this.canSend(hash, tx, state, signal, confirm)) && canDeliver()) {
        wasSent = true;
        delivery = await signed.deliver(signal);
        wasSent = delivery.status !== 'not-sent';
      }
    } finally {
      if (!wasSent) {
        await this.giveUp(hash);
      }
    }
    if (delivery && delivery.status !== 'accepted') {
      const problem =
        delivery.status === 'not-sent'
          ? `L1 transaction ${hash} was not sent`
          : `The endpoint did not accept L1 transaction ${hash}, which can be mined anyway`;
      this.log.warn(problem, { hash, work: tx.work.map(({ key }) => key), ...delivery });
    }
    return wasSent ? delivery : undefined;
  }

  /** Checks that nothing changed while a transaction was signed. */
  private async canSend(
    hash: Hex,
    tx: UnsentTransaction,
    state: Pick<CanonicalL1State, 'isLatest'>,
    signal: AbortSignal,
    confirm?: () => Promise<void>,
  ): Promise<boolean> {
    const context = { hash, work: tx.work.map(({ key }) => key) };
    // The signer may have been slow.
    try {
      await execWithSignal(() => confirm?.() ?? Promise.resolve(), signal);
    } catch (err) {
      signal.throwIfAborted();
      const reason = describeError(err);
      this.log.info(`Not sending L1 transaction ${hash}, since it could not be confirmed`, { ...context, reason });
      return false;
    }
    if (!(await execWithSignal(() => state.isLatest(), signal))) {
      this.log.info(`Not sending L1 transaction ${hash}, since there was a new L1 block while it was signed`, context);
      return false;
    }
    return true;
  }

  /** Frees the account of a transaction that nobody got after the next block. Never throws. */
  private async giveUp(hash: Hex): Promise<void> {
    try {
      await this.pool.attempts.shortenTarget(hash);
    } catch (err) {
      this.log.warn(`The account of L1 transaction ${hash}, which was not sent, waits until its last block`, {
        hash,
        reason: describeError(err),
      });
    }
  }

  /**
   * Signs a transaction for a bundle and records it, without sending it anywhere. Nothing stops it before its limit of
   * time, so that whoever calls this keeps the request until the journal has the transaction.
   */
  public signForBundle(
    lease: RelayPublisherLease,
    tx: PrivateTransaction & { bundleId: string },
  ): Promise<SignedTransaction> {
    return this.sign(tx, () => lease.signPrivate(tx));
  }

  /** @param onLate - Called with what is signed once nobody waits for it, which is not sent. Must not throw. */
  private async sign<T>(
    { work }: Pick<UnsentTransaction, 'work'>,
    sign: () => Promise<T>,
    signal?: AbortSignal,
    onLate?: (signed: T) => Promise<void>,
  ): Promise<T> {
    let signed: { value: T } | undefined;
    let hasEnded = false;
    const run = async () => {
      const keys = work.map(({ key }) => key);
      keys.forEach(key => this.signing.add(key));
      try {
        signed = { value: await sign() };
        if (hasEnded) {
          await onLate?.(signed.value);
        }
        return signed.value;
      } finally {
        keys.forEach(key => this.signing.delete(key));
      }
    };
    const name = 'signature of a relay transaction';
    try {
      return await executeTimeout(() => (signal ? execWithSignal(run, signal) : run()), this.signTimeoutMs, name);
    } catch (err) {
      hasEnded = true;
      if (signed) {
        await onLate?.(signed.value);
      }
      throw err;
    }
  }
}
