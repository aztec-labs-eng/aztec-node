import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';

import type { BlobKzgInstance } from '@aztec-labs/blob-lib/types';
import { maxBigint } from '@aztec-labs/foundation/bigint';
import { compactArray, merge, pick } from '@aztec-labs/foundation/collection';
import { InterruptError, TimeoutError } from '@aztec-labs/foundation/error';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { Semaphore } from '@aztec-labs/foundation/queue';
import { NoRetryError, makeBackoff, retry, retryUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { getErrorCause } from '@aztec-labs/foundation/types';
import pickBy from 'lodash.pickby';
import {
  type Abi,
  type BlockOverrides,
  type Hex,
  InsufficientFundsError,
  type PrepareTransactionRequestRequest,
  type StateOverride,
  type TransactionReceipt,
  type TransactionSerializable,
  formatGwei,
} from 'viem';

import { computeSignedTransactionHash, serializeSignedTransaction } from '../blob_tx.js';
import { UnansweredL1SendError, isAlreadyKnownTxError, isUnansweredL1SendError, mayHaveReachedL1 } from '../client.js';
import type { ViemClient } from '../types.js';
import { formatViemError, redactFromError } from '../utils.js';
import { type L1TxUtilsConfig, l1TxUtilsConfigMappings } from './config.js';
import { INSUFFICIENT_FUNDS_BACKOFF_MS, MAX_L1_TX_LIMIT } from './constants.js';
import type { IL1TxGuard, IL1TxMetrics, IL1TxObserver, IL1TxStore, L1Broadcast, L1TxChannel } from './interfaces.js';
import { type L1SimulationResult, ReadOnlyL1TxUtils, isInsufficientFundsRpcError } from './readonly_l1_tx_utils.js';
import { Delayer, createDelayer, wrapClientWithDelayer } from './tx_delayer.js';
import {
  DisplacedTransactionError,
  DroppedTransactionError,
  type FeesPerGas,
  type L1BlobInputs,
  type L1PrivateTransaction,
  L1ReplacementFeeCapError,
  type L1TxConfig,
  L1TxNotApprovedError,
  type L1TxRequest,
  type L1TxSpendingControl,
  type L1TxState,
  L1TxTimeoutError,
  type SendAndMonitorOpts,
  type SigningCallback,
  TerminalTxUtilsState,
  TxUtilsState,
  UnknownMinedTxError,
} from './types.js';
import { summarizeTransactionReceipt } from './utils.js';

const MAX_L1_TX_STATES = 32;

/** Delays in seconds before each retry of a raw tx send that failed without a definitive answer from the L1 node. */
const SEND_RETRY_BACKOFF_S = [0.15, 0.3, 0.6];

// Backoff (in seconds) for retrying the read-only RPC calls that prepare a tx cancellation. A
// cancellation is fired in the background after a tx times out and is important (it frees the stuck
// nonce), so a transient RPC failure while reading the pending nonce or gas price must not abandon it.
const CANCELLATION_PREP_RETRY_BACKOFF_S = [1, 2, 4, 8];

/**
 * Fee settings for a cancellation and its speed-ups. A cancellation must replace the stuck tx to free its nonce for
 * every later tx from the sender, so it ignores the configured fee ceilings: it is a 21k-gas transfer (with one empty
 * blob for a blob tx) and costs far less than the tx it replaces would if it landed.
 */
const CANCELLATION_FEE_OVERRIDES = { maxGwei: 0, maxBlobGwei: 0, skipTipSanityCapOnSpeedUps: false } as const;

export class L1TxUtils extends ReadOnlyL1TxUtils {
  protected txs: L1TxState[] = [];
  /** Last nonce successfully sent to the chain. Used as a lower bound when a fallback RPC node returns a stale count. */
  private lastSentNonce: number | undefined;
  /** Mutex to prevent concurrent sendTransaction calls from racing on the same nonce. */
  private readonly sendMutex = new Semaphore(1);
  /** Held while something takes the nonce of the private transaction, so that whatever comes next goes after it. */
  private readonly replacementMutex = new Semaphore(1);
  /** Tx delayer for testing. Only set when enableDelayer config is true. */
  public delayer?: Delayer;
  /** KZG instance for blob operations. */
  protected kzg?: BlobKzgInstance;
  /**
   * Sender balance and time when a send was last rejected for insufficient funds. Cleared once the balance rises above
   * the recorded one or the backoff expires.
   */
  private insufficientFunds: { balance: bigint; atMs: number } | undefined;
  private privateTransaction: L1PrivateTransaction | undefined;
  /** In-memory spending-control attempt ID of the most recently dispatched attempt for each monitored tx state. */
  private readonly spendingAttemptIds = new WeakMap<L1TxState, string>();

  constructor(
    public override client: ViemClient,
    public address: EthAddress,
    protected signer: SigningCallback,
    logger: Logger = createLogger('ethereum:publisher'),
    dateProvider: DateProvider = new DateProvider(),
    config?: Partial<L1TxUtilsConfig>,
    debugMaxGasLimit: boolean = false,
    protected store?: IL1TxStore,
    protected metrics?: IL1TxMetrics,
    kzg?: BlobKzgInstance,
    delayer?: Delayer,
    /** Owner of the nonces of the account. Without one, this instance chooses them. */
    private readonly guard?: IL1TxGuard,
    private readonly observer?: IL1TxObserver,
  ) {
    super(client, logger, dateProvider, config, debugMaxGasLimit);
    this.kzg = kzg;

    // Set up delayer: use provided one or create new
    if (config?.enableDelayer && config?.ethereumSlotDuration) {
      this.delayer =
        delayer ?? this.createDelayer({ ethereumSlotDuration: config.ethereumSlotDuration }, logger.getBindings());
      this.client = wrapClientWithDelayer(this.client, this.delayer);
      if (config.txDelayerMaxInclusionTimeIntoSlot !== undefined) {
        this.delayer.setMaxInclusionTimeIntoSlot(config.txDelayerMaxInclusionTimeIntoSlot);
      }
    } else if (delayer) {
      // Delayer provided but enableDelayer not set — just store it without wrapping
      logger.warn('Delayer provided but enableDelayer config is not set; delayer will not be used');
      this.delayer = delayer;
    }
  }

  public get state() {
    return this.txs.at(-1)?.status ?? TxUtilsState.IDLE;
  }

  public get lastMinedAtBlockNumber() {
    const minedBlockNumbers = compactArray(this.txs.map(tx => tx.receipt?.blockNumber));
    return minedBlockNumbers.length === 0 ? undefined : maxBigint(...minedBlockNumbers);
  }

  protected async updateState(l1TxState: L1TxState, newState: TxUtilsState.MINED, l1Timestamp: number): Promise<void>;
  protected async updateState(l1TxState: L1TxState, newState: TxUtilsState, l1Timestamp?: undefined): Promise<void>;
  protected async updateState(l1TxState: L1TxState, newState: TxUtilsState, l1Timestamp?: number) {
    const oldState = l1TxState.status;
    l1TxState.status = newState;
    const sender = this.getSenderAddress().toString();
    this.logger.debug(
      `Tx state changed from ${TxUtilsState[oldState]} to ${TxUtilsState[newState]} for nonce ${l1TxState.nonce} account ${sender}`,
    );

    // Record metrics
    if (newState === TxUtilsState.MINED && l1Timestamp !== undefined) {
      this.metrics?.recordMinedTx(l1TxState, new Date(l1Timestamp));
    } else if (newState === TxUtilsState.NOT_MINED) {
      this.metrics?.recordDroppedTx(l1TxState);
      // The tx was dropped: the chain nonce reverted to l1TxState.nonce, so our lower bound is
      // no longer valid. Clear it so the next send fetches the real nonce from the chain.
      if (this.lastSentNonce === l1TxState.nonce) {
        this.lastSentNonce = undefined;
      }
    }

    // Update state in the store
    await this.store
      ?.saveState(sender, l1TxState)
      .catch(err => this.logger.error('Failed to persist L1 tx state', err));
  }

  /** Whether a transaction is still being monitored, and may be replaced. */
  public get isMonitoring(): boolean {
    return this.txs.some(tx => !TerminalTxUtilsState.includes(tx.status));
  }

  /** Returns whether the last transaction can still be mined, even if it timed out, as far as the L1 node knows. */
  public async canLastTransactionBeMined(): Promise<boolean> {
    if (this.isMonitoring) {
      return true;
    }
    const last = this.txs.at(-1);
    if (last?.status !== TxUtilsState.NOT_MINED) {
      return false;
    }
    const address = this.getSenderAddress().toString();
    const [mined, pending] = await Promise.all([
      this.client.getTransactionCount({ address, blockTag: 'latest' }),
      this.client.getTransactionCount({ address, blockTag: 'pending' }),
    ]);
    return mined <= last.nonce && pending > last.nonce;
  }

  /**
   * Makes the account idle again after its last transaction timed out. Only for the owner of its nonces, once it knows
   * that the nonce of that transaction was used or can be used by another.
   */
  public async settleTimedOutTransaction(): Promise<void> {
    const last = this.txs.at(-1);
    if (last?.status === TxUtilsState.NOT_MINED) {
      await this.updateState(last, TxUtilsState.IDLE);
    }
  }

  public updateConfig(newConfig: Partial<L1TxUtilsConfig>) {
    this.config = merge(this.config, newConfig);
    this.logger.info(
      'Updated L1TxUtils config',
      pickBy(newConfig, (_, key) => key in l1TxUtilsConfigMappings),
    );
  }

  /**
   * Clears the cached `lastSentNonce` so the next `sendTransaction` call fetches the real
   * nonce from the chain. Call this after an L1 reorg to prevent stale nonce references.
   */
  public resetNonce(): void {
    this.lastSentNonce = undefined;
  }

  /**
   * Sets the transaction that someone may still mine although this account did not send it. While its nonce is free, the
   * next transaction takes that nonce, with fees that replace it, so that only one of the two can be mined. It does not
   * survive a restart, so its owner has to set it again before anything is sent.
   */
  public setPrivateTransaction(transaction: L1PrivateTransaction | undefined): void {
    this.privateTransaction = transaction;
  }

  /** Returns the transaction that the next one would replace, if any. */
  public getPrivateTransaction(): L1PrivateTransaction | undefined {
    return this.privateTransaction;
  }

  /** Returns the fees that a new transaction without blobs starts with, which replace the private one if there is one. */
  public async getInitialFeesPerGas(): Promise<FeesPerGas> {
    const replaced = await this.findPrivateTransactionToReplace(this.getSenderAddress().toString());
    return await this.getInitialFees({}, false, replaced);
  }

  /** Returns the next nonce if nothing that this account sent is on its way, or undefined if something is. */
  public async getIdleNonce(): Promise<number | undefined> {
    const address = this.getSenderAddress().toString();
    const [mined, pending] = await Promise.all([
      this.client.getTransactionCount({ address, blockTag: 'latest' }),
      this.client.getTransactionCount({ address, blockTag: 'pending' }),
    ]);
    const isLastUnused = this.lastSentNonce !== undefined && this.lastSentNonce >= mined;
    return mined === pending && !this.isMonitoring && !isLastUnused ? mined : undefined;
  }

  /** Returns the highest nonce of the transactions that this account sent, as far as it remembers, or undefined. */
  public getHighestSentNonce(): number | undefined {
    return this.txs.length > 0 ? Math.max(...this.txs.map(({ nonce }) => nonce)) : undefined;
  }

  public getSenderAddress() {
    return this.address;
  }

  public getSenderBalance(): Promise<bigint> {
    return this.client.getBalance({
      address: this.getSenderAddress().toString(),
    });
  }

  /** Returns the sender balance recorded when a send was last rejected for insufficient funds, if any. */
  public getInsufficientFundsAtBalance(): bigint | undefined {
    return this.insufficientFunds?.balance;
  }

  /**
   * Returns whether this sender should be skipped because a previous send was rejected for insufficient funds and its
   * balance has not increased since. Clears the mark once the given current balance is above the recorded one, or once
   * INSUFFICIENT_FUNDS_BACKOFF_MS have elapsed since the rejection: a rejection can come from a send whose gas limit was
   * far above what later sends need, so a balance that did not move is not proof the publisher cannot afford them.
   */
  public isBackedOffForInsufficientFunds(currentBalance: bigint): boolean {
    if (this.insufficientFunds === undefined) {
      return false;
    }
    if (this.hasActiveInsufficientFundsBackoff(currentBalance)) {
      return true;
    }
    const { balance } = this.insufficientFunds;
    this.logger.info(`Clearing insufficient funds backoff for publisher`, {
      account: this.getSenderAddress().toString(),
      balance: currentBalance,
      insufficientFundsAtBalance: balance,
      reason: currentBalance > balance ? 'balance-increased' : 'expired',
    });
    this.insufficientFunds = undefined;
    return false;
  }

  /**
   * Same check as {@link isBackedOffForInsufficientFunds}, but without clearing a lifted backoff or logging, so it can be
   * used for reporting without affecting publisher selection.
   */
  public hasActiveInsufficientFundsBackoff(currentBalance: bigint): boolean {
    if (this.insufficientFunds === undefined) {
      return false;
    }
    const { balance, atMs } = this.insufficientFunds;
    return currentBalance <= balance && this.dateProvider.now() - atMs < INSUFFICIENT_FUNDS_BACKOFF_MS;
  }

  /**
   * Rehydrates transaction states from the store and resumes monitoring for pending transactions.
   * This should be called on startup to restore state and resume monitoring of any in-flight transactions.
   */
  public async loadStateAndResumeMonitoring(): Promise<void> {
    if (!this.store) {
      return;
    }

    const account = this.getSenderAddress().toString();
    const loadedStates = await this.store.loadStates(account);

    if (loadedStates.length === 0) {
      this.logger.debug(`No states to rehydrate for account ${account}`);
      return;
    }

    // Clean up excess states if we have more than MAX_L1_TX_STATES
    if (loadedStates.length > MAX_L1_TX_STATES) {
      this.logger.warn(
        `Found ${loadedStates.length} tx states for account ${account}, pruning to most recent ${MAX_L1_TX_STATES}`,
      );

      // Keep only the most recent MAX_L1_TX_STATES
      const statesToKeep = loadedStates.slice(-MAX_L1_TX_STATES);
      const statesToDelete = loadedStates.slice(0, -MAX_L1_TX_STATES);

      // Batch delete old states in a transaction for efficiency
      const idsToDelete = statesToDelete.map(s => s.id);
      await this.store.deleteState(account, ...idsToDelete);

      this.txs = statesToKeep;
      this.logger.info(
        `Cleaned up ${statesToDelete.length} old tx states, kept ${statesToKeep.length} for account ${account}`,
      );
    } else {
      // Convert loaded states (which have id) to the txs format
      this.txs = loadedStates;
      this.logger.info(`Rehydrated ${loadedStates.length} tx states for account ${account}`);
    }

    // Find all pending states and resume monitoring
    const pendingStates = this.txs.filter(state => !TerminalTxUtilsState.includes(state.status));
    if (pendingStates.length === 0) {
      return;
    }

    this.logger.info(`Resuming monitoring for ${pendingStates.length} pending transactions for account ${account}`, {
      txs: pendingStates.map(s => ({ id: s.id, nonce: s.nonce, status: TxUtilsState[s.status] })),
    });

    for (const state of pendingStates) {
      const spendingControl = state.hasSpendingControl ? this.makeControlAfterRestart(state) : undefined;
      void this.monitorTransaction(state, spendingControl).catch(err => {
        this.logger.error(
          `Error monitoring rehydrated tx with nonce ${state.nonce} for account ${account}`,
          formatViemError(err),
          { nonce: state.nonce, account },
        );
      });
    }
  }

  /** For a transaction whose control was lost in a restart: it is not replaced, and is cancelled if it gets stuck. */
  private makeControlAfterRestart(state: L1TxState): L1TxSpendingControl {
    const { stallTimeMs } = merge(this.config, state.txConfigOverrides);
    const giveUpAt = this.dateProvider.now() + stallTimeMs!;
    return { approve: () => Promise.resolve(false), isAbandoned: () => this.dateProvider.now() >= giveUpAt };
  }

  private async signTransaction(txRequest: TransactionSerializable): Promise<`0x${string}`> {
    const signature = await this.signer(txRequest, this.getSenderAddress());
    return serializeSignedTransaction(txRequest, signature);
  }

  /**
   * Signs a transaction for another channel, without sending, storing or monitoring it, nor reading L1. Whoever gets the
   * result can send it, so do not log it. The observer does not know of it until {@link reportPrivate}.
   */
  public async signWithoutSending(
    request: Pick<L1TxRequest, 'data' | 'value'> & { to: Hex },
    opts: { nonce: number; gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
  ): Promise<{ hash: Hex; serializedTransaction: Hex }> {
    const serializedTransaction = await this.signTransaction({
      type: 'eip1559',
      chainId: this.client.chain.id,
      gas: opts.gasLimit,
      ...pick(request, 'to', 'data', 'value'),
      ...pick(opts, 'nonce', 'maxFeePerGas', 'maxPriorityFeePerGas'),
    });
    return { hash: computeSignedTransactionHash(serializedTransaction), serializedTransaction };
  }

  /**
   * Tells the observer, if any, that a transaction from {@link signWithoutSending} is about to go to private endpoints.
   * Whoever sends it has to call this before, since only then it is known if others go with it. Never throws.
   */
  public reportPrivate(tx: {
    hash: Hex;
    nonce: number;
    channel: Exclude<L1TxChannel, 'public'>;
    /** What it is for. */
    purpose: string;
  }): void {
    this.notifyObserver(tx);
  }

  /** Tells the observer, if any, of a signed transaction that everyone will see. Never throws. */
  private reportPublic(
    serializedTransaction: Hex,
    nonce: number,
    details: { purpose: string | undefined } | { replaces: Hex },
  ): void {
    if (this.observer) {
      const hash = computeSignedTransactionHash(serializedTransaction);
      this.notifyObserver({ hash, nonce, channel: 'public', ...details });
    }
  }

  private notifyObserver(
    tx: { hash: Hex; nonce: number; channel: L1TxChannel } & ({ purpose: string | undefined } | { replaces: Hex }),
  ): void {
    const { hash, nonce } = tx;
    try {
      this.observer?.onSigned({ sender: this.getSenderAddress(), ...tx });
    } catch (err) {
      this.logger.warn(`The observer of L1 transactions failed for ${hash}, sending it anyway`, { hash, nonce, err });
    }
  }

  /** Waits for the owner of the nonces, if any, to accept a signed transaction. Returns the hash if there is one. */
  private async awaitGuard(
    serializedTransaction: Hex,
    { gas, value, maxFeePerGas, maxPriorityFeePerGas }: PrepareTransactionRequestRequest,
    nonce: number,
    details: Pick<L1Broadcast, 'timeoutMs'> &
      ({ kind: 'initial' } | { kind: 'speed-up' | 'cancellation'; replaces: Hex }),
  ): Promise<Hex | undefined> {
    if (!this.guard) {
      return undefined;
    }
    const hash = computeSignedTransactionHash(serializedTransaction);
    await this.guard.beforeBroadcast({
      hash,
      nonce,
      gasLimit: gas!,
      maxFeePerGas: maxFeePerGas!,
      maxPriorityFeePerGas: maxPriorityFeePerGas!,
      value: value ?? 0n,
      ...details,
    });
    return hash;
  }

  /** A replacement has its own reservation. A failed signature or dispatch leaves earlier attempts intact. */
  private async signAndDispatch(
    control: L1TxSpendingControl | undefined,
    { gasLimit, feesPerGas, nonce }: Pick<L1TxState, 'gasLimit' | 'feesPerGas' | 'nonce'>,
    txData: PrepareTransactionRequestRequest,
    gasConfig: Pick<L1TxConfig, 'txTimeoutAt' | 'txTimeoutMs'>,
    sentAt: Date,
    observedAt: Date,
    beforeSend: (signed: Hex, timeoutMs: number | undefined) => Promise<void>,
    followUnansweredSend = false,
  ): Promise<{ hash: Hex; attemptId?: string } | undefined> {
    const attemptId = control && crypto.randomUUID();
    const approve = (phase: 'commit' | 'revalidate') =>
      control &&
      !control.isAbandoned() &&
      control.approve({ gasLimit, feesPerGas }, { phase, attemptId: attemptId!, nonce });
    const isAbandoned = () => this.interrupted || control?.isAbandoned();
    const timeLeft = async () =>
      this.getRemainingTimeMs(gasConfig, sentAt, await this.checkInterruptedOrTimedOut(gasConfig));
    if (control && !(await approve('commit'))) {
      return undefined;
    }
    let mayLand = false;
    try {
      if (isAbandoned()) {
        return undefined;
      }
      if (control?.reserve && !(await control.reserve({ gasLimit, feesPerGas, nonce }))) {
        return undefined;
      }
      if (control && ((await timeLeft()) === 0 || isAbandoned())) {
        return undefined;
      }
      const signed = await this.prepareSignedTransaction(txData);
      if (control && !(await approve('revalidate'))) {
        return undefined;
      }
      const timeoutMs = control ? await timeLeft() : this.getRemainingTimeMs(gasConfig, sentAt, observedAt);
      if (control && (isAbandoned() || timeoutMs === 0)) {
        return undefined;
      }
      await beforeSend(signed, timeoutMs);
      if (control && ((this.guard && (await timeLeft()) === 0) || isAbandoned())) {
        return undefined;
      }
      try {
        const hash = await this.sendSignedTransaction(signed, nonce);
        mayLand = true;
        return { hash, attemptId };
      } catch (err) {
        mayLand = mayHaveReachedL1(err);
        if (!followUnansweredSend || !mayLand) {
          throw err;
        }
        const hash = computeSignedTransactionHash(signed);
        this.logger.warn(`An L1 node did not answer to tx ${hash}, monitoring it since the node can have it`, {
          txHash: hash,
          nonce,
          account: this.getSenderAddress(),
        });
        return { hash, attemptId };
      }
    } finally {
      if (!mayLand && attemptId) {
        control?.onNotSent?.(attemptId);
      }
    }
  }

  protected async prepareSignedTransaction(txData: PrepareTransactionRequestRequest) {
    // Passing the chain id keeps viem from routing a fully specified request through eth_fillTransaction.
    const txRequest = await this.client.prepareTransactionRequest({ chainId: this.client.chain.id, ...txData });
    return await this.signTransaction(txRequest as TransactionSerializable);
  }

  /**
   * Broadcasts a signed tx and returns its hash, computed from the signed tx since a node that already holds the tx
   * answers with an error instead of the hash. That answer counts as a successful send. A node that answers with a hash
   * other than the computed one fails the send.
   */
  private async sendSignedTransaction(serializedTransaction: Hex, nonce: number): Promise<Hex> {
    const txHash = computeSignedTransactionHash(serializedTransaction);
    const account = this.getSenderAddress().toString();
    let rpcHash: Hex;
    try {
      rpcHash = await this.sendRawTransaction(serializedTransaction, txHash);
    } catch (err) {
      if (isAlreadyKnownTxError(err)) {
        this.logger.info(`L1 node already knows tx ${txHash}, treating it as sent`, { txHash, nonce, account });
        return txHash;
      }
      throw err;
    }
    if (rpcHash.toLowerCase() !== txHash.toLowerCase()) {
      throw new Error(`L1 node returned hash ${rpcHash} for tx ${txHash} with nonce ${nonce} from ${account}`);
    }
    return txHash;
  }

  /**
   * Sends a raw tx, and sends it again a few times if a failure leaves no definitive answer from the node, such as a
   * timeout, a rate limit or a null. viem does not retry sends, and sending the same signed tx again is safe: a node that
   * got the first attempt answers "already known". Throws {@link UnansweredL1SendError} if the last attempt was rejected
   * and an earlier one got no answer.
   */
  private async sendRawTransaction(serializedTransaction: Hex, txHash: Hex): Promise<Hex> {
    let wasUnanswered = false;
    try {
      return await retry(
        async () => {
          try {
            return await this.client.sendRawTransaction({ serializedTransaction });
          } catch (err) {
            if (this.guard) {
              redactFromError(err, serializedTransaction);
            }
            if (isUnansweredL1SendError(err)) {
              wasUnanswered = true;
              throw err;
            }
            throw new NoRetryError('L1 tx send failed', { cause: err });
          }
        },
        `Sending L1 tx ${txHash}`,
        makeBackoff(SEND_RETRY_BACKOFF_S),
        this.logger,
        true,
      );
    } catch (err) {
      if (!(err instanceof NoRetryError)) {
        throw err;
      }
      throw wasUnanswered ? new UnansweredL1SendError(err.cause) : err.cause;
    }
  }

  private async checkInterruptedOrTimedOut(gasConfig: Pick<L1TxConfig, 'txTimeoutAt'>): Promise<Date> {
    if (this.interrupted) {
      throw new InterruptError(`Transaction sending is interrupted`);
    }
    const now = new Date(await this.getL1Timestamp());
    if (gasConfig.txTimeoutAt && now > gasConfig.txTimeoutAt) {
      throw new TimeoutError(
        `Transaction timed out before sending (now ${now.toISOString()} > timeoutAt ${gasConfig.txTimeoutAt.toISOString()})`,
      );
    }
    return now;
  }

  /**
   * Sends a transaction with gas estimation and pricing
   * @param request - The transaction request (to, data, value)
   * @param gasConfig - Optional gas configuration
   * @returns The transaction hash and parameters used
   */
  public async sendTransaction(
    request: L1TxRequest,
    gasConfigOverrides?: L1TxConfig,
    blobInputs?: L1BlobInputs,
    stateChange: TxUtilsState = TxUtilsState.SENT,
    opts: Pick<SendAndMonitorOpts, 'spendingControl' | 'followUnansweredSend' | 'purpose' | 'nonce'> = {},
  ): Promise<{ txHash: Hex; state: L1TxState }> {
    if (!this.privateTransaction) {
      return await this.sendNewTransaction(request, gasConfigOverrides, blobInputs, stateChange, opts);
    }
    await this.replacementMutex.acquire();
    try {
      return await this.sendNewTransaction(request, gasConfigOverrides, blobInputs, stateChange, opts);
    } finally {
      this.replacementMutex.release();
    }
  }

  private async sendNewTransaction(
    request: L1TxRequest,
    gasConfigOverrides: L1TxConfig | undefined,
    blobInputs: L1BlobInputs | undefined,
    stateChange: TxUtilsState,
    {
      spendingControl,
      followUnansweredSend,
      purpose,
      nonce: requestedNonce,
    }: Pick<SendAndMonitorOpts, 'spendingControl' | 'followUnansweredSend' | 'purpose' | 'nonce'>,
  ): Promise<{ txHash: Hex; state: L1TxState }> {
    try {
      const gasConfig = merge(this.config, gasConfigOverrides);
      const account = this.getSenderAddress().toString();
      if (this.guard && blobInputs) {
        throw new Error(
          'Accounts whose nonces have another owner cannot send blobs, since it does not track their cost',
        );
      }

      // Fail fast before doing any work (gas estimation, balance check) if we've been interrupted
      // or if the caller's deadline has already passed. The same check is repeated after gas
      // estimation in case it took long enough to push us past the deadline.
      await this.checkInterruptedOrTimedOut(gasConfig);

      let gasLimit: bigint;
      if (this.debugMaxGasLimit) {
        gasLimit = MAX_L1_TX_LIMIT;
      } else if (gasConfig.gasLimit) {
        gasLimit = gasConfig.gasLimit;
      } else {
        gasLimit = await this.estimateGas(account, request, gasConfig);
      }
      this.logger.trace(`Computed gas limit ${gasLimit}`, { gasLimit, ...request });

      const replaced =
        requestedNonce === undefined
          ? await this.findPrivateTransactionToReplace(account)
          : this.findSentTransaction(requestedNonce);
      const feesPerGas = await this.getInitialFees(gasConfig, !!blobInputs, replaced);

      const now = await this.checkInterruptedOrTimedOut(gasConfig);

      let txHash: Hex;
      let nonce: number;
      let baseState: Pick<L1TxState, 'request' | 'gasLimit' | 'blobInputs' | 'feesPerGas' | 'nonce'>;
      let attemptId: string | undefined;

      await this.sendMutex.acquire();
      try {
        nonce = this.guard
          ? this.guard.getNextNonce()
          : (requestedNonce ?? replaced?.nonce ?? (await this.chooseNonce(account)));

        baseState = { request, gasLimit, blobInputs, feesPerGas, nonce };
        const txData = this.makeTxData(baseState, { isCancelTx: false });

        const attempt = await this.signAndDispatch(
          spendingControl,
          baseState,
          txData,
          gasConfig,
          now,
          now,
          async (signed, timeoutMs) => {
            await this.awaitGuard(signed, txData, nonce, { kind: 'initial', timeoutMs });
            this.reportPublic(signed, nonce, { purpose });
          },
          followUnansweredSend,
        );
        if (!attempt) {
          throw new L1TxNotApprovedError(false);
        }
        ({ hash: txHash, attemptId } = attempt);
        this.lastSentNonce = nonce;
      } finally {
        this.sendMutex.release();
      }

      // Create the new state for monitoring
      const l1TxState: L1TxState = {
        ...baseState,
        id: (await this.store?.consumeNextStateId(account)) ?? Math.max(...this.txs.map(tx => tx.id), -1) + 1,
        txHashes: [txHash],
        cancelTxHashes: [],
        status: TxUtilsState.IDLE,
        txConfigOverrides: gasConfigOverrides ?? {},
        sentAtL1Ts: now,
        lastSentAtL1Ts: now,
        feesPerGasHistory: [baseState.feesPerGas],
        ...(spendingControl && { hasSpendingControl: true }),
      };
      if (attemptId) {
        this.spendingAttemptIds.set(l1TxState, attemptId);
      }

      // And persist it
      await this.updateState(l1TxState, stateChange);
      await this.store?.saveBlobs(account, l1TxState.id, blobInputs);
      this.txs.push(l1TxState);

      // Clean up stale states
      if (this.txs.length > MAX_L1_TX_STATES) {
        const removed = this.txs.shift();
        if (removed && this.store) {
          await this.store.deleteState(account, removed.id);
        }
      }

      this.logger.info(`Sent L1 transaction ${txHash}`, {
        to: request.to,
        value: request.value,
        nonce,
        account,
        sentAt: now,
        gasLimit,
        maxFeePerGas: formatGwei(feesPerGas.maxFeePerGas),
        maxPriorityFeePerGas: formatGwei(feesPerGas.maxPriorityFeePerGas),
        ...(feesPerGas.maxFeePerBlobGas && { maxFeePerBlobGas: formatGwei(feesPerGas.maxFeePerBlobGas) }),
        isBlobTx: !!blobInputs,
        txConfig: gasConfigOverrides,
      });

      return { txHash, state: l1TxState };
    } catch (err: any) {
      if (err instanceof L1TxNotApprovedError) {
        throw err;
      }
      if (isInsufficientFundsRpcError(err) || getErrorCause(err, InsufficientFundsError)) {
        await this.recordInsufficientFunds();
      }
      const viemError = formatViemError(err, request.abi);
      this.logger.error(`Failed to send L1 transaction: ${viemError.message}`, viemError, {
        request: pick(request, 'to', 'value'),
      });
      throw viemError;
    }
  }

  private async chooseNonce(account: Hex): Promise<number> {
    const chainNonce = await this.client.getTransactionCount({ address: account, blockTag: 'pending' });
    // If a fallback RPC node returns a stale count (lower than what we last sent), use our
    // local lower bound to avoid sending a duplicate of an already-pending transaction.
    return this.lastSentNonce !== undefined && chainNonce <= this.lastSentNonce ? this.lastSentNonce + 1 : chainNonce;
  }

  /** Returns the private transaction that the next one has to replace, with the highest fees seen for its nonce. */
  private async findPrivateTransactionToReplace(account: Hex): Promise<L1PrivateTransaction | undefined> {
    if (!this.privateTransaction) {
      return undefined;
    }
    const { nonce } = this.privateTransaction;
    const sent = this.txs.filter(tx => tx.nonce === nonce);
    if (sent.some(tx => !TerminalTxUtilsState.includes(tx.status))) {
      // It is being replaced already, so this one goes after.
      return undefined;
    }
    const [mined, pending] = await Promise.all([
      this.client.getTransactionCount({ address: account, blockTag: 'latest' }),
      this.client.getTransactionCount({ address: account, blockTag: 'pending' }),
    ]);
    if (mined > nonce) {
      return undefined;
    }
    // An L1 reorg can take back earlier transactions too, and then nothing is mined until their nonces are used.
    return { nonce: Math.min(nonce, pending), feesPerGas: this.getHighestFees([this.privateTransaction, ...sent]) };
  }

  /** Returns the highest fees of the transactions that this account sent with a nonce, or undefined if it knows none. */
  private findSentTransaction(nonce: number): L1PrivateTransaction | undefined {
    const sent = this.txs.filter(tx => tx.nonce === nonce);
    return sent.length > 0 ? { nonce, feesPerGas: this.getHighestFees(sent) } : undefined;
  }

  private getHighestFees(transactions: { feesPerGas: FeesPerGas }[]): FeesPerGas {
    return {
      maxFeePerGas: maxBigint(...transactions.map(({ feesPerGas }) => feesPerGas.maxFeePerGas)),
      maxPriorityFeePerGas: maxBigint(...transactions.map(({ feesPerGas }) => feesPerGas.maxPriorityFeePerGas)),
    };
  }

  private async getInitialFees(
    gasConfig: L1TxConfig,
    isBlobTx: boolean,
    replaced: L1PrivateTransaction | undefined,
  ): Promise<FeesPerGas> {
    if (replaced) {
      try {
        return await this.getFeesPerGas(gasConfig, isBlobTx, 1, replaced.feesPerGas);
      } catch (err) {
        if (!(err instanceof L1ReplacementFeeCapError)) {
          throw err;
        }
        // Nodes only need higher fees if they have the other transaction, and those never get a private one.
        this.logger.warn(`The fee cap does not allow to replace the transaction with nonce ${replaced.nonce}`, {
          account: this.getSenderAddress(),
          nonce: replaced.nonce,
          minimum: err.minimum,
          limit: err.limit,
        });
      }
    }
    return await this.getFeesPerGas(gasConfig, isBlobTx);
  }

  /** Returns the L1 time in ms until a transaction that is not a cancellation times out, or undefined if it never does. */
  private getRemainingTimeMs(
    { txTimeoutAt, txTimeoutMs }: Pick<L1TxConfig, 'txTimeoutAt' | 'txTimeoutMs'>,
    sentAt: Date,
    now: Date,
  ): number | undefined {
    const deadlines = [txTimeoutAt?.getTime(), txTimeoutMs ? sentAt.getTime() + txTimeoutMs : undefined];
    const deadline = Math.min(...compactArray(deadlines));
    return Number.isFinite(deadline) ? Math.max(deadline - now.getTime(), 0) : undefined;
  }

  /** Records the current sender balance as one that cannot afford a send, so selection skips it for a while. */
  private async recordInsufficientFunds(): Promise<void> {
    try {
      const balance = await this.getSenderBalance();
      this.insufficientFunds = { balance, atMs: this.dateProvider.now() };
      this.logger.warn(`L1 send rejected for insufficient funds, backing off publisher until its balance increases`, {
        account: this.getSenderAddress().toString(),
        balance,
        backoffMs: INSUFFICIENT_FUNDS_BACKOFF_MS,
      });
    } catch (err) {
      this.logger.warn(`Failed to read balance after an insufficient funds rejection`, { err });
    }
  }

  private async tryGetTxReceipt(
    txHashes: Hex[],
    nonce: number,
    isCancelTx: boolean,
  ): Promise<TransactionReceipt | undefined> {
    for (const hash of txHashes) {
      try {
        const receipt = await this.client.getTransactionReceipt({ hash });
        if (receipt) {
          const account = this.getSenderAddress().toString();
          const what = isCancelTx ? 'Cancellation L1 transaction' : 'L1 transaction';
          if (receipt.status === 'reverted') {
            this.logger.warn(`${what} ${hash} with nonce ${nonce} reverted`, {
              eventName: 'l1_transaction_mined',
              receipt: summarizeTransactionReceipt(receipt),
              nonce,
              account,
            });
          } else {
            this.logger.info(`${what} ${hash} with nonce ${nonce} mined`, {
              eventName: 'l1_transaction_mined',
              receipt: summarizeTransactionReceipt(receipt),
              nonce,
              account,
            });
          }
          return receipt;
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'TransactionReceiptNotFoundError') {
          continue;
        } else {
          this.logger.error(`Error getting receipt for tx ${hash}`, err);
          continue;
        }
      }
    }
  }

  /**
   * Returns whether a given tx should be considered as timed out and no longer monitored.
   * Relies on the txTimeout setting for user txs, and on the txCancellationTimeout for cancel txs.
   * @remarks We check against the latestBlockTimestamp as opposed to the current time to avoid a race condition where
   * the tx is mined in a block with the same timestamp as txTimeoutAt, but our execution node has not yet processed it,
   * or the loop here has not yet checked the tx before that timeout.
   */
  private isTxTimedOut(state: L1TxState, l1Timestamp: number) {
    const account = this.getSenderAddress().toString();
    const { nonce } = state;

    const txConfig = merge(this.config, state.txConfigOverrides);
    const { txTimeoutAt, txTimeoutMs, maxSpeedUpAttempts } = txConfig;
    const isCancelTx = state.cancelTxHashes.length > 0;

    this.logger.trace(`Tx timeout check for ${account} with nonce ${nonce}`, {
      nonce,
      account,
      l1Timestamp,
      lastAttemptSent: state.lastSentAtL1Ts.getTime(),
      initialTxTime: state.sentAtL1Ts.getTime(),
      now: this.dateProvider.now(),
      txTimeoutAt,
      txTimeoutMs,
      interrupted: this.interrupted,
    });

    if (this.interrupted) {
      this.logger.warn(`Tx monitoring interrupted during nonce ${nonce} for ${account} check`, { nonce, account });
      return true;
    }

    if (isCancelTx) {
      // Note that we check against the lastSentAt time for cancellations, since we time them out
      // after the last attempt to submit them, not the initial time.
      const attempts = state.cancelTxHashes.length;
      return (
        attempts > maxSpeedUpAttempts &&
        state.lastSentAtL1Ts.getTime() + txConfig.txCancellationFinalTimeoutMs! <= l1Timestamp
      );
    }

    return (
      (txTimeoutAt !== undefined && l1Timestamp >= txTimeoutAt.getTime()) ||
      (txTimeoutMs !== undefined && txTimeoutMs > 0 && l1Timestamp - state.sentAtL1Ts.getTime() >= txTimeoutMs)
    );
  }

  /**
   * Monitors a transaction until completion, handling speed-ups if needed
   */
  protected async monitorTransaction(state: L1TxState, control?: L1TxSpendingControl): Promise<TransactionReceipt> {
    const { nonce, gasLimit, blobInputs, txConfigOverrides: gasConfigOverrides } = state;
    const isCancelTx = state.cancelTxHashes.length > 0;
    const spendingControl = isCancelTx ? undefined : control;
    const gasConfig = {
      ...merge(this.config, gasConfigOverrides),
      ...(isCancelTx && CANCELLATION_FEE_OVERRIDES),
    };
    const { maxSpeedUpAttempts, stallTimeMs } = gasConfig;
    const txHashes = isCancelTx ? state.cancelTxHashes : state.txHashes;
    const isBlobTx = !!blobInputs;
    const account = this.getSenderAddress().toString();

    const initialTxHash = txHashes[0];
    let currentTxHash = txHashes.at(-1)!;
    let l1Timestamp = 0;
    let speedUpBlockedByFeeCap = false;
    /** Whether to cancel the transaction since nothing approves its cost any more. */
    let isGivenUp = false;
    /** Until when the pending transaction is left as it is, after a replacement that was not approved. */
    let keepUntil = 0;
    // Accepted by the guard, if any, but maybe not sent. A send that fails without an answer can still have arrived.
    const guardedHashes: Hex[] = [];

    while (true) {
      try {
        l1Timestamp = await this.getL1Timestamp();
      } catch (err) {
        // A transient RPC failure here must not abort monitoring with a rejection: callers that
        // fire this loop in the background would surface it as an unhandled rejection (e.g. when a
        // test tears down its L1 node while a monitor iteration is in flight). Exit quietly if we
        // are shutting down, otherwise retry on the next interval.
        if (this.interrupted) {
          break;
        }
        this.logger.error(`Error fetching L1 timestamp while monitoring tx ${currentTxHash}`, err, { nonce, account });
        await sleep(gasConfig.checkIntervalMs!);
        continue;
      }

      try {
        const timePassed = l1Timestamp - state.lastSentAtL1Ts.getTime();
        const [currentNonce, pendingNonce] = await Promise.all([
          this.client.getTransactionCount({ address: account, blockTag: 'latest' }),
          this.client.getTransactionCount({ address: account, blockTag: 'pending' }),
        ]);

        // If the current nonce on our account is greater than our transaction's nonce then a tx with the same nonce has been mined.
        if (currentNonce > nonce) {
          // We try getting the receipt twice, since sometimes anvil fails to return it if the tx has just been mined
          const receipt =
            (await this.tryGetTxReceipt(state.cancelTxHashes, nonce, true)) ??
            (await this.tryGetTxReceipt(state.txHashes, nonce, false)) ??
            (await sleep(500)) ??
            (await this.tryGetTxReceipt(state.cancelTxHashes, nonce, true)) ??
            (await this.tryGetTxReceipt(state.txHashes, nonce, false)) ??
            (await this.tryGetTxReceipt(guardedHashes, nonce, isCancelTx));

          if (receipt) {
            state.receipt = receipt;
            await this.updateState(state, TxUtilsState.MINED, l1Timestamp);
            return receipt;
          }

          if (this.guard) {
            if (this.interrupted) {
              break;
            }
            const winner = await this.guard.findWinner(nonce);
            if (winner && [...state.txHashes, ...state.cancelTxHashes, ...guardedHashes].includes(winner)) {
              throw new Error(`Receipt of mined tx ${winner} is not available yet`);
            }
            if (winner) {
              await this.updateState(state, TxUtilsState.MINED, l1Timestamp);
              throw new DisplacedTransactionError(nonce, account, winner);
            }
          }

          // If we get here then we have checked all of our tx versions and not found anything.
          // We should consider the nonce as MINED
          await this.updateState(state, TxUtilsState.MINED, l1Timestamp);
          throw new UnknownMinedTxError(nonce, account);
        }

        // If this is a cancel tx and its nonce is no longer on the mempool, we consider it dropped and stop monitoring
        // If it is a regular tx, we let the loop speed it up after the stall time
        if (isCancelTx && pendingNonce <= nonce && timePassed >= gasConfig.txUnseenConsideredDroppedMs) {
          this.logger.warn(
            `Cancellation tx with nonce ${nonce} for account ${account} has been dropped from the visible mempool`,
            { nonce, account, pendingNonce, timePassed },
          );
          await this.updateState(state, TxUtilsState.NOT_MINED);
          throw new DroppedTransactionError(nonce, account);
        }

        // Break if the tx has timed out (ie expired)
        if (this.isTxTimedOut(state, l1Timestamp)) {
          break;
        }

        if (spendingControl?.isAbandoned()) {
          isGivenUp = true;
          break;
        }

        // Speed up the transaction if it appears to be stuck (exceeded stall time and still have retry attempts)
        const attempts = txHashes.length;
        if (
          !speedUpBlockedByFeeCap &&
          timePassed >= stallTimeMs &&
          attempts <= maxSpeedUpAttempts &&
          l1Timestamp >= keepUntil
        ) {
          const newFeesPerGas = await this.getFeesPerGas(gasConfig, isBlobTx, attempts, state.feesPerGas);

          this.logger.debug(
            `Tx ${currentTxHash} with nonce ${nonce} from ${account} appears stuck. ` +
              `Attempting speed-up ${attempts}/${maxSpeedUpAttempts} ` +
              `with new priority fee ${formatGwei(newFeesPerGas.maxPriorityFeePerGas)} gwei.`,
            {
              account,
              nonce,
              maxFeePerGas: formatGwei(newFeesPerGas.maxFeePerGas),
              maxPriorityFeePerGas: formatGwei(newFeesPerGas.maxPriorityFeePerGas),
              ...(newFeesPerGas.maxFeePerBlobGas && { maxFeePerBlobGas: formatGwei(newFeesPerGas.maxFeePerBlobGas) }),
            },
          );

          // State keeps the pool tx's fees until this send succeeds, so a failed send cannot raise the next minimum bump.
          const txData = this.makeTxData({ ...state, feesPerGas: newFeesPerGas }, { isCancelTx });

          const replacement = await this.signAndDispatch(
            spendingControl,
            { gasLimit, feesPerGas: newFeesPerGas, nonce },
            txData,
            gasConfig,
            state.sentAtL1Ts,
            new Date(l1Timestamp),
            async (signed, timeoutMs) => {
              const guardedHash = await this.awaitGuard(signed, txData, nonce, {
                kind: isCancelTx ? 'cancellation' : 'speed-up',
                replaces: currentTxHash,
                timeoutMs: isCancelTx ? gasConfig.txCancellationFinalTimeoutMs : timeoutMs,
              });
              guardedHashes.push(...compactArray([guardedHash]));
              this.reportPublic(signed, nonce, { replaces: currentTxHash });
            },
            !!spendingControl,
          );
          if (!replacement) {
            const current = this.spendingAttemptIds.get(state);
            if (
              !current ||
              !spendingControl ||
              spendingControl.isAbandoned() ||
              !(await spendingControl.approve(
                { gasLimit, feesPerGas: state.feesPerGas },
                { phase: 'revalidate', attemptId: current, nonce },
              ))
            ) {
              isGivenUp = true;
              break;
            }
            keepUntil = l1Timestamp + stallTimeMs;
            continue;
          }
          const { hash: newHash, attemptId } = replacement;
          if (attemptId) {
            this.spendingAttemptIds.set(state, attemptId);
          }
          state.feesPerGas = newFeesPerGas;
          state.feesPerGasHistory?.push(newFeesPerGas);

          this.logger.verbose(
            `Sent L1 speed-up tx ${newHash} replacing ${currentTxHash} for nonce ${nonce} from ${account}`,
            {
              nonce,
              account,
              gasLimit,
              maxFeePerGas: formatGwei(newFeesPerGas.maxFeePerGas),
              maxPriorityFeePerGas: formatGwei(newFeesPerGas.maxPriorityFeePerGas),
              txConfig: state.txConfigOverrides,
              ...(newFeesPerGas.maxFeePerBlobGas && { maxFeePerBlobGas: formatGwei(newFeesPerGas.maxFeePerBlobGas) }),
            },
          );

          currentTxHash = newHash;
          txHashes.push(currentTxHash);
          state.lastSentAtL1Ts = new Date(l1Timestamp);
          await this.updateState(state, isCancelTx ? TxUtilsState.CANCELLED : TxUtilsState.SPEED_UP);

          await sleep(gasConfig.checkIntervalMs!);
          continue;
        }

        this.logger.debug(
          `Tx ${currentTxHash} from ${account} with nonce ${nonce} still pending after ${timePassed}ms`,
          {
            account,
            nonce,
            pendingNonce,
            attempts,
            timePassed,
            isBlobTx,
            isCancelTx,
            ...pick(state.feesPerGas, 'maxFeePerGas', 'maxPriorityFeePerGas', 'maxFeePerBlobGas'),
            ...pick(
              gasConfig,
              'txUnseenConsideredDroppedMs',
              'txCancellationFinalTimeoutMs',
              'maxSpeedUpAttempts',
              'stallTimeMs',
              'txTimeoutAt',
              'txTimeoutMs',
            ),
          },
        );

        await sleep(gasConfig.checkIntervalMs!);
      } catch (err: any) {
        if (
          err instanceof DroppedTransactionError ||
          err instanceof UnknownMinedTxError ||
          err instanceof DisplacedTransactionError
        ) {
          throw err;
        }

        if (err instanceof L1ReplacementFeeCapError) {
          speedUpBlockedByFeeCap = true;
          this.logger.warn(`L1 transaction replacement exceeds configured fee cap`, {
            txHash: currentTxHash,
            nonce,
            account,
            fee: err.fee,
            minimum: err.minimum,
            limit: err.limit,
          });
        } else {
          const viemError = formatViemError(err);
          this.logger.error(`Error while monitoring L1 tx ${currentTxHash}`, viemError, { nonce, account });
        }
        await sleep(gasConfig.checkIntervalMs!);
      }
    }

    // Oh no, the transaction has timed out!
    if (isCancelTx || !(isGivenUp || gasConfig.cancelTxOnTimeout)) {
      await this.updateState(state, TxUtilsState.NOT_MINED);
    } else {
      // Otherwise we fire the cancellation without awaiting to avoid blocking the caller,
      // and monitor it in the background so we can speed it up as needed.
      void this.attemptTxCancellation(state).catch(async err => {
        // A transaction that is given up can land right before its cancellation, and then its account is free.
        if (isGivenUp && (await this.isNonceUsed(nonce))) {
          await this.updateState(state, TxUtilsState.MINED);
          return;
        }
        await this.updateState(state, TxUtilsState.NOT_MINED);
        this.logger.error(`Failed to send cancellation for timed out tx ${initialTxHash} with nonce ${nonce}`, err, {
          account,
          nonce,
          initialTxHash,
        });
      });
    }

    if (isGivenUp) {
      this.logger.warn(`Giving up L1 transaction ${currentTxHash} from ${account}`, { currentTxHash, nonce, account });
      throw new L1TxNotApprovedError(true);
    }

    const what = isCancelTx ? 'Cancellation L1' : 'L1';
    this.logger.warn(`${what} transaction ${initialTxHash} with nonce ${nonce} from ${account} timed out`, {
      initialTxHash,
      currentTxHash,
      nonce,
      account,
      txTimeoutAt: gasConfig.txTimeoutAt?.getTime(),
      txTimeoutMs: gasConfig.txTimeoutMs,
      txInitialTime: state.sentAtL1Ts.getTime(),
      l1Timestamp,
      now: this.dateProvider.now(),
      attempts: txHashes.length - 1,
      isInterrupted: this.interrupted,
    });

    throw new TimeoutError(`L1 transaction ${initialTxHash} timed out`);
  }

  /**
   * Creates tx data to be signed by viem signTransaction method, using the state as input.
   * If isCancelTx is true, creates a 0-value tx to self with 21k gas and no data instead,
   * and an empty blob input if the original tx also had blobs.
   */
  private makeTxData(
    state: Pick<L1TxState, 'request' | 'gasLimit' | 'blobInputs' | 'feesPerGas' | 'nonce'>,
    opts: { isCancelTx: boolean },
  ): PrepareTransactionRequestRequest {
    const { request, gasLimit, blobInputs, feesPerGas, nonce } = state;
    const isBlobTx = blobInputs !== undefined;

    const baseTxOpts = { nonce, ...pick(feesPerGas, 'maxFeePerGas', 'maxPriorityFeePerGas') };

    if (opts.isCancelTx) {
      const baseTxData = {
        to: this.getSenderAddress().toString(),
        value: 0n,
        data: '0x' as const,
        gas: 21_000n,
        ...baseTxOpts,
      };

      return isBlobTx ? { ...baseTxData, ...this.makeEmptyBlobInputs(feesPerGas.maxFeePerBlobGas!) } : baseTxData;
    }

    const baseTxData = {
      ...request,
      ...baseTxOpts,
      gas: gasLimit,
    };

    return blobInputs ? { ...baseTxData, ...blobInputs, maxFeePerBlobGas: feesPerGas.maxFeePerBlobGas! } : baseTxData;
  }

  /** Returns when all monitor loops have stopped. */
  public async waitMonitoringStopped(timeoutSeconds = 10) {
    const account = this.getSenderAddress().toString();
    await retryUntil(() => !this.isMonitoring, `monitoring stopped for ${account}`, timeoutSeconds, 0.1).catch(() =>
      this.logger.warn(`Timeout waiting for monitoring loops to stop for ${account}`),
    );
  }

  /**
   * Sends a transaction and monitors it until completion
   * @param request - The transaction request (to, data, value)
   * @param gasConfig - Optional gas configuration
   * @returns The receipt of the successful transaction
   */
  public async sendAndMonitorTransaction(
    request: L1TxRequest,
    gasConfig?: L1TxConfig,
    blobInputs?: L1BlobInputs,
    opts: SendAndMonitorOpts = {},
  ): Promise<{ receipt: TransactionReceipt; state: L1TxState }> {
    const { txHash, state } = await this.sendTransaction(request, gasConfig, blobInputs, TxUtilsState.SENT, opts);
    if (opts.onTxSent) {
      try {
        await opts.onTxSent(txHash);
      } catch (err) {
        this.logger.warn(`Hook run after sending tx ${txHash} failed, monitoring it anyway`, { txHash, err });
      }
    }
    try {
      const receipt = await this.monitorTransaction(state, opts.spendingControl);
      return { receipt, state };
    } catch (err) {
      if (err instanceof TimeoutError) {
        // Snapshot the ladder now: the fire-and-forget cancellation mutates state.feesPerGas moments later.
        throw new L1TxTimeoutError(err.message, {
          feesPerGasHistory: state.feesPerGasHistory ? [...state.feesPerGasHistory] : undefined,
          finalFeesPerGas: state.feesPerGas,
          attempts: state.txHashes.length,
          nonce: state.nonce,
          gasLimit: state.gasLimit,
        });
      }
      throw err;
    }
  }

  public override async simulate(
    request: L1TxRequest & { gas?: bigint; from?: Hex },
    _blockOverrides: BlockOverrides<bigint, number> = {},
    stateOverrides: StateOverride = [],
    abi: Abi = RollupAbi,
    _gasConfig?: L1TxUtilsConfig & { fallbackGasEstimate?: bigint; ignoreBlockGasLimit?: boolean },
  ): Promise<L1SimulationResult> {
    const blockOverrides = { ..._blockOverrides };
    const gasConfig = merge(this.config, _gasConfig);

    // Fee fields are deliberately omitted. Supplying them makes the node apply the EIP-1559 upfront funds
    // check (sender balance >= gas * maxFeePerGas) against the worst-case gas cap below, which rejects the
    // whole simulation request before any execution. Omitted fee fields default to a zero gas price.
    const call: any = {
      to: request.to!,
      data: request.data,
      from: request.from ?? this.getSenderAddress().toString(),
      gas: request.gas ?? MAX_L1_TX_LIMIT,
    };

    if (!request.gas && !gasConfig.ignoreBlockGasLimit) {
      // MAX_L1_TX_LIMIT is set as call.gas, ensure block gasLimit is sufficient
      blockOverrides.gasLimit = MAX_L1_TX_LIMIT;
    }

    return await this._simulate(call, blockOverrides, stateOverrides, gasConfig, abi);
  }

  /**
   * Attempts to cancel a transaction by sending a 0-value tx to self with same nonce but higher gas prices
   * Only sends the cancellation if the original tx is still pending, not if it was dropped
   * @returns The hash of the cancellation transaction
   */
  protected async attemptTxCancellation(state: L1TxState): Promise<void> {
    const isBlobTx = state.blobInputs !== undefined;
    const { nonce, feesPerGas: previousFeesPerGas } = state;
    const account = this.getSenderAddress().toString();

    // Do not send cancellation if interrupted
    if (this.interrupted) {
      this.logger.warn(
        `Not sending cancellation for L1 tx from account ${account} with nonce ${nonce} as interrupted`,
        { nonce, account },
      );
      await this.updateState(state, TxUtilsState.NOT_MINED);
      return;
    }

    // Resolve the pending nonce and cancellation fees per gas up front. These are read-only RPC calls, so
    // they are safe to retry; a transient RPC failure here must not permanently abandon the cancellation
    // (which would leave the nonce stuck and the tx state stranded short of CANCELLED). We retry with a
    // real backoff before giving up, unlike getFeesPerGas's tight internal retry which can be exhausted by
    // a brief node hiccup. The retried block performs no state-changing send, so retrying cannot
    // double-send the cancellation tx.
    const { currentNonce, cancelFeesPerGas } = await retry(
      async () => {
        const currentNonce = await this.client.getTransactionCount({ address: account, blockTag: 'pending' });
        if (currentNonce >= nonce) {
          const cancelFeesPerGas = await this.getFeesPerGas(
            {
              ...merge(this.config, state.txConfigOverrides),
              ...CANCELLATION_FEE_OVERRIDES,
              priorityFeeRetryBumpPercentage: 150,
            },
            isBlobTx,
            state.txHashes.length,
            previousFeesPerGas,
          );
          return { currentNonce, cancelFeesPerGas };
        }
        return { currentNonce, cancelFeesPerGas: undefined };
      },
      `Preparing cancellation for L1 tx from account ${account} with nonce ${nonce}`,
      makeBackoff(CANCELLATION_PREP_RETRY_BACKOFF_S),
      this.logger,
    );

    if (cancelFeesPerGas === undefined) {
      this.logger.verbose(
        `Not sending cancellation for L1 tx from account ${account} with nonce ${nonce} as it is dropped`,
        { nonce, account, currentNonce },
      );
      await this.updateState(state, TxUtilsState.NOT_MINED);
      return;
    }

    const { maxFeePerGas, maxPriorityFeePerGas, maxFeePerBlobGas } = cancelFeesPerGas;
    this.logger.verbose(
      `Attempting to cancel L1 ${isBlobTx ? 'blob' : 'vanilla'} transaction from account ${account} with nonce ${nonce} after time out`,
      {
        maxFeePerGas: formatGwei(maxFeePerGas),
        maxPriorityFeePerGas: formatGwei(maxPriorityFeePerGas),
        ...(maxFeePerBlobGas && { maxFeePerBlobGas: formatGwei(maxFeePerBlobGas) }),
      },
    );

    // Send 0-value tx to self with higher gas price; keep state unchanged until the send succeeds.
    const txData = this.makeTxData({ ...state, feesPerGas: cancelFeesPerGas }, { isCancelTx: true });
    const signedRequest = await this.prepareSignedTransaction(txData);
    await this.awaitGuard(signedRequest, txData, nonce, {
      kind: 'cancellation',
      replaces: state.txHashes.at(-1)!,
      timeoutMs: merge(this.config, state.txConfigOverrides).txCancellationFinalTimeoutMs,
    });
    this.reportPublic(signedRequest, nonce, { replaces: state.txHashes.at(-1)! });
    const cancelTxHash = await this.sendSignedTransaction(signedRequest, nonce);

    state.feesPerGas = cancelFeesPerGas;
    state.lastSentAtL1Ts = new Date(await this.getL1Timestamp());
    state.cancelTxHashes.push(cancelTxHash);
    await this.updateState(state, TxUtilsState.CANCELLED);

    this.logger.warn(`Sent cancellation tx ${cancelTxHash} for timed out tx from ${account} with nonce ${nonce}`, {
      nonce,
      cancelFeesPerGas,
      isBlobTx,
      txHashes: state.txHashes,
    });

    // Do not await the cancel tx to be mined
    void this.monitorTransaction(state).catch(err => {
      this.logger.error(`Failed to mine cancellation tx ${cancelTxHash} for nonce ${nonce} account ${account}`, err, {
        nonce,
        account,
        cancelTxHash,
      });
    });
  }

  private async isNonceUsed(nonce: number): Promise<boolean> {
    const address = this.getSenderAddress().toString();
    const count = await this.client.getTransactionCount({ address, blockTag: 'latest' }).catch(() => 0);
    return count > nonce;
  }

  /** Returns L1 timestamps in milliseconds */
  private async getL1Timestamp() {
    const { timestamp } = await this.client.getBlock({ blockTag: 'latest', includeTransactions: false });
    return Number(timestamp) * 1000;
  }

  /** Makes empty blob inputs for the cancellation tx. */
  protected makeEmptyBlobInputs(maxFeePerBlobGas: bigint): Required<L1BlobInputs> {
    if (!this.kzg) {
      throw new Error('Cannot make empty blob inputs for cancellation without kzg');
    }
    const blobData = new Uint8Array(131072).fill(0);
    return { blobs: [blobData], kzg: this.kzg, maxFeePerBlobGas };
  }

  /** Creates a new delayer instance. */
  protected createDelayer(opts: { ethereumSlotDuration: bigint | number }, bindings: LoggerBindings): Delayer {
    return createDelayer(this.dateProvider, opts, bindings);
  }
}
