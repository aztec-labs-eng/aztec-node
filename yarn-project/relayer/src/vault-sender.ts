import { type L1Attempt, isIrreversibleAttempt } from '@aztec-labs/ethereum/l1-attempts';
import { maxBigint, minBigint } from '@aztec-labs/foundation/bigint';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { MAX_OUTER_GAS_LIMIT, type RelayDeployment, assertOuterGasLimit } from '@aztec-labs/relay-lib';
import type { Hex, Log } from 'viem';

import { MIN_TRANSACTION_GAS } from './call-price.js';
import type { CanonicalL1State, L1Fees, RelayTransaction } from './l1-state.js';
import type { RelayPublisherPool } from './publisher-pool.js';
import { computeRelayFees, getReplaceableAttempts } from './relay-fees.js';
import type { RelayTransport } from './relay-transport.js';
import { TransactionDispatcher } from './transaction-dispatcher.js';
import { type VaultTask, getVaultAction, getVaultTask, getVaultWorkKey } from './work-keys.js';

/** Longest wait before a transaction that was not mined is replaced, in L1 blocks. */
const MAX_BLOCKS_BETWEEN_TRIES = 16n;
const LEASE_EXPIRY_MS = 60_000;
/**
 * The vault looks for a cheaper way to record a proof only if it has this much gas left, and transactions need more gas
 * than what they are charged for, since the refunds come at the end.
 */
const SPARE_GAS = 350_000n;

/** A transaction from the account of a slot and with its fees, and what it did in a simulation of the next L1 block. */
export type SimulatedVaultCall = { tx: RelayTransaction; /** In wei. */ cost: bigint; logs: Log[] };

/** An account that can send a call to the vault in the next L1 block, and what it pays for it. */
export type VaultSlot = Readonly<{
  task: VaultTask;
  account: EthAddress;
  fees: L1Fees;
  /** What the transaction pays per gas in the next block, in wei. */
  gasPrice: bigint;
  state: CanonicalL1State;
}>;

export type VaultSenderDeps = {
  pool: Pick<RelayPublisherPool, 'attempts' | 'getFreeAccounts' | 'getFeeMarket' | 'tryAcquireLease'>;
  /** All the L1 accounts of the relayer. */
  accounts: EthAddress[];
  /** Has to be the public one, on any network. */
  transport: RelayTransport;
  vault: EthAddress;
  /** Says which accounts the executions need, which come first. Unset if the relayer does not execute requests. */
  executions?: {
    /** Whether one could use any account in the next L1 block. */
    isWaitingForAccount: (state: CanonicalL1State) => boolean;
    /** Accounts that some can only be tried again with. */
    getHeldAccounts: (state: CanonicalL1State) => EthAddress[];
  };
  log: Logger;
  signTimeoutMs?: number;
};

/**
 * Sends the calls to the vault that pay the operator, through the L1 RPC of the node. Everyone can see them, but nobody
 * gains anything by copying them.
 *
 * They only use accounts that no execution needs, and each transaction is only for the next L1 block. If it is not mined
 * there, the account is free again and the caller starts over, with another simulation and higher fees.
 */
export class VaultSender {
  private readonly dispatcher: TransactionDispatcher;
  private deployment: RelayDeployment | undefined;

  constructor(private readonly deps: VaultSenderDeps) {
    this.dispatcher = new TransactionDispatcher(deps.transport, deps.log, deps.signTimeoutMs);
  }

  /** Sets the deployment of the vault. Has to be called before anything else. */
  public start(deployment: RelayDeployment): void {
    this.deployment = deployment;
  }

