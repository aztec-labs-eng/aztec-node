import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { type DateProvider, execWithSignal, executeTimeout } from '@aztec-labs/foundation/timer';
import { assertOuterGasLimit } from '@aztec-labs/relay-lib';

import type { AssembledRelayCall } from './call-assembler.js';
import {
  MIN_TRANSACTION_GAS,
  type RelayPayment,
  type RelayPrice,
  computeMaxBaseFee,
  computeProfit,
  estimateRelayPrice,
} from './call-price.js';
import type { L1Fees } from './l1-state.js';
import type { RelaySenderMetrics } from './metrics.js';
import type { PreparedRelayCall } from './prepared-call.js';
import type { RelayPublisherLease, SignedTransaction, UnsentTransaction } from './publisher-lease.js';
import type { L1FeeMarket, RelayPublisherPool } from './publisher-pool.js';
import { RelayRejectedError, type RelayResult, toRelayResult } from './rejection.js';
import { computeRelayFees } from './relay-fees.js';
import type { RelaySendResult, RelaySendSlot, RelaySender } from './relay-sender.js';
import type { RelayTransport } from './relay-transport.js';
import type { RelayRequestStore } from './request-store.js';
import { getExecutionWorkKey } from './work-keys.js';

/**
 * After this many blocks, the mempool has dropped a transaction that was not mined. Nodes keep them for about 3 hours. If
 * one is still there, it refuses a replacement that does not pay enough, which is harmless.
 */
const MEMPOOL_BLOCKS = 900n;

/** Time to simulate a call once it has an account, before the account goes back to the others. */
const LEASE_EXPIRY_MS = 60_000;
/** A remote signer could never answer. What it signs after this is not sent, and until then nobody else signs it. */
const SIGN_TIMEOUT_MS = 5000;

/** Limits what the relayer can lose at once, on top of the profit that each execution needs. */
export interface RelaySpendLimit {
  /**
   * Returns whether the relayer can risk an execution, which is signed right after.
   * @param maxSpend - The most that its transaction can cost, in wei.
   */
  canSpend(call: PreparedRelayCall, maxSpend: bigint): boolean;
}

export type L1RelaySenderDeps = {
  pool: Pick<RelayPublisherPool, 'attempts' | 'getFreeAccounts' | 'getFeeMarket' | 'tryAcquireLease'>;
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'get'> };
  transport: RelayTransport;
  /** Least that an execution has to earn, in wei. */
  minProfitWei: bigint;
  spendLimit?: RelaySpendLimit;
  metrics: Pick<RelaySenderMetrics, 'recordSent'>;
  dateProvider: DateProvider;
  log: Logger;
  signTimeoutMs?: number;
};

/**
 * Sends executions from the L1 accounts of the relayer, if they earn enough.
 *
 * Each transaction is offered once and to one place, for the next L1 block. If it is not mined there, the worker prepares
 * the call again, so nothing is ever signed without a simulation and a check of its profit on the last L1 block. Nothing
 * here depends on what the endpoint answers: the journal finds out on L1 what became of the transaction.
 */
export class L1RelaySender implements RelaySender {
  /** Fees of the last L1 block, which all the requests of the block share. */
  private market: { blockHash: string; value: Promise<L1FeeMarket> } | undefined;

  /** Requests that a signer is working on, even after the sender gave up on it. */
  private readonly signing = new Set<string>();

  constructor(private readonly deps: L1RelaySenderDeps) {}

  public getFreeAccounts(): EthAddress[] {
    return this.deps.pool.getFreeAccounts();
  }

  public checkPayment(payment: RelayPayment, account?: EthAddress): Promise<RelayResult<void>> {
    return toRelayResult(async () => this.assertCanEarnEnough(payment, await this.getFees(payment.state, account)));
  }

  public async tryReserve(
    call: AssembledRelayCall,
    account?: EthAddress,
  ): Promise<RelayResult<RelaySendSlot> | { status: 'busy' }> {
    const result = await toRelayResult(() => this.reserve(call, account));
    if (result.status === 'rejected') {
      return result;
    }
    return result.value ? { status: 'ok', value: result.value } : { status: 'busy' };
  }

  private async reserve(call: AssembledRelayCall, account?: EthAddress): Promise<RelaySendSlot | undefined> {
    if (this.signing.has(call.request.id.toString())) {
      return undefined;
    }
    const lease = await this.deps.pool.tryAcquireLease({
      requirement: { gasLimit: call.gasLimit, blobCount: 0 },
      expiresInMs: LEASE_EXPIRY_MS,
      filter: address => !account || address.equals(account),
    });
    if (!lease) {
      return undefined;
    }
    try {
      const fees = await this.getFees(call.state, lease.address);
      this.assertCanEarnEnough(call, fees);
      return {
        account: lease.address,
        fees,
        send: (prepared, signal) => this.send(lease, prepared, signal),
        [Symbol.dispose]: () => lease[Symbol.dispose](),
      };
    } catch (err) {
      lease[Symbol.dispose]();
      throw err;
    }
  }

