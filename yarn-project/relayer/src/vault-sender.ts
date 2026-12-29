import { type L1Attempt, isIrreversibleAttempt } from '@aztec-labs/ethereum/l1-attempts';
import { maxBigint, minBigint } from '@aztec-labs/foundation/bigint';
import { maxBy, partition } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { MAX_OUTER_GAS_LIMIT, type RelayDeployment, assertOuterGasLimit } from '@aztec-labs/relay-lib';
import type { Hex, Log } from 'viem';

import type { AccountClaims } from './account-claims.js';
import { MIN_TRANSACTION_GAS } from './call-price.js';
import type { CanonicalL1State, L1Fees, RelayTransaction } from './l1-state.js';
import type { RelayPublisherPool } from './publisher-pool.js';
import { computeRelayFees, getReplaceableAttempts } from './relay-fees.js';
import type { RelayTransport } from './relay-transport.js';
import { TransactionDispatcher } from './transaction-dispatcher.js';
import { VAULT_GAS, computeVaultGasLimit } from './vault-costs.js';
import { type VaultTask, getVaultTask, getVaultWorkKey } from './work-keys.js';

/** Longest wait before a transaction that was not mined is replaced, in L1 blocks. */
const MAX_BLOCKS_BETWEEN_TRIES = 16n;
const LEASE_EXPIRY_MS = 60_000;
/** Executions that can go before a task that is overdue, once it has to wait for them. */
const MAX_EXECUTIONS_BEFORE_OVERDUE = 10;
/** L1 blocks that it waits at most, since executions that wait for an account may never be sent. */
const MAX_BLOCKS_BEFORE_OVERDUE = 25n;

/**
 * When a task gets an account:
 * - `normal`: when no execution can use it.
 * - `overdue`: the same, but not after more than some executions in a row.
 */
export type VaultPriority = 'normal' | 'overdue';

/** A transaction from the account of a slot and with its fees, and what it did in a simulation of the next L1 block. */
export type SimulatedVaultCall = { tx: RelayTransaction; /** In wei. */ cost: bigint; logs: Log[] };

/**
 * An account that can send a call to the vault in the next L1 block, and what it pays for it. Has to be disposed, since if
 * the task goes before new executions, they leave the account alone until then.
 */
export type VaultSlot = Readonly<{
  task: VaultTask;
  /** Records the transaction in the journal of L1 attempts. */
  workKey: string;
  /** Whether the task goes before new executions. */
  isFirst: boolean;
  account: EthAddress;
  fees: L1Fees;
  /** What the transaction pays per gas in the next block, in wei. */
  gasPrice: bigint;
  state: CanonicalL1State;
}> &
  Disposable;

/** An account for a task, or what it claims if it has to wait for one. */
type FoundAccount = { account?: EthAddress; claimed?: { account?: EthAddress } };

type WaitingTask = {
  /** How many executions there were before it had to wait. */
  readonly executionsBefore: number;
  /** The L1 block in which it started to wait. */
  readonly startBlock: bigint;
  /** Whether it asked for an account since the last pass. */
  isAsking: boolean;
  /** Whether it got one but could not sign. */
  hasToRetry: boolean;
};

export type VaultSenderDeps = {
  pool: Pick<RelayPublisherPool, 'attempts' | 'getFreeAccounts' | 'getFeeMarket' | 'tryAcquireLease'>;
  /** All the L1 accounts of the relayer. */
  accounts: EthAddress[];
  /** Has to be the public one, on any network. */
  transport: RelayTransport;
  vault: EthAddress;
  /** Shared with the sender of the executions. */
  claims: AccountClaims;
  /** Says which accounts the executions need. Unset if the relayer does not execute requests. */
  executions?: {
    /** Whether one could use any account in the next L1 block. */
    isWaitingForAccount: (state: CanonicalL1State) => boolean;
    /** Accounts that some can only be tried again with. If asked, only those that may be in the next L1 block. */
    getHeldAccounts: (state: CanonicalL1State, options: { onlyForNextBlock: boolean }) => EthAddress[];
  };
  log: Logger;
  signTimeoutMs?: number;
};

