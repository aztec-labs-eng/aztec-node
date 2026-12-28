import type { PlannedBundle, PlannedProof, SignedBundleTransaction } from '@aztec-labs/ethereum/private-bundles';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { assertOuterGasLimit } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';

import type { AccountClaims } from './account-claims.js';
import type { AllowedApps } from './allowed-apps.js';
import type { BaseFeeHistory } from './base-fee-history.js';
import type { AssembledRelayCall, RelayCall } from './call-assembler.js';
import {
  type RelayPayment,
  type RelayPrice,
  computeMaxBaseFee,
  computeProfit,
  estimateRelayPrice,
} from './call-price.js';
import type { CanonicalL1State, L1Fees } from './l1-state.js';
import type { RelaySenderMetrics } from './metrics.js';
import type { PendingRequests } from './pending-requests.js';
import type { PreparedBundledCall, PreparedRelayCall } from './prepared-call.js';
import type { RelayPublisherLease } from './publisher-lease.js';
import type { L1FeeMarket, RelayPublisherPool } from './publisher-pool.js';
import { RelayRejectedError, type RelayResult, toRelayResult, unwrapRelayResult } from './rejection.js';
import { computeFeesAfterProof, computeRelayFees, getReplaceableAttempts } from './relay-fees.js';
import type { RelaySendResult, RelaySendSlot, RelaySender } from './relay-sender.js';
import type { RelayTransport } from './relay-transport.js';
import type { RelayRequestStore } from './request-store.js';
import type { RelayRequestInclusion } from './request.js';
import { TransactionDispatcher } from './transaction-dispatcher.js';
import { type SettlementCost, estimateSettlementCost } from './vault-costs.js';
import { getExecutionWorkKey } from './work-keys.js';

/** Time to simulate a call once it has an account, before the account goes back to the others. */
const LEASE_EXPIRY_MS = 60_000;

/** What an execution can spend. */
export type RiskedTransaction = {
  sender: EthAddress;
  nonce: number;
  /** The most that it can cost, in wei. */
  maxSpend: bigint;
};

/** Limits what the relayer can have committed to executions at once, on top of the profit that each one needs. */
export interface RelaySpendLimit {
  /**
   * Finds out what is committed as of the L1 block of a state, or a later one. Has to be called before the other methods.
   * @throws RelayRejectedError if it is not known yet.
   */
  refresh(state: Pick<CanonicalL1State, 'block'>): Promise<void>;

  /** Returns whether an execution fits now, to choose its account. */
  hasRoomFor(call: RelayCall, tx: RiskedTransaction): boolean;

  /**
   * Checks whether an execution fits now, before it is simulated. Reserves nothing.
   * @throws RelayRejectedError if it does not.
   */
  check(call: RelayCall, tx: RiskedTransaction): void;

  /**
   * Reserves the cost of an execution, which is signed right after this resolves. By then the reservation is on disk.
   * @throws RelayRejectedError if it does not fit, or if what is committed is not known yet.
   */
  reserve(call: RelayCall, tx: RiskedTransaction): Promise<void>;
}

/** An L1 account that is reserved to sign one call for a bundle. Free again when this is disposed, if it was not used. */
export interface RelayBundleSlot extends Disposable {
  readonly account: EthAddress;
  /** What the transaction has to pay per gas. The call is simulated with these fees. */
  readonly fees: L1Fees;

  /** @throws RelayRejectedError if a simulated call is not worth it at the highest price that it can have to pay. */
  assertWorthIt(price: RelayPrice): void;

  /**
   * Signs a call and records it in the journal, without sending it. The store retains the request by then.
   * @param signal - Aborted when nobody wants the transaction any more.
   */
  sign(call: PreparedBundledCall, signal: AbortSignal): Promise<RelayResult<SignedBundleTransaction>>;
}

/** What an execution costs in the next L1 block, and what its settlement will cost later. */
type ExecutionCosts = { fees: L1Fees; settlement: SettlementCost };

