import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import { type IL1AttemptStore, L1AttemptJournal, type L1BlockRef } from '@aztec-labs/ethereum/l1-attempts';
import {
  type IL1TxMetrics,
  type IL1TxStore,
  type L1TxUtilsConfig,
  type SendCostRequirement,
  toEffectiveFeeCapWei,
} from '@aztec-labs/ethereum/l1-tx-utils';
import {
  type IPublisherManagerMetrics,
  PublisherManager,
  type PublisherManagerFunder,
  type SharedPublisherReads,
} from '@aztec-labs/ethereum/publisher-manager';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { type DateProvider, execWithSignal } from '@aztec-labs/foundation/timer';
import {
  type RelayDeployment,
  type RelayPriorityFeeOptions,
  type RelayPriorityFeeSettings,
  resolveRelayPriorityFeeSettings,
} from '@aztec-labs/relay-lib';
import { estimateRelayPriorityFees } from '@aztec-labs/relay-lib/client';

import { AttemptTracker } from './attempt-tracker.js';
import { describeError } from './errors.js';
import { RelayPublisherLease } from './publisher-lease.js';
import { RelayPublisher } from './publisher.js';
import type { RelayerComponent } from './relayer-service.js';

/** Time that a transaction being sent has to end when the pool stops, since its RPC or its sender could hang. */
const STOP_SENDS_TIMEOUT_S = 5;

/** What an account has to afford for the operator not to be told to fund it. */
const REFERENCE_SEND = { name: 'relay execution', requirement: { gasLimit: 1_000_000n, blobCount: 0 } };

export type RelayPublisherPoolDeps = {
  client: ViemPublicClient;
  signers: EthSigner[];
  payee: EthAddress;
  config: Partial<L1TxUtilsConfig> & { ethereumSlotDuration: number };
  /** Fee-history settings for execution priority fee estimation. Defaults to `DEFAULT_RELAY_PRIORITY_FEE_SETTINGS`. */
  priorityFee?: RelayPriorityFeeOptions;
  /** The store of the journal. Stays open when the pool stops. */
  attemptStore: IL1AttemptStore;
  openTxStore: () => Promise<IL1TxStore>;
  metrics?: IL1TxMetrics;
  balanceMetrics?: IPublisherManagerMetrics;
  /** Tops up the accounts. Whoever creates it starts it before the pool and stops it after. */
  funder?: PublisherManagerFunder;
  dateProvider: DateProvider;
  log: Logger;
};

/** What L1 transactions of the relayer pay per gas now, and the most that the operator accepts. */
export type L1FeeMarket = {
  /** Priority fee for relay executions, in wei per gas. */
  executionPriorityFee: bigint;
  /** Priority fee for settlements and collections (raw L1 RPC suggestion), in wei per gas. */
  settlementPriorityFee: bigint;
  /** Maximum total gas price (`L1_GAS_PRICE_MAX`), in wei per gas. */
  maxFeePerGas: bigint;
};

/** The parts of the journal for the components that decide what to send. */
export type RelayAttempts = Pick<
  L1AttemptJournal,
  | 'getAttempts'
  | 'getSenderStatus'
  | 'getWorkHold'
  | 'getUnresolvedSpend'
  | 'hasBundledAttempt'
  | 'shortenTarget'
  | 'retireWork'
  | 'forget'
>;

/** What exists while the pool runs. */
type OpenPool = {
  manager: PublisherManager;
  publishers: RelayPublisher[];
  tracker: AttemptTracker;
  polling: RunningPromise;
};

/**
 * The L1 accounts of the relayer. Records every transaction signed with them before it is sent, and finds out what became
 * of each after a timeout, a restart or an L1 reorg. The only way to use an account is to lease it.
 *
 * Its users have to do two things:
 * - Remember what work is done. The pool only keeps work from being attempted twice until the outcome is irreversible.
 *   After that, it accepts the same work again.
 * - Call `attempts.forget` for the attempts with an irreversible outcome once they no longer need them. The pool cannot
 *   tell when that is, so it keeps them until then.
 */
export class RelayPublisherPool implements RelayerComponent {
  public readonly name = 'publisher-pool';
  private pool: OpenPool | undefined;
  /** Closes what `start` opened, in reverse. */
  private resources = new AsyncDisposableStack();
  private starting: Promise<void> | undefined;
  private isStopping = false;
  /** Accounts with a low balance that will not get top-ups, to log each of them only once. */
  private readonly lostAccounts = new Set<string>();
  /** Last L1 block after which the accounts that were done are free. */
  private syncedHead: L1BlockRef | undefined;
  /** Whether the last head could not be applied, to log it only once. */
  private isFailing = false;
  private readonly priorityFeeSettings: RelayPriorityFeeSettings;