/**
 * Sends the calls to the vault that pay the operator, through the L1 RPC of the node. Everyone can see them, but nobody
 * gains anything by copying them.
 *
 * Their priority says if they wait for the executions. They leave alone an account that an execution has to use again,
 * unless they go before new executions and that one cannot be in the next L1 block, or is one that gives way too. Each
 * transaction is only for the next L1 block. If it is not mined there, the account is free again and the caller starts
 * over, with another simulation and higher fees.
 */
export class VaultSender {
  private readonly dispatcher: TransactionDispatcher;
  private deployment: RelayDeployment | undefined;
  /** The tasks that go before executions, now or after some more of them, and still need an account. */
  private readonly waiting = new Map<VaultTask, WaitingTask>();

  constructor(private readonly deps: VaultSenderDeps) {
    this.dispatcher = new TransactionDispatcher(deps.transport, deps.pool, deps.log, deps.signTimeoutMs);
  }

  /** Sets the deployment of the vault. Has to be called before anything else. */
  public start(deployment: RelayDeployment): void {
    this.deployment = deployment;
  }

  /** Gives all the accounts back to the executions. */
  public stop(): void {
    [...this.waiting.keys()].forEach(task => this.forget(task));
  }

  /**
   * Gives the accounts back to the executions, except to the tasks that asked for one since the last call and still need
   * it. Has to be called after each try of all the work.
   */
  public endPass(): void {
    for (const [task, waiting] of this.waiting) {
      if (!waiting.isAsking) {
        this.forget(task);
      }
      waiting.isAsking = false;
    }
  }

  /**
   * Finds an account for some work, without reserving it. If the work goes before new executions, they leave an account
   * for it from then on, also if none is free yet.
   * @param opts.maxGasPrice - Most to pay per gas with the priority fee, in wei. Also limits a replacement.
   * @param opts.maxBaseFee - Highest base fee of the next L1 block with which to send it, in wei.
   * @param opts.canFollowMined - Whether to go on after a transaction for the same work that the state already has, although
   *   an L1 reorg can still undo it. By default, the work waits until it is final.
   * @returns `busy` if the work has to wait for an account or for its last transaction, `not-low` if it has to wait for a
   *   base fee of at most `maxBaseFee`, and `expensive` if the base fee is that low, but the gas price is above the limit.
   */
  public async openSlot(
    task: VaultTask,
    state: CanonicalL1State,
    {
      maxGasPrice,
      maxBaseFee,
      priority,
      canFollowMined = false,
    }: { maxGasPrice: bigint; maxBaseFee: bigint; priority: VaultPriority; canFollowMined?: boolean },
  ): Promise<VaultSlot | 'busy' | 'expensive' | 'not-low'> {
    const { pool, claims } = this.deps;
    const isMined = ({ state: outcome }: L1Attempt) =>
      outcome.type === 'mined' && outcome.blockNumber <= state.block.number;
    const mined = new Set(
      pool.attempts
        .getAttempts()
        .filter(isMined)
        .map(({ hash }) => hash),
    );
    const isDone = (attempt: L1Attempt) =>
      canFollowMined && (isMined(attempt) || (attempt.state.type === 'displaced' && mined.has(attempt.state.winner)));
    const [done, pending] = partition(this.getPending(task), isDone);
    if (this.isInFlight(task, pending)) {
      this.forget(task);
      return 'busy';
    }
    const isFirst = this.isFirst(task, priority, state.block.number);
    if (!isFirst && this.hasToGiveWay(state, pool.getFreeAccounts().length)) {
      return 'busy';
    }
    const market = await pool.getFeeMarket();
    const limit = minBigint(market.maxFeePerGas, maxGasPrice);
    const { baseFee } = state.nextBlock;
    const isLow = baseFee <= maxBaseFee;
    if (!isLow || baseFee + market.fees.maxPriorityFeePerGas > limit) {
      claims.delete(task);
      return isLow ? 'expensive' : 'not-low';
    }
    const getFees = (account: EthAddress) =>
      computeRelayFees({ ...market, maxFeePerGas: limit }, baseFee, this.getReplaced(account, state));
    const { account, claimed } = await this.findAccount(pending, state, isFirst, getFees);
    if (isFirst && (account || claimed)) {
      claims.set(task, {
        account: account ?? claimed?.account,
        isHeld: address => this.isHeld(address, state, isFirst),
      });
    } else {
      claims.delete(task);
    }
    if (!account) {
      return 'busy';
    }
    const fees = getFees(account);
    const gasPrice = minBigint(baseFee + fees.maxPriorityFeePerGas, fees.maxFeePerGas);
    const last = maxBy(
      done.filter(({ sender }) => sender.equals(account)),
      ({ nonce }) => nonce,
    );
    const workKey = getVaultWorkKey(task, account, last?.hash);
    return { task, workKey, isFirst, account, fees, gasPrice, state, [Symbol.dispose]: () => this.close(task) };
  }

