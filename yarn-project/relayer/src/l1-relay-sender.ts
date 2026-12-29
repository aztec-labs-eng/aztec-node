import type { BaseFeeHistory } from '@aztec-labs/ethereum/base-fee-history';
import type { PlannedBundle, PlannedProof, SignedBundleTransaction } from '@aztec-labs/ethereum/private-bundles';
import type { SharedPublisherReads } from '@aztec-labs/ethereum/publisher-manager';
import { maxBigint, minBigint } from '@aztec-labs/foundation/bigint';
import { times } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { assertOuterGasLimit } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';

import type { AccountClaims } from './account-claims.js';
import type { AssembledRelayCall, RelayCall } from './call-assembler.js';
import {
  type RelayPayment,
  type RelayPrice,
  computeMaxBaseFee,
  computeProfit,
  estimateRelayPrice,
  repriceRelayCall,
  withBaseFee,
} from './call-price.js';
import type { ExecutionPolicy } from './execution-policy.js';
import type { CanonicalL1State, L1Fees } from './l1-state.js';
import type { RelaySenderMetrics } from './metrics.js';
import type { PendingRequests } from './pending-requests.js';
import type { PreparedBundledCall, PreparedRelayCall } from './prepared-call.js';
import type { RelayPublisherLease } from './publisher-lease.js';
import type { L1FeeMarket, RelayPublisherPool } from './publisher-pool.js';
import { RelayRejectedError, type RelayResult, toRelayResult, unwrapRelayResult } from './rejection.js';
import {
  computeFeesAfterProof,
  computeHighestBaseFee,
  computeRelayFees,
  getReplaceableAttempts,
} from './relay-fees.js';
import type { RelaySendResult, RelaySendSlot, RelaySender, ReserveOptions, SendOutcome } from './relay-sender.js';
import type { Delivery, RelayTransport } from './relay-transport.js';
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

/** Limits what can be committed to executions and partial proofs at once, on top of the profit that each one needs. */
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
  /** The nonce that the transaction will have. */
  readonly nonce: number;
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

type BundleReserveOptions = { account?: EthAddress; plannedSpend?: bigint; reads?: SharedPublisherReads };

/** What an execution costs in the next L1 block, and what its settlement will cost later. */
type ExecutionCosts = { fees: L1Fees; settlement: SettlementCost };

/** Consecutive L1 blocks that an execution can be in, from the next one on. */
type ExecutionWindow = {
  blocks: number;
  /** Enough for all of them. */
  fees: L1Fees;
  /** The highest base fee that the last one can have. */
  highestBaseFee: bigint;
};

/** What an execution costs in its window, and what its settlement will cost later. */
type WindowCosts = { window: ExecutionWindow; settlement: SettlementCost };

/** How long a private endpoint is asked to try to include an execution. */
export type PrivateWindowConfig = {
  /** Most consecutive L1 blocks. */
  maxBlocks: number;
  /** Least time between two of them, in seconds. */
  slotDurationS: number;
};

export type L1RelaySenderDeps = {
  pool: Pick<RelayPublisherPool, 'attempts' | 'getFreeAccounts' | 'getFeeMarket' | 'tryAcquireLease'>;
  /** What the settlement needs the accounts for, which goes before new executions. */
  claims: AccountClaims;
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'get'> };
  /** Says which requests the relayer executes. Nothing is signed for others, whoever asks. */
  policy: ExecutionPolicy;
  transport: RelayTransport;
  /** Set if the transport is private. If it is public, each transaction is only for the next L1 block. */
  privateWindow?: PrivateWindowConfig;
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
  /** The L2 chain of the node, with the checkpoints that are on L1. */
  checkpoints: Pick<L2BlockSource, 'getL2Tips' | 'getBlockData'>;
  metrics: Pick<RelaySenderMetrics, 'recordSent'>;
  dateProvider: DateProvider;
  log: Logger;
  signTimeoutMs?: number;
};