  constructor(private readonly deps: RelayPublisherPoolDeps) {
    this.priorityFeeSettings = resolveRelayPriorityFeeSettings(deps.priorityFee);
  }

  /** Finds out what became of the recorded transactions, and only then allows to send others. */
  public async start(deployment: RelayDeployment): Promise<void> {
    this.isStopping = false;
    this.syncedHead = undefined;
    this.resources = new AsyncDisposableStack();
    this.starting = this.open(deployment);
    await this.starting;
  }

  public async stop(): Promise<void> {
    this.isStopping = true;
    this.pool = undefined;
    // What it opens has to be closed too.
    await this.starting?.catch(() => {});
    this.pool = undefined;
    await this.resources.disposeAsync();
  }

  /** Whether the pool has found out what became of the recorded transactions, so that its accounts can be used. */
  public get isRunning(): boolean {
    return this.pool !== undefined;
  }

  /** The attempts made with the accounts. Throws if the pool is not running. */
  public get attempts(): RelayAttempts {
    return this.getOpen().tracker.journal;
  }

  /**
   * Returns the number of the L1 block that the journal is at, or undefined while it is not at any, such as after a reorg
   * that leaves a lower one.
   */
  public getHeadNumber(): bigint | undefined {
    return this.getHead()?.number;
  }

  /** Returns the L1 block that the journal is at, or undefined while it is not at any. */
  public getHead(): L1BlockRef | undefined {
    return this.pool?.tracker.getHead();
  }

  /**
   * Moves the journal to the last L1 block now, without waiting for the next poll. Throws if L1 cannot be read. The
   * accounts that this leaves without anything on its way are free after the next poll.
   */
  public async syncHead(): Promise<void> {
    await this.getOpen().tracker.sync();
  }

  /**
   * Does the next poll now if the last one was before an L1 block, which moves the journal and frees the accounts that are
   * done. If L1 cannot be read, everything stays as it was.
   * @throws If the signal aborts or the pool stops before that.
   */
  public async catchUp({ number, hash }: L1BlockRef, signal: AbortSignal): Promise<void> {
    const { pool, syncedHead } = this;
    if (pool && !(syncedHead && (syncedHead.number > number || syncedHead.hash === hash))) {
      await execWithSignal(() => pool.polling.trigger(), signal);
    }
  }

  /**
   * Returns the accounts that can sign a transaction now, whether or not they can afford it. Does not read L1. Returns
   * none if the pool is not running.
   */
  public getFreeAccounts(): EthAddress[] {
    const { manager, publishers = [] } = this.pool ?? {};
    return publishers
      .filter(({ isAvailable, l1TxUtils }) => isAvailable && manager!.isLeasable(l1TxUtils))
      .map(({ address }) => address);
  }

  /** Reads what L1 relay executions and settlements pay now, bounded by the node's total fee cap. */
  public async getFeeMarket(): Promise<L1FeeMarket> {
    const [{ l1TxUtils }] = this.getOpen().publishers;
    const { execution, settlement } = await estimateRelayPriorityFees(this.deps.client, {
      ...this.priorityFeeSettings,
      log: this.deps.log,
    });
    return {
      executionPriorityFee: execution,
      settlementPriorityFee: settlement,
      maxFeePerGas: toEffectiveFeeCapWei(l1TxUtils.config.maxGwei),
    };
  }

  /**
   * Leases an account that can sign a transaction now and can afford the requirement. Returns undefined if there is none,
   * without waiting for one.
   * @param opts.expiresInMs - Time to use the lease before it expires.
   * @param opts.filter - Accounts to choose from. Work that is tied to an account can only be attempted with that one.
   * @param opts.reads - The balances and fees that other calls right before this one read, to use them here too.
   */
  public async tryAcquireLease(opts: {
    requirement: SendCostRequirement;
    expiresInMs: number;
    filter?: (address: EthAddress) => boolean;
    reads?: SharedPublisherReads;
  }): Promise<RelayPublisherLease | undefined> {
    const { requirement, expiresInMs, filter = () => true, reads } = opts;
    const { pool } = this;
    if (!pool) {
      return undefined;
    }
    const { manager, publishers } = pool;
    const find = (address: EthAddress) => publishers.find(publisher => publisher.address.equals(address))!;
    const lease = await manager.tryAcquireLease({
      requirement,
      expiresInMs,
      reads,
      // Also fails if the pool stops before the lease is taken, since the filter runs again then.
      filter: l1TxUtils => {
        const address = l1TxUtils.getSenderAddress();
        return this.pool === pool && find(address).isAvailable && filter(address);
      },
    });
    return lease && new RelayPublisherLease(lease, find(lease.address));
  }