  /**
   * Runs a call as the transaction of a slot, and again with its final gas limit. The result is what the transaction to
   * sign does. Returns undefined if the vault reverts.
   * @throws If the account does not have enough ETH for the call.
   */
  public async simulate(
    { state, account, fees, gasPrice }: VaultSlot,
    data: Hex,
  ): Promise<SimulatedVaultCall | undefined> {
    const balance = await state.getBalance(account.toString());
    const affordable = minBigint(balance / maxBigint(fees.maxFeePerGas, 1n), MAX_OUTER_GAS_LIMIT);
    const cannotPay = () => new Error(`Account ${account} does not have enough ETH for a call to the vault`);
    if (affordable < MIN_TRANSACTION_GAS) {
      throw cannotPay();
    }
    const first = await state.simulate(this.toTransaction(account, fees, data, affordable));
    if (first.status === 'failure') {
      // A call that runs out of gas takes almost all of it.
      if (affordable < MAX_OUTER_GAS_LIMIT && first.gasUsed * 10n >= affordable * 9n) {
        throw cannotPay();
      }
      return undefined;
    }

    const gasLimit = computeVaultGasLimit(first.gasUsed);
    assertOuterGasLimit(gasLimit);
    if (gasLimit > affordable) {
      throw cannotPay();
    }
    const tx = this.toTransaction(account, fees, data, gasLimit);
    const { status, gasUsed, logs } = await state.simulate(tx);
    return status === 'success' ? { tx, cost: gasUsed * gasPrice, logs } : undefined;
  }

  /**
   * Signs and sends the transaction of a simulation for the slot.
   * @param canSign - Asked right before it is signed.
   * @returns Whether it was signed. It is not if an execution needs the account or L1 has another block. Then the task
   *   keeps its place before the executions.
   */
  public async send(
    slot: VaultSlot,
    { tx }: SimulatedVaultCall,
    signal: AbortSignal,
    canSign: () => boolean = () => true,
  ): Promise<boolean> {
    const isSigned = await this.trySend(slot, tx, signal, canSign);
    const waiting = this.waiting.get(slot.task);
    if (waiting) {
      waiting.hasToRetry = !isSigned;
    }
    return isSigned;
  }

  /** Whether the last transaction for a task was sent for a block that is not known yet. */
  public isAwaitingBlock(task: VaultTask): boolean {
    return this.isSigning(task) || this.getPending(task).some(({ state }) => state.type === 'live');
  }

  /** Returns why no transaction to the vault can be sent now, whatever it does, or undefined if one can. */
  public async getObstacle(state: CanonicalL1State): Promise<'gas-price-limit' | 'no-funds' | undefined> {
    const { fees, maxFeePerGas } = await this.deps.pool.getFeeMarket();
    const gasPrice = state.nextBlock.baseFee + fees.maxPriorityFeePerGas;
    if (gasPrice > maxFeePerGas) {
      return 'gas-price-limit';
    }
    const balances = await Promise.all(this.getUsableAccounts().map(account => state.getBalance(account.toString())));
    const least = computeVaultGasLimit(VAULT_GAS.collect.least) * gasPrice;
    return balances.some(balance => balance >= least) ? undefined : 'no-funds';
  }