export type L1RelaySenderDeps = {
  pool: Pick<RelayPublisherPool, 'attempts' | 'getFreeAccounts' | 'getFeeMarket' | 'tryAcquireLease'>;
  /** What the settlement needs the accounts for, which goes before new executions. */
  claims: AccountClaims;
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'get'> };
  /** The apps whose requests the relayer executes. Nothing is signed for others, whoever asks. */
  allowedApps: AllowedApps;
  transport: RelayTransport;
  /** Least that an execution has to earn after its cost and that of its settlement, in wei. */
  minProfitWei: bigint;
  /** Most that the relayer pays per gas to settle, in wei. */
  maxSettlementGasPrice: bigint;
  /** Says which base fee the settlement will wait for. */
  baseFees: Pick<BaseFeeHistory, 'peekLowBaseFee'>;
  /** Records what each execution can cost, whether or not the operator limits it. */
  spendLimit: RelaySpendLimit;
  /** Checks the transactions that are still in the mempool of L2. Their requests are not executed without this. */
  pending?: Pick<PendingRequests, 'confirm'>;
  /** The L2 chain of the node, if requests can only be executed while their blocks are in checkpoints on L1. */
  checkpoints?: Pick<L2BlockSource, 'getL2Tips' | 'getBlockData'>;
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

  private readonly dispatcher: TransactionDispatcher;

  constructor(private readonly deps: L1RelaySenderDeps) {
    this.dispatcher = new TransactionDispatcher(deps.transport, deps.log, deps.signTimeoutMs);
  }

  public getFreeAccounts(): EthAddress[] {
    return this.deps.pool.getFreeAccounts();
  }

  public canUseAnyAccount(): boolean {
    const free = this.getFreeAccounts();
    return free.some(account => this.deps.claims.canExecuteWith(account, free));
  }

  public checkPayment(payment: RelayPayment, account?: EthAddress): Promise<RelayResult<void>> {
    return toRelayResult(async () => {
      const { fees, settlement } = await this.getCosts(payment.state, account);
      this.assertCanEarnEnough(payment, fees, settlement);
    });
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

  /**
   * Reserves an account for a call that goes in a bundle right after a proof. Rejects calls that are not worth a
   * simulation, and returns `busy` if no account can sign it now. Never throws.
   * @param account - The only account to use, because an earlier transaction for the same request can still be mined.
   */
  public async tryReserveForBundle(
    call: RelayCall,
    proof: PlannedProof,
    bundle: PlannedBundle,
    account?: EthAddress,
  ): Promise<RelayResult<RelayBundleSlot> | { status: 'busy' }> {
    const result = await toRelayResult(() => this.reserveForBundle(call, proof, bundle, account));
    if (result.status === 'rejected') {
      return result;
    }
    return result.value ? { status: 'ok', value: result.value } : { status: 'busy' };
  }

  private async reserveForBundle(
    call: RelayCall,
    proof: PlannedProof,
    bundle: PlannedBundle,
    account?: EthAddress,
  ): Promise<RelayBundleSlot | undefined> {
    if (this.isSigning(call.request.id)) {
      return undefined;
    }
    const { block, nextBlock } = call.state;
    const blocksAhead = Number(nextBlock.number - block.number) - 1;
    const market = await this.getMarket(block.hash);
    const getFees = (sender: EthAddress) =>
      computeFeesAfterProof(market, nextBlock.baseFee, blocksAhead, proof, this.getReplaced(sender, block.number));
    const lease = await this.tryLease(call, getFees, account);
    if (!lease) {
      return undefined;
    }
    try {
      const fees = getFees(lease.address);
      // The last base fee that the transaction can pay, which leaves the least of what the request pays.
      const lastBaseFee = fees.maxFeePerGas - fees.maxPriorityFeePerGas;
      const atLastBaseFee = {
        block,
        nextBlock: { ...nextBlock, baseFee: lastBaseFee },
        ethPerFeeAsset: call.state.ethPerFeeAsset,
      };
      const settlement = this.estimateSettlement(market, nextBlock.baseFee);
      this.assertCanEarnEnough({ ...call, state: atLastBaseFee }, fees, settlement);
      this.checkSpend(call, lease.address, fees);
      const assertWorthIt = (price: RelayPrice) =>
        this.assertProfit({ ...price, gasPrice: fees.maxFeePerGas }, call.state, settlement);
      return {
        account: lease.address,
        fees,
        assertWorthIt,
        sign: (prepared, signal) =>
          toRelayResult(async () => {
            assertWorthIt(prepared.price);
            this.assertCanEarnEnough({ ...prepared.projected.call, state: atLastBaseFee }, fees, settlement);
            return await this.signForBundle(lease, prepared, bundle, signal);
          }),
        [Symbol.dispose]: () => lease[Symbol.dispose](),
      };
    } catch (err) {
      lease[Symbol.dispose]();
      throw err;
    }
  }

  private async signForBundle(
    lease: RelayPublisherLease,
    prepared: PreparedBundledCall,
    { id: bundleId, endpointIds }: PlannedBundle,
    signal: AbortSignal,
  ): Promise<SignedBundleTransaction> {
    const { tracker, pool, claims } = this.deps;
    const { call } = prepared.projected;
    await this.confirmRequest(call);
    this.checkBeforeSigning(call);
    const tx = unwrapRelayResult(await prepared.getTransactionToSign(lease.address, tracker.requests));
    const nonce = await this.reserveSpend(call, lease.address, prepared.maxSpend);
    const work = [{ key: getExecutionWorkKey(call.request.id) }];
    const { serializedTransaction } = await this.dispatcher.signForBundle(
      lease,
      { ...tx, nonce, role: 'execution', work, endpointIds, bundleId },
      signal,
    );
    claims.recordExecution();
    return { serializedTransaction, isRecorded: expected => pool.attempts.hasBundledAttempt(expected) };
  }

  private async reserve(call: AssembledRelayCall, account?: EthAddress): Promise<RelaySendSlot | undefined> {
    if (this.isSigning(call.request.id)) {
      return undefined;
    }
    const { block, nextBlock } = call.state;
    const market = await this.getMarket(block.hash);
    const getFees = (sender: EthAddress) =>
      computeRelayFees(market, nextBlock.baseFee, this.getReplaced(sender, block.number));
    const lease = await this.tryLease(call, getFees, account);
    if (!lease) {
      return undefined;
    }
    try {
      const costs = { fees: getFees(lease.address), settlement: this.estimateSettlement(market, nextBlock.baseFee) };
      const { fees, settlement } = costs;
      this.assertCanEarnEnough(call, fees, settlement);
      this.checkSpend(call, lease.address, fees);
      return {
        account: lease.address,
        fees,
        assertWorthIt: (price, { state }) => this.assertProfit(price, state, settlement),
        send: (prepared, signal) => this.send(lease, prepared, costs, signal),
        [Symbol.dispose]: () => lease[Symbol.dispose](),
      };
    } catch (err) {
      lease[Symbol.dispose]();
      throw err;
    }
  }

  /**
   * Leases an account. If possible, one whose nonce has nothing in the mempool that could be mined instead of the
   * execution. But if only the limit of what is in flight allows it, one that replaces something that already counts.
   * @param getFees - Returns what an account has to pay per gas, or throws if it cannot.
   * @param account - The only one to use, which no other work can take.
   */
  private async tryLease(
    call: RelayCall,
    getFees: (sender: EthAddress) => L1Fees,
    account?: EthAddress,
  ): Promise<RelayPublisherLease | undefined> {
    const { pool, claims, spendLimit } = this.deps;
    await spendLimit.refresh(call.state);
    const tryAcquire = (filter: (address: EthAddress) => boolean) =>
      pool.tryAcquireLease({
        requirement: { gasLimit: call.gasLimit, blobCount: 0 },
        expiresInMs: LEASE_EXPIRY_MS,
        filter,
      });
    if (account) {
      return tryAcquire(address => address.equals(account));
    }
    // The one to lease may not be free any more by the time that this is asked.
    const isUnclaimed = (address: EthAddress) =>
      claims.canExecuteWith(address, [...pool.getFreeAccounts().filter(other => !other.equals(address)), address]);
    const isClean = (address: EthAddress) => this.getReplaced(address, call.state.block.number).length === 0;
    const hasRoom = (address: EthAddress) => {
      try {
        return spendLimit.hasRoomFor(call, this.getRisk(call, address, getFees(address)));
      } catch {
        return false;
      }
    };
    return (
      (await tryAcquire(address => isUnclaimed(address) && isClean(address) && hasRoom(address))) ??
      (await tryAcquire(address => isUnclaimed(address) && hasRoom(address))) ??
      // None of these can execute it. The checks that follow say why.
      (await tryAcquire(isUnclaimed))
    );
  }

  /** Returns the transactions of an account that may still be in the mempool, which the next one has to outbid. */
  private getReplaced(account: EthAddress, blockNumber: bigint) {
    return getReplaceableAttempts(this.deps.pool.attempts.getAttempts(), account, blockNumber);
  }

  /**
   * Returns what an execution in the next L1 block has to pay.
   * @param account - Has to pay more than its transactions that may still be in the mempool, if there is one.
   */
  private async getCosts({ block, nextBlock }: RelayPayment['state'], account?: EthAddress): Promise<ExecutionCosts> {
    const replaced = account ? this.getReplaced(account, block.number) : [];
    const market = await this.getMarket(block.hash);
    return {
      fees: computeRelayFees(market, nextBlock.baseFee, replaced),
      settlement: this.estimateSettlement(market, nextBlock.baseFee),
    };
  }

  private estimateSettlement(market: L1FeeMarket, baseFee: bigint): SettlementCost {
    const { baseFees, maxSettlementGasPrice } = this.deps;
    return estimateSettlementCost(market, { next: baseFee, low: baseFees.peekLowBaseFee() }, maxSettlementGasPrice);
  }

  private async getMarket(blockHash: string): Promise<L1FeeMarket> {
    if (this.market?.blockHash !== blockHash) {
      this.market = { blockHash, value: this.deps.pool.getFeeMarket() };
    }
    const { market } = this;
    try {
      return await market.value;
    } catch (err) {
      if (this.market === market) {
        this.market = undefined;
      }
      throw err;
    }
  }

  /**
   * Rejects a call that does not earn enough if it uses all the gas that its request pays for, whatever its simulation
   * says. Its target decides how much it uses, and can use more in the block than in the simulation. The request never
   * pays more for some gas than what it costs, so with less gas the call earns the same or more.
   */
  private assertCanEarnEnough(payment: RelayPayment, fees: L1Fees, settlement: SettlementCost): void {
    this.assertProfit(estimateRelayPrice(payment, fees), payment.state, settlement);
  }

  private assertProfit(price: RelayPrice, { nextBlock }: RelayPayment['state'], settlement: SettlementCost): void {
    const { minProfitWei } = this.deps;
    const profit = computeProfit(price, settlement);
    if (profit < minProfitWei) {
      const missing = minProfitWei - profit;
      throw new RelayRejectedError(
        'unprofitable',
        'new-state',
        `With ${price.gasUsed} gas it would earn ${profit} wei once it is settled, ${missing} below the minimum`,
        { maxBaseFee: computeMaxBaseFee(nextBlock.baseFee, missing, price.gasUsed, settlement) },
      );
    }
  }

  private async send(
    lease: RelayPublisherLease,
    prepared: PreparedRelayCall,
    costs: ExecutionCosts,
    signal: AbortSignal,
  ): Promise<RelaySendResult> {
    const { metrics, claims } = this.deps;
    const { id } = prepared.call.request;
    const tx = await toRelayResult(() => this.getTransactionToSign(lease, prepared, costs));
    if (tx.status === 'rejected') {
      return tx;
    }

    const work = [{ key: getExecutionWorkKey(id) }];
    const delivery = await this.dispatcher.dispatch(
      lease,
      { ...tx.value, role: 'execution', work },
      prepared.call.state,
      signal,
      () => this.confirmRequest(prepared.call),
    );
    claims.recordExecution();
    if (delivery) {
      metrics.recordSent(delivery.status);
    }
    return { status: 'sent' };
  }

  /** Checks a call for the last time. What it returns has to be signed at once. */
  private async getTransactionToSign(
    lease: RelayPublisherLease,
    prepared: PreparedRelayCall,
    { fees, settlement }: ExecutionCosts,
  ) {
    const { call, price, maxSpend } = prepared;
    // Can take a while, so it goes before the rest.
    await this.confirmRequest(call);
    this.checkBeforeSigning(call);
    this.assertCanEarnEnough(call, fees, settlement);
    this.assertProfit(price, call.state, settlement);
    // Reads L1, so that the prices above are still those of the last block.
    const tx = unwrapRelayResult(await prepared.getTransactionToSign(lease.address, this.deps.tracker.requests));
    return { ...tx, nonce: await this.reserveSpend(call, lease.address, maxSpend) };
  }

  /** Returns whether a signer works on a transaction for a request, even if the relayer gave up on it. */
  public isSigning(id: Fr): boolean {
    return this.dispatcher.isSigning(getExecutionWorkKey(id));
  }

  /**
   * Checks again that the L2 chain has a request where the timing of the operator needs it.
   * @throws RelayRejectedError if it does not any more.
   */
  private async confirmRequest({ request: { id, txHash, inclusion } }: RelayCall): Promise<void> {
    const { pending } = this.deps;
    if (inclusion) {
      return this.confirmCheckpoint(inclusion);
    }
    if (!pending) {
      throw new RelayRejectedError('invalid-request', 'when-proven', `Transaction ${txHash} is not in a block`);
    }
    await pending.confirm(id, txHash);
  }

  /** Checks that the last checkpoints on L1 have the block of a request, unless the operator does not wait for them. */
  private async confirmCheckpoint({
    blockNumber,
    blockHash,
  }: Pick<RelayRequestInclusion, 'blockNumber' | 'blockHash'>): Promise<void> {
    const { checkpoints } = this.deps;
    if (!checkpoints) {
      return;
    }
    // The block goes last, since what replaces a checkpoint that was pruned can have as many blocks but not this one.
    const { checkpointed } = await checkpoints.getL2Tips();
    const block = await checkpoints.getBlockData({ number: blockNumber });
    if (blockNumber > checkpointed.block.number || block?.blockHash.toString() !== blockHash) {
      throw new RelayRejectedError('stale', 'new-state', `No checkpoint on L1 has L2 block ${blockNumber} any more`);
    }
  }

  private checkSpend(call: RelayCall, sender: EthAddress, fees: L1Fees): void {
    this.deps.spendLimit.check(call, this.getRisk(call, sender, fees));
  }

  private getRisk(call: RelayCall, sender: EthAddress, { maxFeePerGas }: L1Fees): RiskedTransaction {
    return { sender, nonce: this.getNonce(sender), maxSpend: call.gasLimit * maxFeePerGas };
  }

  /** @returns The only nonce that the transaction can have. */
  private async reserveSpend(call: RelayCall, sender: EthAddress, maxSpend: bigint): Promise<number> {
    const nonce = this.getNonce(sender);
    await this.deps.spendLimit.reserve(call, { sender, nonce, maxSpend });
    return nonce;
  }

  private getNonce(sender: EthAddress): number {
    const status = this.deps.pool.attempts.getSenderStatus(sender);
    if (status.type !== 'available') {
      throw new RelayRejectedError('stale', 'new-state', `Account ${sender} cannot sign now (${status.reason})`);
    }
    return status.nonce;
  }

  private checkBeforeSigning({ gasLimit, terms, request }: RelayCall): void {
    const { allowedApps, dateProvider } = this.deps;
    if (!allowedApps.has(request)) {
      throw new RelayRejectedError('app-not-allowed', 'never', `The operator does not allow the app ${request.app}`);
    }
    assertOuterGasLimit(gasLimit);
    // The next block can be later than expected, if slots were missed.
    if (terms.deadline < BigInt(Math.floor(dateProvider.now() / 1000))) {
      throw new RelayRejectedError('expired', 'new-state', `The deadline ${terms.deadline} has passed`);
    }
  }
}