  /**
   * Returns the fees for the next L1 block.
   * @param account - Has to pay more than its transactions that may still be in the mempool, if there is one.
   */
  private async getFees({ block, nextBlock }: RelayPayment['state'], account?: EthAddress): Promise<L1Fees> {
    const { pool, transport } = this.deps;
    if (this.market?.blockHash !== block.hash) {
      this.market = { blockHash: block.hash, value: pool.getFeeMarket() };
    }
    const { market } = this;
    const value = await market.value.catch(err => {
      if (this.market === market) {
        this.market = undefined;
      }
      throw err;
    });
    const replaced =
      account && transport.hasMempool
        ? pool.attempts
            .getAttempts()
            .filter(
              ({ sender, state, route, target }) =>
                sender.equals(account) &&
                state.type === 'missed' &&
                route.type === 'ordinary' &&
                target.blockNumber + MEMPOOL_BLOCKS > block.number,
            )
        : [];
    return computeRelayFees(value, nextBlock.baseFee, replaced);
  }

  /** Rejects a call that cannot earn enough, whatever its simulation says. */
  private assertCanEarnEnough(payment: RelayPayment, fees: L1Fees): void {
    this.assertProfit(estimateRelayPrice(payment, fees), MIN_TRANSACTION_GAS, payment.state);
  }

  private assertProfit(price: RelayPrice, gas: bigint, { nextBlock }: RelayPayment['state']): void {
    const { minProfitWei } = this.deps;
    const profit = computeProfit(price, gas);
    if (profit < minProfitWei) {
      throw new RelayRejectedError(
        'unprofitable',
        'new-state',
        `It would earn ${profit} wei after its cost, and the minimum is ${minProfitWei}`,
        { maxBaseFee: computeMaxBaseFee(nextBlock.baseFee, minProfitWei - profit, gas) },
      );
    }
  }

  private async send(
    lease: RelayPublisherLease,
    prepared: PreparedRelayCall,
    signal: AbortSignal,
  ): Promise<RelaySendResult> {
    const { tracker, transport, metrics, log, signTimeoutMs = SIGN_TIMEOUT_MS } = this.deps;
    const { id } = prepared.call.request;
    // The last one reads L1, so that the prices of the first are still those of the last block.
    const checked = await toRelayResult(() => Promise.resolve(this.checkBeforeSigning(prepared)));
    const tx = checked.status === 'ok' ? await prepared.getTransactionToSign(lease.address, tracker.requests) : checked;
    if (tx.status === 'rejected') {
      return tx;
    }

    const signed = await executeTimeout(
      () =>
        execWithSignal(
          () => this.sign(lease, { ...tx.value, role: 'execution', work: [{ key: getExecutionWorkKey(id) }] }, id),
          signal,
        ),
      signTimeoutMs,
      'signature of a relay transaction',
    );
    const { hash } = signed.attempt;
    // The signer may have been slow. The journal has the transaction, so the worker tries again after its target.
    if (!(await execWithSignal(() => prepared.call.state.isLatest(), signal))) {
      log.info(`Not sending L1 transaction ${hash}, since there was a new L1 block while it was signed`, { id, hash });
      return { status: 'sent' };
    }
    const delivery = await transport.deliver(signed, signal);
    metrics.recordSent(delivery.status);
    if (delivery.status !== 'accepted') {
      const { status, reason } = delivery;
      log.warn(`The endpoint did not accept L1 transaction ${hash}, which can be mined anyway`, {
        hash,
        status,
        reason,
      });
    }
    return { status: 'sent' };
  }

  private async sign(lease: RelayPublisherLease, tx: UnsentTransaction, id: Fr): Promise<SignedTransaction> {
    const key = id.toString();
    this.signing.add(key);
    try {
      return await this.deps.transport.sign(lease, tx);
    } finally {
      this.signing.delete(key);
    }
  }

  private checkBeforeSigning(prepared: PreparedRelayCall): void {
    const { spendLimit, dateProvider } = this.deps;
    const { price, call } = prepared;
    const { gasLimit, terms, state } = call;
    assertOuterGasLimit(gasLimit);
    this.assertProfit(price, price.gasUsed, state);
    // The next block can be later than expected, if slots were missed.
    if (terms.deadline < BigInt(Math.floor(dateProvider.now() / 1000))) {
      throw new RelayRejectedError('expired', 'new-state', `The deadline ${terms.deadline} has passed`);
    }
    if (spendLimit && !spendLimit.canSpend(prepared, prepared.maxSpend)) {
      throw new RelayRejectedError('spend-limit', 'new-state', 'The relayer cannot risk the cost of the transaction');
    }
  }
}