  private async trySend(
    { task, workKey, account, state, isFirst }: VaultSlot,
    tx: RelayTransaction,
    signal: AbortSignal,
    canSign: () => boolean,
  ): Promise<boolean> {
    const { pool, log } = this.deps;
    const { sender: _, ...unsigned } = tx;
    const { gasLimit, maxFeePerGas, maxPriorityFeePerGas } = unsigned;
    using lease = await pool.tryAcquireLease({
      requirement: { gasLimit, blobCount: 0 },
      expiresInMs: LEASE_EXPIRY_MS,
      filter: address => address.equals(account),
    });
    // Checked with the lease, since an execution may have started to wait during the simulation.
    if (!lease || !(await state.isLatest()) || signal.aborted) {
      return false;
    }
    // The leased one is not free any more.
    const free = pool.getFreeAccounts().length + 1;
    if ((!isFirst && this.hasToGiveWay(state, free)) || this.isHeld(account, state, isFirst) || !canSign()) {
      return false;
    }
    const work = [{ key: workKey }];
    const target = { blockNumber: state.nextBlock.number, parentHash: state.block.hash };
    await this.dispatcher.dispatch(lease, { ...unsigned, target, role: 'vault', work }, state, signal);
    log.info(`Signed an L1 transaction for the vault from ${account}`, {
      task,
      account,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas,
    });
    return true;
  }

  /** Whether a task goes before new executions. If it does not yet, starts to count how long it waits for them. */
  private isFirst(task: VaultTask, priority: VaultPriority, blockNumber: bigint): boolean {
    if (priority === 'normal') {
      this.forget(task);
      return false;
    }
    const { executionCount } = this.deps.claims;
    const waiting = this.waiting.get(task) ?? {
      executionsBefore: executionCount,
      startBlock: blockNumber,
      isAsking: true,
      hasToRetry: false,
    };
    waiting.isAsking = true;
    this.waiting.set(task, waiting);
    return (
      executionCount - waiting.executionsBefore >= MAX_EXECUTIONS_BEFORE_OVERDUE ||
      blockNumber - waiting.startBlock >= MAX_BLOCKS_BEFORE_OVERDUE
    );
  }

  /** Ends the turn of a task, unless it could not send what it wanted to. */
  private close(task: VaultTask): void {
    const waiting = this.waiting.get(task);
    if (waiting?.hasToRetry) {
      waiting.hasToRetry = false;
    } else {
      this.forget(task);
    }
  }

  private forget(task: VaultTask): void {
    this.waiting.delete(task);
    this.deps.claims.delete(task);
  }

  /** Whether a task that does not go before the executions has to wait for them, whatever the account. */
  private hasToGiveWay(state: CanonicalL1State, freeAccounts: number): boolean {
    // Leaves an account for the executions, if there is more than one.
    const minFreeAccounts = Math.min(this.getUsableAccounts().length, this.deps.executions ? 2 : 1);
    return freeAccounts < minFreeAccounts || (this.deps.executions?.isWaitingForAccount(state) ?? false);
  }

  /** Whether the last transaction for a task, out of the ones that count, may still be mined in its block. */
  private isInFlight(task: VaultTask, pending: L1Attempt[]): boolean {
    return this.isSigning(task) || !pending.every(({ state }) => state.type === 'missed');
  }

  private isSigning(task: VaultTask): boolean {
    return this.dispatcher.isSigningAny(key => getVaultTask(key) === task);
  }

  /**
   * Finds an account that can sign now for a task. If there is none, says if it is because the task has to wait for one to
   * be free, and for which one if it cannot be any.
   * @param pending - The transactions for the task whose outcome can still change.
   * @param isFirst - Whether the task can also use an account that an execution has to use again, but not in the next L1
   *   block. It only does if there is no other.
   * @param getFees - Returns what a transaction of an account has to offer.
   */
  private async findAccount(
    pending: L1Attempt[],
    state: CanonicalL1State,
    isFirst: boolean,
    getFees: (account: EthAddress) => L1Fees,
  ): Promise<FoundAccount> {
    const found = await this.findAccountExcept(account => this.isHeld(account, state, false), pending, state, getFees);
    return found.account || !isFirst
      ? found
      : this.findAccountExcept(account => this.isHeld(account, state, true), pending, state, getFees);
  }