/**
 * Sends executions from the L1 accounts of the relayer, if they earn enough.
 *
 * Each transaction is offered once and to one place, for the next L1 block, or for a few in a row if that place is
 * private. If it is not mined there, the worker prepares the call again, so nothing is ever signed without a simulation on
 * the last L1 block, and a check of its profit at the highest price that it can pay until its last one. What the endpoint
 * answers only changes when to try again: the journal finds out on L1 what became of the transaction.
 */
export class L1RelaySender implements RelaySender {
  /** Fees of the last L1 block, which all the requests of the block share. */
  private market: { blockHash: string; value: Promise<L1FeeMarket> } | undefined;

  private readonly dispatcher: TransactionDispatcher;

  constructor(private readonly deps: L1RelaySenderDeps) {
    this.dispatcher = new TransactionDispatcher(deps.transport, deps.pool, deps.log, deps.signTimeoutMs);
  }

  public getFreeAccounts(): EthAddress[] {
    return this.deps.pool.getFreeAccounts();
  }

  public canUseAnyAccount(): boolean {
    const free = this.getFreeAccounts();
    return free.some(account => this.deps.claims.canExecuteWith(account, free));
  }

  public canUseAccount(account: EthAddress): boolean {
    // When a lease asks for it, the account may not be free any more.
    const others = this.getFreeAccounts().filter(other => !other.equals(account));
    return this.deps.claims.canExecuteWith(account, [...others, account]);
  }

  public checkPayment(payment: RelayPayment, account?: EthAddress): Promise<RelayResult<void>> {
    return toRelayResult(async () => {
      unwrapRelayResult(await this.estimateProfit(payment, account));
    });
  }

  /**
   * Returns what a request would earn in the next L1 block, in wei, if it used all the gas that it pays for. Rejects it if
   * that is not enough. Never throws.
   */
  public estimateProfit(payment: RelayPayment, account?: EthAddress): Promise<RelayResult<bigint>> {
    return toRelayResult(async () => {
      const { fees, settlement } = await this.getCosts(payment.state, account);
      return this.assertCanEarnEnough(payment, fees, settlement);
    });
  }

  public async tryReserve(
    call: AssembledRelayCall,
    opts: ReserveOptions = {},
  ): Promise<RelayResult<RelaySendSlot> | { status: 'busy' }> {
    const result = await toRelayResult(() => this.reserve(call, opts));
    if (result.status === 'rejected') {
      return result;
    }
    return result.value ? { status: 'ok', value: result.value } : { status: 'busy' };
  }

  /**
   * Reserves an account for a call that goes in a bundle after a proof. Rejects calls that are not worth a simulation, and
   * returns `busy` if no account can sign it now. Never throws.
   * @param opts.account - The only account to use, because an earlier transaction for the same request can still be mined.
   * @param opts.plannedSpend - The most that the calls before it in the bundle can cost, in wei.
   * @param opts.reads - The balances and fees that the calls before it in the bundle read, to use them for this one too.
   */
  public async tryReserveForBundle(
    call: RelayCall,
    proof: PlannedProof,
    bundle: PlannedBundle,
    opts: BundleReserveOptions = {},
  ): Promise<RelayResult<RelayBundleSlot> | { status: 'busy' }> {
    const result = await toRelayResult(() => this.reserveForBundle(call, proof, bundle, opts));
    if (result.status === 'rejected') {
      return result;
    }
    return result.value ? { status: 'ok', value: result.value } : { status: 'busy' };
  }