  private getOpen(): OpenPool {
    if (!this.pool) {
      throw new Error('The L1 accounts of the relayer are not ready');
    }
    return this.pool;
  }

  private async open(deployment: RelayDeployment): Promise<void> {
    const { client, signers, payee, config, attemptStore, metrics, balanceMetrics, funder, dateProvider, log } =
      this.deps;
    const { resources } = this;

    const journal = await L1AttemptJournal.open({
      client,
      store: attemptStore,
      l1ChainId: deployment.l1ChainId,
      senders: signers.map(signer => signer.address),
      log: log.createChild('attempts'),
    });
    resources.defer(() => journal.stop());
    const tracker = new AttemptTracker(journal, client);
    resources.defer(() => tracker.stop());

    const store = await this.deps.openTxStore();
    resources.defer(() => store.close());
    const logger = log.createChild('l1-tx-utils');
    const { ethereumSlotDuration } = config;
    const publishers = signers.map(
      signer =>
        new RelayPublisher(
          tracker,
          { ...deployment, ledger: deployment.ledger.toString() },
          payee,
          ethereumSlotDuration,
          signer,
          client,
          config,
          { store, metrics, dateProvider, logger },
        ),
    );

    // Starting the manager resumes the monitoring of earlier transactions, which can send replacements.
    if (!(await tracker.sync())) {
      throw new Error('The L1 RPC is behind the last block that the relayer has seen');
    }
    if (this.isStopping) {
      return;
    }
    const manager = new PublisherManager(
      publishers.map(publisher => publisher.l1TxUtils),
      {},
      {
        bindings: log.getBindings(),
        dateProvider,
        metrics: balanceMetrics,
        referenceSend: REFERENCE_SEND,
        funder,
        canFund: address => this.canFund(publishers.find(publisher => publisher.address.equals(address))!),
      },
    );
    // Runs once the manager has interrupted the transactions, and before their store closes.
    resources.defer(() => this.waitForSends(publishers));
    resources.defer(() => manager.stop());
    await manager.start();

    const polling = new RunningPromise(
      () => this.sync(publishers, tracker),
      log,
      client.pollingInterval,
      err => this.onSyncError(err),
    );
    resources.defer(() => polling.stop());
    polling.start();
    if (!this.isStopping) {
      this.pool = { manager, publishers, tracker, polling };
    }
  }

  /**
   * Waits a limited time for the transactions being sent, so that their state is saved. The manager only waits for those
   * already monitored. If one takes longer, the journal still has it in case it was sent, and nothing can be sent after
   * the journal stops.
   */
  private async waitForSends(publishers: RelayPublisher[]): Promise<void> {
    const getSending = () => publishers.filter(publisher => publisher.isSending);
    try {
      await retryUntil(() => getSending().length === 0, 'L1 transactions being sent', STOP_SENDS_TIMEOUT_S, 0.05);
    } catch (err) {
      const accounts = getSending().map(({ address }) => address.toString());
      this.deps.log.warn('Stopping the L1 accounts of the relayer in the middle of a send', { err, accounts });
    }
  }

  /**
   * Whether an account can get a top-up. Not if someone else used it, since whoever has its key could take the ETH, nor
   * while the journal cannot tell.
   */
  private canFund({ address, state }: RelayPublisher): boolean {
    if (state === 'lost' && !this.lostAccounts.has(address.toString())) {
      this.lostAccounts.add(address.toString());
      this.deps.log.warn(`The account ${address} gets no top-ups, since something else used it`, { account: address });
    }
    return state === 'usable';
  }

  /** Moves the journal to the L1 head, and frees the accounts that are done. */
  private async sync(publishers: RelayPublisher[], tracker: AttemptTracker): Promise<void> {
    const settlements = compactArray(publishers.map(publisher => publisher.prepareToSettle()));
    if (await tracker.sync()) {
      const head = tracker.getHead();
      await Promise.all(settlements.map(settle => settle()));
      this.syncedHead = head;
    }
    this.isFailing = false;
  }

  private onSyncError(err: unknown): void {
    if (!this.isFailing) {
      this.deps.log.warn(`Could not check the L1 transactions of the relayer, will keep trying: ${describeError(err)}`);
    }
    this.isFailing = true;
  }
}
