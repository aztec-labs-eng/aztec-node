import type { RollupContract } from '@aztec-labs/ethereum/contracts';
import type { L1TxUtils, SendCostRequirement } from '@aztec-labs/ethereum/l1-tx-utils';
import type { PublisherFilter, PublisherLease, PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { computeProofForwarderAddress } from '@aztec-labs/relay-deployment/forwarder-address';
import type { ProverPublisherConfig, ProverTxSenderConfig } from '@aztec-labs/sequencer-client';
import type { ProofSubmissionCost, PublishedProofCounter } from '@aztec-labs/stdlib/interfaces/server';
import type { TelemetryClient } from '@aztec-labs/telemetry-client';

import { SUBMIT_EPOCH_PROOF_GAS, SUBMIT_EPOCH_PROOF_REQUIREMENT } from './gas_constants.js';
import { FORWARDER_FEE_MARGIN_PERCENTAGE, ProverNodePublisher } from './prover-node-publisher.js';
import { RelayProofForwarderChecker } from './relay-proof-forwarder.js';

/** Time to start sending a proof from an account after taking it. */
const SPARE_PUBLISHER_LEASE_MS = 60_000;

/**
 * Balance that an account needs for a private offer of a proof that can go to the public pool afterwards. Twice that of
 * a proof, since the ordinary transaction that replaces a private one pays a higher fee.
 */
const REPLACEABLE_OFFER_REQUIREMENT: SendCostRequirement = {
  ...SUBMIT_EPOCH_PROOF_REQUIREMENT,
  gasLimit: SUBMIT_EPOCH_PROOF_GAS * 2n,
};

/** A publisher for one proof, over an account that no other proof uses until it is released. */
export type SparePublisher = {
  publisher: ProverNodePublisher;
  release: () => void;
};

function hasPrivateTransaction(publisher: L1TxUtils): boolean {
  return publisher.getPrivateTransaction() !== undefined;
}

export class ProverPublisherFactory {
  private readonly forwarderChecker: RelayProofForwarderChecker | undefined;
  private publishedProofCounter: PublishedProofCounter | undefined;
  private readonly log: Logger;
  /** Gas limit of the last proof sent through the relay proof forwarder, and of the last one sent without it. */
  private readonly lastGasLimits = new Map<boolean, bigint>();

  constructor(
    private config: ProverTxSenderConfig & ProverPublisherConfig,
    private deps: {
      rollupContract: RollupContract;
      publisherManager: PublisherManager<L1TxUtils>;
      proofSubmissionTarget?: EthAddress;
      /**
       * Contract that also records each proof in a relay vault. Not used if there is a submission target. Defaults to the
       * one that this release deploys for the relay vault.
       */
      relayProofForwarder?: EthAddress;
      /** Relay vault of the node, if any. The forwarder has to be for the same one. */
      relayVault?: EthAddress;
      telemetry?: TelemetryClient;
    },
    private bindings?: LoggerBindings,
  ) {
    const { rollupContract, proofSubmissionTarget, relayProofForwarder, relayVault } = deps;
    const log = (this.log = createLogger('prover-node:publisher-factory', bindings));
    const forwarder = relayProofForwarder ?? (relayVault && computeProofForwarderAddress(relayVault));
    const { address: rollup } = rollupContract;
    if (proofSubmissionTarget && relayProofForwarder) {
      log.warn(
        `Proofs are not recorded in the relay vault, since they go to ${proofSubmissionTarget}. ` +
          `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS has priority over PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS.`,
      );
    } else if (proofSubmissionTarget) {
      log.info(`Sending proofs to ${proofSubmissionTarget}, from PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS`, {
        proofSubmissionTarget,
        rollup,
        relayVault,
      });
    } else if (forwarder) {
      this.forwarderChecker = new RelayProofForwarderChecker(
        rollupContract.client,
        {
          address: forwarder,
          isConfigured: relayProofForwarder !== undefined,
          rollup: EthAddress.fromString(rollup),
          vault: relayVault,
        },
        log,
      );
    } else {
      log.info(`Sending proofs to the rollup at ${rollup}`, { rollup });
    }
  }

  /** Sets who counts the proofs that L1 accepts. */
  public setPublishedProofCounter(counter: PublishedProofCounter): void {
    this.publishedProofCounter = counter;
  }

  public async start() {
    await this.deps.publisherManager.start();
    await this.forwarderChecker?.start();
  }

  public async stop() {
    await this.forwarderChecker?.stop();
    await this.deps.publisherManager.stop();
  }

  /**
   * Creates a new Prover Publisher instance. An account with a transaction in a private channel is only used if no other
   * can be, since the new transaction replaces that one.
   * @param opts.requireAffordableSubmission - Only select a publisher that can afford submitting an epoch proof, and
   *   throw NoAffordablePublisherError if none can.
   * @param opts.account - The only account to use. Throws if it is busy, which it is not any more once its last
   *   transaction timed out and cannot be mined.
   * @param opts.preferredAccounts - Accounts with a transaction in a private channel that the new one should replace. Uses
   *   the first one that is free, even if its last transaction timed out, and can pay.
   * @returns A new ProverNodePublisher instance.
   */
  public async create(opts?: {
    requireAffordableSubmission?: boolean;
    account?: EthAddress;
    preferredAccounts?: EthAddress[];
  }): Promise<ProverNodePublisher> {
    const { publisherManager } = this.deps;
    const requirement = opts?.requireAffordableSubmission ? SUBMIT_EPOCH_PROOF_REQUIREMENT : undefined;
    const { account, preferredAccounts = [] } = opts ?? {};
    if (account) {
      const isAccount = (publisher: L1TxUtils) => publisher.getSenderAddress().equals(account);
      const l1TxUtils = this.findAccountByAddress(account);
      if (l1TxUtils && !(await l1TxUtils.canLastTransactionBeMined())) {
        await l1TxUtils.settleTimedOutTransaction();
      }
      return this.createWith(await publisherManager.getAvailablePublisher(isAccount, { requirement }));
    }
    for (const preferredAccount of preferredAccounts) {
      const isPreferred = (publisher: L1TxUtils) =>
        publisher.getSenderAddress().equals(preferredAccount) &&
        !publisher.isMonitoring &&
        publisherManager.isLeasable(publisher);
      try {
        // Can be used again, since the new transaction replaces the private one and any other with the same nonce.
        await this.findAccountByAddress(preferredAccount)?.settleTimedOutTransaction();
        return this.createWith(await publisherManager.getAvailablePublisher(isPreferred, { requirement }));
      } catch (err) {
        const reason = describeErrorWithoutUrls(err);
        this.log.verbose(`Not using account ${preferredAccount} to free its nonce`, { preferredAccount, reason });
      }
    }
    let hasPrivate = false;
    const isUntied = (publisher: L1TxUtils) => {
      const isTied = hasPrivateTransaction(publisher);
      hasPrivate ||= isTied;
      return !isTied;
    };
    try {
      return this.createWith(await publisherManager.getAvailablePublisher(isUntied, { requirement }));
    } catch (err) {
      if (!hasPrivate) {
        throw err;
      }
      return this.createWith(await publisherManager.getAvailablePublisher(undefined, { requirement }));
    }
  }

  /** Returns one of the accounts, or undefined if the node does not have it any more. */
  public findAccountByAddress(address: EthAddress): L1TxUtils | undefined {
    return this.deps.publisherManager.findPublisher(address);
  }

  /** Returns the addresses of the accounts that send proofs. */
  public getAccounts(): EthAddress[] {
    return this.deps.publisherManager.getAddresses();
  }

  /**
   * Creates a publisher for a private offer of a mandatory proof, over an account that no other proof uses until it is
   * released, and that can pay for it. Returns undefined if there is none.
   * @param account - The one to use, whose private transaction the new one replaces, or `any` without one.
   * @param opts.canBeReplaced - Whether an ordinary transaction may have to replace this one, and be paid for too.
   */
  public async tryCreateForPrivateOffer(
    account: EthAddress | 'any',
    opts: { canBeReplaced: boolean },
  ): Promise<SparePublisher | undefined> {
    const lease = await this.deps.publisherManager.tryAcquireLease({
      requirement: opts.canBeReplaced ? REPLACEABLE_OFFER_REQUIREMENT : SUBMIT_EPOCH_PROOF_REQUIREMENT,
      expiresInMs: SPARE_PUBLISHER_LEASE_MS,
      filter: publisher =>
        account === 'any' ? !hasPrivateTransaction(publisher) : publisher.getSenderAddress().equals(account),
    });
    return lease && this.startSpare(lease);
  }

  /**
   * Creates a publisher for a discretionary proof, over an account that is not needed for mandatory ones: another
   * account has to be idle, and able to pay for a proof. Returns undefined if there is none.
   * @param account - The only account to use, whose private transaction the proof replaces.
   */
  public async tryCreateSpare(account?: EthAddress): Promise<SparePublisher | undefined> {
    const lease = await this.tryLeaseSpareAccount(account);
    return lease && this.startSpare(lease);
  }

  private startSpare(lease: PublisherLease<L1TxUtils>): SparePublisher {
    lease.startSigning();
    return { publisher: this.createWith(lease.publisher), release: () => lease.release() };
  }

  /**
   * Returns what sending a discretionary proof would cost now, or undefined if there is no account for it. The gas is
   * the limit of the last proof that went the same way, since it changes with the L1 fork and with the epoch.
   * @param replaceable - Accounts whose private transaction a discretionary proof can replace.
   */
  public async estimateSpareCost(replaceable: EthAddress[] = []): Promise<ProofSubmissionCost | undefined> {
    const { publisherManager } = this.deps;
    const reserved = await this.findReservedAccount();
    const isFree = (account: L1TxUtils) =>
      !hasPrivateTransaction(account) || replaceable.some(address => address.equals(account.getSenderAddress()));
    // Without a lease, which would keep a mandatory proof from using the account in the meantime.
    const spare =
      reserved &&
      (await this.findAccount(
        account => account !== reserved && isFree(account) && publisherManager.isLeasable(account),
        this.getSpareRequirement(),
      ));
    if (!spare) {
      return undefined;
    }
    const { maxFeePerGas } = await spare.getFeesPerGas();
    const recordsProof = this.canRecordProofs();
    return { gasLimit: this.getExpectedGasLimit(recordsProof), maxFeePerGas, recordsProof };
  }

  private canRecordProofs(): boolean {
    return this.forwarderChecker?.wasVerified() ?? false;
  }

  private getExpectedGasLimit(recordsProof: boolean): bigint {
    return this.lastGasLimits.get(recordsProof) ?? SUBMIT_EPOCH_PROOF_GAS;
  }

  /**
   * Returns what an account needs to send a discretionary proof. That is enough to go through the forwarder if it can be
   * used, since such a proof is only wanted if it is recorded.
   */
  private getSpareRequirement(): SendCostRequirement {
    const gasLimit = (this.getExpectedGasLimit(true) * FORWARDER_FEE_MARGIN_PERCENTAGE) / 100n;
    return this.canRecordProofs() ? { gasLimit, blobCount: 0 } : SUBMIT_EPOCH_PROOF_REQUIREMENT;
  }

  private async tryLeaseSpareAccount(account: EthAddress | undefined): Promise<PublisherLease<L1TxUtils> | undefined> {
    const reserved = await this.findReservedAccount();
    return (
      reserved &&
      (await this.deps.publisherManager.tryAcquireLease({
        requirement: this.getSpareRequirement(),
        expiresInMs: SPARE_PUBLISHER_LEASE_MS,
        filter: publisher =>
          publisher !== reserved &&
          (account ? publisher.getSenderAddress().equals(account) : !hasPrivateTransaction(publisher)),
      }))
    );
  }

  /** Returns the account that a mandatory proof would get now, or undefined if it would have to wait for it. */
  private async findReservedAccount(): Promise<L1TxUtils | undefined> {
    const reserved = await this.findAccount();
    return reserved && this.deps.publisherManager.isLeasable(reserved) ? reserved : undefined;
  }

  private async findAccount(
    filter: PublisherFilter<L1TxUtils> = account => !hasPrivateTransaction(account),
    requirement: SendCostRequirement = SUBMIT_EPOCH_PROOF_REQUIREMENT,
  ): Promise<L1TxUtils | undefined> {
    try {
      return await this.deps.publisherManager.getAvailablePublisher(filter, { requirement });
    } catch (err) {
      this.log.debug(`No publisher is left for a discretionary proof`, { err });
      return undefined;
    }
  }

  /** Extracted for test override. */
  protected createWith(l1Publisher: L1TxUtils): ProverNodePublisher {
    return new ProverNodePublisher(
      this.config,
      {
        rollupContract: this.deps.rollupContract,
        l1TxUtils: l1Publisher,
        proofSubmissionTarget: this.deps.proofSubmissionTarget,
        relayProofForwarder: this.forwarderChecker,
        getPublishedProofCounter: () => this.publishedProofCounter,
        telemetry: this.deps.telemetry,
        onGasLimit: (gasLimit, recordsProof) => this.lastGasLimits.set(recordsProof, gasLimit),
      },
      this.bindings,
    );
  }
}