  /**
   * Finds an account for some work, without reserving it.
   * @param maxGasPrice - Most to pay per gas, in wei, if it is less than what the operator accepts for any transaction.
   * @returns `busy` if the work has to wait for an account or for its last transaction, and `expensive` if it has to wait
   *   for a lower gas price.
   */
  public async openSlot(
    task: VaultTask,
    state: CanonicalL1State,
    maxGasPrice?: bigint,
  ): Promise<VaultSlot | 'busy' | 'expensive'> {
    const { pool } = this.deps;
    if (this.isBusy(task, state)) {
      return 'busy';
    }
    const market = await pool.getFeeMarket();
    const limit = minBigint(market.maxFeePerGas, maxGasPrice ?? market.maxFeePerGas);
    const { baseFee } = state.nextBlock;
    if (baseFee + market.fees.maxPriorityFeePerGas > limit) {
      return 'expensive';
    }
    const getFees = (account: EthAddress) =>
      computeRelayFees({ ...market, maxFeePerGas: limit }, baseFee, this.getReplaced(account, state));
    const account = await this.findAccount(task, state, getFees);
    if (!account) {
      return 'busy';
    }
    const fees = getFees(account);
    const gasPrice = minBigint(baseFee + fees.maxPriorityFeePerGas, fees.maxFeePerGas);
    return { task, account, fees, gasPrice, state };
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

    const gasLimit = minBigint((first.gasUsed * 13n) / 10n + SPARE_GAS, MAX_OUTER_GAS_LIMIT);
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
   * @returns Whether it was signed. It is not if an execution needs the account or L1 has another block.
   */
  public async send(
    slot: VaultSlot,
    { tx }: SimulatedVaultCall,
    signal: AbortSignal,
    canSign: () => boolean = () => true,
  ): Promise<boolean> {
    const { task, account, state } = slot;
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
    if (this.isWaiting(state) || this.isHeld(account, state) || free < this.getMinFreeAccounts() || !canSign()) {
      return false;
    }
    const work = [{ key: getVaultWorkKey(task, account) }];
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

  /** Whether a task has to wait, whatever the account. */
  private isBusy(task: VaultTask, state: CanonicalL1State): boolean {
    const { pool, accounts } = this.deps;
    return (
      this.isWaiting(state) ||
      pool.getFreeAccounts().length < this.getMinFreeAccounts() ||
      accounts.some(account => this.dispatcher.isSigning(getVaultWorkKey(task, account))) ||
      !this.getPending(task).every(({ state }) => state.type === 'missed')
    );
  }

  /**
   * Returns an account that can sign now for a task and that no execution has to use again.
   * @param getFees - Returns what a transaction of an account has to offer.
   */
  private async findAccount(
    task: VaultTask,
    state: CanonicalL1State,
    getFees: (account: EthAddress) => L1Fees,
  ): Promise<EthAddress | undefined> {
    const free = this.deps.pool.getFreeAccounts().filter(account => !this.isHeld(account, state));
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
    const pending = this.getPending(task);
    const missed = (account: EthAddress) => pending.filter(({ sender }) => sender.equals(account));
    const holders = this.getUsableAccounts().filter(account => missed(account).length > 0);
    const holder = holders.find(account => !isTooPoor(account) && !this.isHeld(account, state));
    if (holder) {
      return isFree(holder) && canReplace(missed(holder), state.nextBlock.number) ? holder : undefined;
    }

    const isOtherRecord = ({ work }: L1Attempt) => work.some(({ key }) => getVaultAction(key) === 'record-proof');
    // To record a proof does the same as to record an earlier one, so it should replace that transaction.
    const replacing =
      getVaultAction(task) === 'record-proof'
        ? free.filter(account => !isTooPoor(account) && this.getReplaced(account, state).some(isOtherRecord))
        : [];
    const unused = free.filter(account => this.getReplaced(account, state).length === 0);
    const candidates = (holders.length > 0 ? [free] : [replacing, unused, free]).find(list => list.length > 0) ?? [];
    return candidates.reduce<EthAddress | undefined>(
      (best, account) => (best && getBalance(best) >= getBalance(account) ? best : account),
      undefined,
    );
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

  /** Has to leave an account for the executions, if there is more than one. */
  private getMinFreeAccounts(): number {
    return Math.min(this.getUsableAccounts().length, this.deps.executions ? 2 : 1);
  }

  /** Whether an execution could use any account in the next block. */
  private isWaiting(state: CanonicalL1State): boolean {
    return this.deps.executions?.isWaitingForAccount(state) ?? false;
  }

  /** Whether an execution can only be tried again with an account. */
  private isHeld(account: EthAddress, state: CanonicalL1State): boolean {
    return this.deps.executions?.getHeldAccounts(state).some(held => held.equals(account)) ?? false;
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
