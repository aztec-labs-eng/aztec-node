import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import type { L1AttemptDeployment, L1AttemptWork } from '@aztec-labs/ethereum/l1-attempts';
import {
  type IL1TxGuard,
  type IL1TxMetrics,
  type IL1TxStore,
  type L1Broadcast,
  type L1TxUtils,
  type L1TxUtilsConfig,
  createL1TxUtils,
} from '@aztec-labs/ethereum/l1-tx-utils';
import type { PublisherLease } from '@aztec-labs/ethereum/publisher-manager';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { pick } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { Hex } from 'viem';

import type { AttemptTracker } from './attempt-tracker.js';
import { isExecutionWorkKey } from './work-keys.js';

/** Blocks added to the target of an ordinary transaction, since its timeout is in seconds and the head can lag. */
const ORDINARY_TARGET_MARGIN_BLOCKS = 5;

/** What an L1 transaction is for, as recorded in the journal. */
export type RelayPurpose = {
  role: string;
  /** What the transaction does. No other account or nonce can do it until this one can no longer be mined. */
  work: Omit<L1AttemptWork, 'retired'>[];
};

/** Use of an account for ordinary transactions. */
type OrdinaryUse = { lease: PublisherLease; purpose: RelayPurpose; sending: boolean };

/**
 * An L1 account of the relayer. Gives its `L1TxUtils` the nonces of the journal, and records there each transaction that
 * it is about to broadcast.
 */
export class RelayPublisher implements IL1TxGuard {
  public readonly l1TxUtils: L1TxUtils;
  public readonly address: EthAddress;
  private use: OrdinaryUse | undefined;

  constructor(
    private readonly tracker: AttemptTracker,
    public readonly deployment: L1AttemptDeployment,
    public readonly payee: EthAddress,
    private readonly ethereumSlotDuration: number,
    signer: EthSigner,
    client: ViemPublicClient,
    config: Partial<L1TxUtilsConfig>,
    deps: { store: IL1TxStore; metrics?: IL1TxMetrics; dateProvider: DateProvider; logger: Logger },
  ) {
    this.address = signer.address;
    this.l1TxUtils = createL1TxUtils({ client, signer }, { ...deps, guard: this }, config);
  }

  /** Chain that the transactions are signed for. */
  public get l1ChainId(): number {
    return this.l1TxUtils.client.chain.id;
  }

  public get journal() {
    return this.tracker.journal;
  }

  /** Whether nothing that could use the nonce of the account is known, so it can sign a new transaction. */
  public get isAvailable(): boolean {
    return this.journal.getSenderStatus(this.address).type === 'available';
  }

  /**
   * Whether the account is `usable`, now or once its own transactions are done, or `lost`, because something else used a
   * nonce that it had signed for. It is `unknown` while the journal cannot tell, such as after an L1 reorg.
   */
  public get state(): 'usable' | 'lost' | 'unknown' {
    const status = this.journal.getSenderStatus(this.address);
    if (status.type === 'available' || status.reason === 'live-attempt') {
      return 'usable';
    }
    return status.reason === 'unknown-winner' ? 'lost' : 'unknown';
  }

  /** Whether the holder of a lease is still sending ordinary transactions. */
  public get isSending(): boolean {
    return this.use?.sending ?? false;
  }

  /** Lets the holder of the lease send ordinary transactions, which are recorded with the given purpose. */
  public startOrdinaryUse(lease: PublisherLease, purpose: RelayPurpose): void {
    this.use = { lease, purpose, sending: true };
  }

  /** Marks that the holder of the lease will not send anything else. Its transactions may still be monitored. */
  public endOrdinaryUse(lease: PublisherLease): void {
    if (this.use?.lease === lease) {
      this.use.sending = false;
    }
  }

  /**
   * Checks whether the account is still sending or monitoring. If not, returns a function to call once the journal is at
   * a later head, which frees the account if no transaction can be on its way.
   */
  public prepareToSettle(): (() => Promise<void>) | undefined {
    const { use } = this;
    if (this.isSending || this.l1TxUtils.isMonitoring) {
      return undefined;
    }
    return async () => {
      // The account may have been leased since.
      if (this.use !== use || !this.isAvailable) {
        return;
      }
      await this.l1TxUtils.settleTimedOutTransaction();
      // If it was not leased, someone may have leased it during the call above, as soon as it was idle.
      if (use) {
        this.use = undefined;
        use.lease.release();
      }
    };
  }

  public getNextNonce(): number {
    const status = this.journal.getSenderStatus(this.address);
    if (status.type !== 'available') {
      throw new Error(`Cannot send L1 transactions from ${this.address} now (${status.reason})`);
    }
    return status.nonce;
  }

  public async beforeBroadcast(tx: L1Broadcast): Promise<void> {
    const attempts = this.journal.getAttempts();
    if (attempts.some(({ hash, state }) => hash === tx.hash && state.type === 'live')) {
      return;
    }
    // Replacements can also be of a transaction sent before a restart, whose purpose is only in the journal.
    const replaced = tx.kind === 'initial' ? undefined : attempts.find(({ hash }) => hash === tx.replaces);
    const purpose = tx.kind === 'initial' ? this.use?.purpose : replaced;
    if (!purpose) {
      throw new Error(`Cannot send L1 transaction ${tx.hash} from ${this.address} since its purpose is not known`);
    }
    // Would be public, and its speed-ups would change the fees without another simulation.
    if (purpose.work.some(({ key }) => isExecutionWorkKey(key))) {
      throw new Error('Executions cannot be sent as ordinary L1 transactions of the account');
    }

    await this.journal.record({
      ...pick(tx, 'hash', 'nonce', 'gasLimit', 'maxFeePerGas', 'maxPriorityFeePerGas', 'value'),
      ...pick(purpose, 'role', 'work'),
      sender: this.address,
      deployment: replaced?.deployment ?? this.deployment,
      payee: replaced?.payee ?? this.payee,
      route: { type: 'ordinary', kind: tx.kind },
      target: { blockNumber: this.getOrdinaryTarget(tx.timeoutMs) },
    });
  }

  public async findWinner(nonce: number): Promise<Hex | undefined> {
    const synced = await this.tracker.sync();
    const attempts = this.journal.getAttempts().filter(a => a.sender.equals(this.address) && a.nonce === nonce);
    const winner = attempts.find(({ state }) => state.type === 'mined');
    if (winner) {
      return winner.hash;
    }
    const status = this.journal.getSenderStatus(this.address);
    if (synced && (attempts.length === 0 || (status.type === 'fenced' && status.reason === 'unknown-winner'))) {
      return undefined;
    }
    throw new Error(`The journal has not seen which L1 transaction used nonce ${nonce} of ${this.address} yet`);
  }

  /** Returns a block that should be after the one in which the transaction times out, so its nonce is not reused before. */
  private getOrdinaryTarget(timeoutMs: number | undefined): bigint {
    if (timeoutMs === undefined) {
      throw new Error('L1 transactions of the relayer need a timeout');
    }
    const blocks = Math.ceil(timeoutMs / 1000 / this.ethereumSlotDuration) + ORDINARY_TARGET_MARGIN_BLOCKS;
    return this.tracker.getHeadNumber() + BigInt(blocks);
  }
}