  private async reserveForBundle(
    call: RelayCall,
    proof: PlannedProof,
    bundle: PlannedBundle,
    { account, plannedSpend = 0n, reads }: BundleReserveOptions,
  ): Promise<RelayBundleSlot | undefined> {
    if (this.isSigning(call.request.id)) {
      return undefined;
    }
    const { block, nextBlock } = call.state;
    const market = await this.getMarket(block.hash);
    const getFees = (sender: EthAddress) =>
      computeFeesAfterProof(market, nextBlock.baseFee, proof, this.getReplaced(sender, block.number));
    const lease = await this.tryLease(call, [getFees], { account, reads });
    if (!lease) {
      return undefined;
    }
    try {
      const fees = getFees(lease.address);
      const settlement = this.estimateSettlement(market, nextBlock.baseFee);
      this.assertCanEarnEnough(call, fees, settlement);
      this.checkSpend(call, lease.address, fees, plannedSpend);
      const assertWorthIt = (price: RelayPrice) => {
        this.assertProfit(price, call.state, settlement);
      };
      return {
        account: lease.address,
        nonce: this.getNonce(lease.address),
        fees,
        assertWorthIt,
        sign: (prepared, signal) =>
          toRelayResult(async () => {
            assertWorthIt(prepared.price);
            this.assertCanEarnEnough(prepared.projected.call, fees, settlement);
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
    { id: bundleId, endpointIds, proposal }: PlannedBundle,
    signal: AbortSignal,
  ): Promise<SignedBundleTransaction> {
    const { tracker, pool, claims, dateProvider } = this.deps;
    const { call, provesRequest, argsEndAtMs = Infinity } = prepared.projected;
    await this.confirmRequest(call, proposal !== undefined && provesRequest);
    this.checkBeforeSigning(call);
    const tx = unwrapRelayResult(await prepared.getTransactionToSign(lease.address, tracker.requests));
    // All the exits of a bundle wait until the last one is screened, and what the others need can get old meanwhile.
    const validUntilMs = Math.min(argsEndAtMs, prepared.screenedUntilMs ?? Infinity);
    if (validUntilMs <= dateProvider.now()) {
      const old = validUntilMs === argsEndAtMs ? 'Its arguments' : 'The answers that cleared its addresses';
      throw new RelayRejectedError('stale', 'new-state', `${old} are too old`);
    }
    const nonce = await this.reserveSpend(call, lease.address, prepared.maxSpend);
    signal.throwIfAborted();
    const work = [{ key: getExecutionWorkKey(call.request.id) }];
    const { serializedTransaction } = await this.dispatcher.signForBundle(lease, {
      ...tx,
      nonce,
      role: 'execution',
      work,
      endpointIds,
      bundleId,
    });
    claims.recordExecution();
    return {
      serializedTransaction,
      isRecorded: expected => pool.attempts.hasBundledAttempt(expected),
      validUntilMs: validUntilMs === Infinity ? undefined : validUntilMs,
    };
  }

  private async reserve(
    call: AssembledRelayCall,
    { account, endsAt, givesWay }: ReserveOptions,
  ): Promise<RelaySendSlot | undefined> {
    if (this.isSigning(call.request.id)) {
      return undefined;
    }
    const market = await this.getMarket(call.state.block.hash);
    const maxBlocks = this.countBlocksUntil(endsAt, call, this.deps.privateWindow?.maxBlocks ?? 1);
    const getWindow = (sender: EthAddress, blocks: number) => this.getWindow(market, call.state, sender, blocks);
    // From the longest window to the next block alone.
    const options = times(maxBlocks, i => (sender: EthAddress) => getWindow(sender, maxBlocks - i).fees);
    const lease = await this.tryLease(call, options, { account, givesWay });
    if (!lease) {
      return undefined;
    }
    try {
      const settlement = this.estimateSettlement(market, call.state.nextBlock.baseFee);
      let window = await this.findWindow(call, lease.address, maxBlocks, settlement, blocks =>
        getWindow(lease.address, blocks),
      );
      let shorter: ExecutionWindow | undefined;
      return {
        account: lease.address,
        get fees() {
          return window.fees;
        },
        assertWorthIt: (price, call) => {
          shorter = undefined;
          this.assertProfit(price, call.state, settlement);
          try {
            this.assertWorthItUntilTheEnd(price, call, { window, settlement });
          } catch (err) {
            // The next block alone is always worth it here, as the first check says.
            shorter = times(window.blocks - 1, i => getWindow(lease.address, window.blocks - 1 - i)).find(window =>
              this.isWorthItUntilTheEnd(price, call, { window, settlement }),
            );
            throw err;
          }
        },
        tryShorten: () => {
          if (!shorter) {
            return false;
          }
          window = shorter;
          shorter = undefined;
          return true;
        },
        send: (prepared, signal) => this.send(lease, prepared, { window, settlement }, endsAt, signal),
        [Symbol.dispose]: () => lease[Symbol.dispose](),
      };
    } catch (err) {
      lease[Symbol.dispose]();
      throw err;
    }
  }

  /**
   * Returns what an execution has to pay to be in any of some consecutive L1 blocks.
   * @throws RelayRejectedError if the operator does not accept it. For more than one block, also if it would have to give up
   *   priority in the last one.
   */
  private getWindow(
    market: L1FeeMarket,
    { block, nextBlock }: RelayPayment['state'],
    sender: EthAddress,
    blocks: number,
  ): ExecutionWindow {
    const highestBaseFee = computeHighestBaseFee(nextBlock.baseFee, blocks - 1);
    const fees = computeRelayFees(market, highestBaseFee, this.getReplaced(sender, block.number));
    if (blocks > 1 && fees.maxFeePerGas < highestBaseFee + fees.maxPriorityFeePerGas) {
      throw new RelayRejectedError(
        'fee-cap-too-low',
        'new-state',
        `In ${blocks} blocks the base fee can be ${highestBaseFee} wei, which leaves no room for the priority fee`,
      );
    }
    return { blocks, fees, highestBaseFee };
  }

  /**
   * Finds the longest window in which an account can execute a call, as far as it is known without a simulation.
   * @throws RelayRejectedError if it cannot even be in the next block.
   */
  private async findWindow(
    call: AssembledRelayCall,
    sender: EthAddress,
    maxBlocks: number,
    settlement: SettlementCost,
    getWindow: (blocks: number) => ExecutionWindow,
  ): Promise<ExecutionWindow> {
    // The balance for the next block alone is checked later, once it is known that the call works.
    const balance = maxBlocks > 1 ? await call.state.getBalance(sender.toString()) : 0n;
    for (let blocks = maxBlocks; blocks > 1; blocks--) {
      const window = await toRelayResult(() => {
        const window = getWindow(blocks);
        this.assertCanEarnEnoughUntilTheEnd(call, { window, settlement });
        this.checkSpend(call, sender, window.fees);
        return Promise.resolve(window);
      });
      if (window.status === 'ok' && call.gasLimit * window.value.fees.maxFeePerGas <= balance) {
        return window.value;
      }
    }
    const window = getWindow(1);
    this.assertCanEarnEnough(call, window.fees, settlement);
    this.checkSpend(call, sender, window.fees);
    return window;
  }

  /**
   * Returns how many of some consecutive L1 blocks, from the next one on, are expected before some time and before the
   * deadline of the request. At least one, since the next block has its own checks. The blocks can be later if slots are
   * missed, but not earlier.
   */
  private countBlocksUntil(endsAt: bigint | undefined, { terms, state }: RelayCall, maxBlocks: number): number {
    const { privateWindow, dateProvider } = this.deps;
    if (!privateWindow || maxBlocks === 1) {
      return 1;
    }
    const lastTime = endsAt === undefined ? terms.deadline : minBigint(endsAt, terms.deadline);
    // After a missed slot, the next block is later than what the last one says.
    const nextTime = maxBigint(state.nextBlock.timestamp, BigInt(Math.floor(dateProvider.now() / 1000)));
    const later = (lastTime - nextTime) / BigInt(privateWindow.slotDurationS);
    return Number(maxBigint(1n, minBigint(BigInt(maxBlocks), lastTime < nextTime ? 1n : later + 1n)));
  }

  /**
   * Leases an account. If possible, one whose nonce has nothing in the mempool that could be mined instead of the
   * execution. But if only the limit of what is in flight allows it, one that replaces something that already counts.
   * @param options - Each returns what an account has to pay per gas, or throws if it cannot. The first ones are better.
   * @param opts.account - The only one to use, which no other work can take unless the call gives way.
   * @param opts.reads - The balances and fees that other calls right before this one read, to use them here too.
   */
  private async tryLease(
    call: RelayCall,
    options: ((sender: EthAddress) => L1Fees)[],
    {
      account,
      givesWay = false,
      reads,
    }: { account?: EthAddress; givesWay?: boolean; reads?: SharedPublisherReads } = {},
  ): Promise<RelayPublisherLease | undefined> {
    const { pool, spendLimit } = this.deps;
    await spendLimit.refresh(call.state);
    const tryAcquire = (filter: (address: EthAddress) => boolean) =>
      pool.tryAcquireLease({
        requirement: { gasLimit: call.gasLimit, blobCount: 0 },
        expiresInMs: LEASE_EXPIRY_MS,
        filter,
        reads,
      });
    if (account) {
      return tryAcquire(address => address.equals(account) && (!givesWay || this.canUseAccount(address)));
    }
    const isUnclaimed = (address: EthAddress) => this.canUseAccount(address);
    const isClean = (address: EthAddress) => this.getReplaced(address, call.state.block.number).length === 0;
    const hasRoom = (address: EthAddress, getFees: (sender: EthAddress) => L1Fees) => {
      try {
        return spendLimit.hasRoomFor(call, this.getRisk(call, address, getFees(address)));
      } catch {
        return false;
      }
    };
    for (const isPreferred of [isClean, () => true]) {
      for (const getFees of options) {
        const lease = await tryAcquire(
          address => isUnclaimed(address) && isPreferred(address) && hasRoom(address, getFees),
        );
        if (lease) {
          return lease;
        }
      }
    }
    // None of these can execute it. The checks that follow say why.
    return tryAcquire(isUnclaimed);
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
  private assertCanEarnEnough(payment: RelayPayment, fees: L1Fees, settlement: SettlementCost): bigint {
    return this.assertProfit(estimateRelayPrice(payment, fees), payment.state, settlement);
  }

  /** Checks the same in the last block of a window too, where the base fee can be higher than in the next one. */
  private assertCanEarnEnoughUntilTheEnd(payment: RelayPayment, { window, settlement }: WindowCosts): void {
    const { fees, highestBaseFee } = window;
    this.assertCanEarnEnough(payment, fees, settlement);
    this.assertCanEarnEnough(withBaseFee(payment, highestBaseFee), fees, settlement);
  }

  /** Rejects a simulated call that does not earn enough at the highest base fee that the last block of a window can have. */
  private assertWorthItUntilTheEnd(price: RelayPrice, call: RelayPayment, { window, settlement }: WindowCosts): void {
    const { fees, highestBaseFee } = window;
    const last = withBaseFee(call, highestBaseFee);
    this.assertProfit(repriceRelayCall(price, call, fees, highestBaseFee), last.state, settlement);
  }

  private isWorthItUntilTheEnd(...params: Parameters<L1RelaySender['assertWorthItUntilTheEnd']>): boolean {
    try {
      this.assertWorthItUntilTheEnd(...params);
      return true;
    } catch {
      return false;
    }
  }

  /** Returns the profit of a call, in wei. */
  private assertProfit(price: RelayPrice, { nextBlock }: RelayPayment['state'], settlement: SettlementCost): bigint {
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
    return profit;
  }

  private async send(
    lease: RelayPublisherLease,
    prepared: PreparedRelayCall,
    costs: WindowCosts,
    endsAt: bigint | undefined,
    signal: AbortSignal,
  ): Promise<RelaySendResult> {
    const { metrics, claims } = this.deps;
    const { id } = prepared.call.request;
    const tx = await toRelayResult(() => this.getTransactionToSign(lease, prepared, costs, endsAt));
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
    if (!delivery || delivery.status === 'not-sent') {
      return { status: 'sent', outcome: 'not-sent', lastBlock: prepared.call.state.nextBlock.number };
    }
    metrics.recordSent(delivery.status);
    return { status: 'sent', outcome: this.toOutcome(delivery.status), lastBlock: tx.value.target.blockNumber };
  }

  private toOutcome(status: Exclude<Delivery['status'], 'not-sent'>): SendOutcome {
    if (!this.deps.privateWindow) {
      return 'public';
    }
    return status === 'accepted' ? 'accepted-privately' : 'uncertain';
  }

  /** Checks a call for the last time. What it returns has to be signed at once. */
  private async getTransactionToSign(
    lease: RelayPublisherLease,
    prepared: PreparedRelayCall,
    costs: WindowCosts,
    endsAt: bigint | undefined,
  ) {
    const { call, price, maxSpend, screenedUntilMs } = prepared;
    // Can take a while, so it goes before the rest.
    await this.confirmRequest(call);
    this.checkBeforeSigning(call);
    this.assertCanEarnEnoughUntilTheEnd(call, costs);
    this.assertProfit(price, call.state, costs.settlement);
    this.assertWorthItUntilTheEnd(price, call, costs);
    // The answers of the screener can be old, and time has passed since the window was chosen.
    const screenedUntil = screenedUntilMs === undefined ? undefined : BigInt(Math.floor(screenedUntilMs / 1000));
    const blocks = [endsAt, screenedUntil].reduce(
      (blocks, time) => this.countBlocksUntil(time, call, blocks),
      costs.window.blocks,
    );
    // Reads L1, so that the prices above are still those of the last block.
    const { requests } = this.deps.tracker;
    const tx = unwrapRelayResult(await prepared.getTransactionToSign(lease.address, requests, blocks));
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
  private async confirmRequest(
    { request: { id, app, txHash, inclusion } }: RelayCall,
    canBeInProposal = false,
  ): Promise<void> {
    const { pending, policy } = this.deps;
    const timing = policy.getTiming(app);
    if (inclusion) {
      return timing === 'l1-checkpoint' ? this.confirmCheckpoint(inclusion, canBeInProposal) : undefined;
    }
    if (!pending || timing !== 'mempool') {
      throw new RelayRejectedError('invalid-request', 'when-proven', `Transaction ${txHash} is not in a block`);
    }
    await pending.confirm(id, txHash);
  }

  /**
   * Checks that the last checkpoints on L1 have the block of a request.
   * @param canBeInProposal - Whether the proposal of its checkpoint can go first in the same bundle, so that it is enough
   *   if the node has the block. Only for calls where the executor checks that the block is proven. A builder can include
   *   one of those without the proposal, and then it reverts. Any other could work, and nobody would pay for it if L1
   *   never gets the checkpoint.
   */
  private async confirmCheckpoint(
    { blockNumber, blockHash }: Pick<RelayRequestInclusion, 'blockNumber' | 'blockHash'>,
    canBeInProposal: boolean,
  ): Promise<void> {
    const { checkpoints } = this.deps;
    // The block goes last, since what replaces a checkpoint that was pruned can have as many blocks but not this one.
    const { checkpointed } = await checkpoints.getL2Tips();
    const block = await checkpoints.getBlockData({ number: blockNumber });
    const isOnL1 = canBeInProposal || blockNumber <= checkpointed.block.number;
    if (!isOnL1 || block?.blockHash.toString() !== blockHash) {
      throw new RelayRejectedError('stale', 'new-state', `No checkpoint on L1 has L2 block ${blockNumber} any more`);
    }
  }

  /** @param plannedSpend - What has to fit besides the call, in wei. */
  private checkSpend(call: RelayCall, sender: EthAddress, fees: L1Fees, plannedSpend = 0n): void {
    const risk = this.getRisk(call, sender, fees);
    this.deps.spendLimit.check(call, { ...risk, maxSpend: risk.maxSpend + plannedSpend });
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

  private checkBeforeSigning({ gasLimit, terms, request, payload }: RelayCall): void {
    const { policy, dateProvider } = this.deps;
    policy.assertAllows({ app: request.app, payload });
    assertOuterGasLimit(gasLimit);
    // The next block can be later than expected, if slots were missed.
    if (terms.deadline < BigInt(Math.floor(dateProvider.now() / 1000))) {
      throw new RelayRejectedError('expired', 'new-state', `The deadline ${terms.deadline} has passed`);
    }
  }
}