  private async findAccountExcept(
    isHeld: (account: EthAddress) => boolean,
    pending: L1Attempt[],
    state: CanonicalL1State,
    getFees: (account: EthAddress) => L1Fees,
  ): Promise<FoundAccount> {
    const free = this.deps.pool.getFreeAccounts().filter(account => !isHeld(account));
    const balances = new Map(
      await Promise.all(free.map(async a => [a.toString(), await state.getBalance(a.toString())] as const)),
    );
    const getBalance = (account: EthAddress) => balances.get(account.toString()) ?? 0n;
    const isFree = (account: EthAddress) => balances.has(account.toString());
    /** Whether an account may not have enough ETH for the task, and another has more. */
    const isTooPoor = (account: EthAddress) =>
      isFree(account) &&
      getBalance(account) < MAX_OUTER_GAS_LIMIT * getFees(account).maxFeePerGas &&
      free.some(other => getBalance(other) > getBalance(account));

    // The same account goes on with the task, unless it cannot any more.
    const missed = (account: EthAddress) => pending.filter(({ sender }) => sender.equals(account));
    const holders = this.getUsableAccounts().filter(account => missed(account).length > 0);
    const holder = holders.find(account => !isTooPoor(account) && !isHeld(account));
    if (holder) {
      if (!canReplace(missed(holder), state.nextBlock.number)) {
        return {};
      }
      return isFree(holder) ? { account: holder } : { claimed: { account: holder } };
    }

    // Switching senders lets settlement or collection proceed while the original transaction can still land.
    // The vault pays each claim once, but we accept that both transactions can cost gas.
    const unused = free.filter(account => this.getReplaced(account, state).length === 0);
    const candidates = (holders.length > 0 ? [free] : [unused, free]).find(list => list.length > 0) ?? [];
    const account = candidates.reduce<EthAddress | undefined>(
      (best, account) => (best && getBalance(best) >= getBalance(account) ? best : account),
      undefined,
    );
    return account ? { account } : { claimed: {} };
  }

  /** Returns the transactions that the next one of an account has to replace in the mempool. */
  private getReplaced(account: EthAddress, { block }: CanonicalL1State): L1Attempt[] {
    return getReplaceableAttempts(this.deps.pool.attempts.getAttempts(), account, block.number);
  }

  /**
   * Returns the transactions for a task whose outcome can still change, from any account. Leaves out those whose nonce was
   * used by a transaction that the journal does not know, since it may never find out more. If it was one of them after
   * all, the simulation of the next one shows that the task is done.
   */
  private getPending(task: VaultTask): L1Attempt[] {
    const { deployment } = this;
    const { attempts } = this.deps.pool;
    if (!deployment) {
      throw new Error('The sender of calls to the vault was not started');
    }
    return attempts
      .getAttempts()
      .filter(
        attempt =>
          attempt.deployment.vault.equals(deployment.vault) &&
          attempt.deployment.rollupVersion === deployment.rollupVersion &&
          attempt.work.some(({ key }) => getVaultTask(key) === task) &&
          !isIrreversibleAttempt(attempt) &&
          !this.hasUnknownWinner(attempt.sender),
      );
  }

  /** Returns the accounts of the relayer, except those that nobody can use any more. */
  private getUsableAccounts(): EthAddress[] {
    return this.deps.accounts.filter(account => !this.hasUnknownWinner(account));
  }

  private hasUnknownWinner(account: EthAddress): boolean {
    const status = this.deps.pool.attempts.getSenderStatus(account);
    return status.type === 'fenced' && status.reason === 'unknown-winner';
  }

  /**
   * Whether an execution that can only be tried again with an account goes before a task.
   * @param isFirst - Whether the task goes before new executions, and so also before those that cannot go now.
   */
  private isHeld(account: EthAddress, state: CanonicalL1State, isFirst: boolean): boolean {
    const held = this.deps.executions?.getHeldAccounts(state, { onlyForNextBlock: isFirst }) ?? [];
    return held.some(other => other.equals(account));
  }

  private toTransaction(account: EthAddress, fees: L1Fees, data: Hex, gasLimit: bigint): RelayTransaction {
    return { sender: account.toString(), to: this.deps.vault.toString(), data, gasLimit, ...fees };
  }
}

/**
 * Whether the transactions of some work can be replaced in a block. Waits longer after each one, since the last can still
 * be mined, and each replacement pays more.
 */
function canReplace(attempts: L1Attempt[], nextBlock: bigint): boolean {
  if (!attempts.every(({ state }) => state.type === 'missed')) {
    return false;
  }
  const lastTarget = maxBigint(...attempts.map(({ target }) => target.blockNumber));
  const blocks = 2n ** BigInt(Math.min(attempts.length - 1, 10));
  return nextBlock >= lastTarget + minBigint(blocks, MAX_BLOCKS_BETWEEN_TRIES);
}
