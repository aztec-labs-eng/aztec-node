import type { RollupContract } from '@aztec-labs/ethereum/contracts';
import type { L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import type { PublisherFilter, PublisherLease, PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import type { ProverPublisherConfig, ProverTxSenderConfig } from '@aztec-labs/sequencer-client';
import type { ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';
import type { TelemetryClient } from '@aztec-labs/telemetry-client';

import { SUBMIT_EPOCH_PROOF_GAS, SUBMIT_EPOCH_PROOF_REQUIREMENT } from './gas_constants.js';
import { ProverNodePublisher } from './prover-node-publisher.js';
import { RelayProofForwarderChecker } from './relay-proof-forwarder.js';

/** Time to start sending a proof from an account after taking it. */
const SPARE_PUBLISHER_LEASE_MS = 60_000;

/** A publisher for one discretionary proof, over an account that no other proof uses until it is released. */
export type SparePublisher = {
  publisher: ProverNodePublisher;
  release: () => void;
};

export class ProverPublisherFactory {
  private readonly forwarderChecker: RelayProofForwarderChecker | undefined;
  private readonly log: Logger;
  /** Gas limit of the last proof sent through the relay proof forwarder, and of the last one sent without it. */
  private readonly lastGasLimits = new Map<boolean, bigint>();

  constructor(
    private config: ProverTxSenderConfig & ProverPublisherConfig,
    private deps: {
      rollupContract: RollupContract;
      publisherManager: PublisherManager<L1TxUtils>;
      proofSubmissionTarget?: EthAddress;
      /** Contract that also records each proof in a relay vault. Not used if there is a submission target. */
      relayProofForwarder?: EthAddress;
      /** Relay vault that the node is configured with, if any. The forwarder has to be for the same one. */
      relayVault?: EthAddress;
      telemetry?: TelemetryClient;
    },
    private bindings?: LoggerBindings,
  ) {
    const { rollupContract, proofSubmissionTarget, relayProofForwarder, relayVault } = deps;
    const log = (this.log = createLogger('prover-node:publisher-factory', bindings));
    if (relayProofForwarder && proofSubmissionTarget) {
      log.warn(
        `Proofs are not recorded in the relay vault, since they go to ${proofSubmissionTarget}. ` +
          `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS has priority over PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS.`,
      );
    } else if (relayProofForwarder) {
      this.forwarderChecker = new RelayProofForwarderChecker(
        rollupContract.client,
        relayProofForwarder,
        { rollup: EthAddress.fromString(rollupContract.address), vault: relayVault },
        log,
      );
    }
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
   * Creates a new Prover Publisher instance.
   * @param opts.requireAffordableSubmission - Only select a publisher that can afford submitting an epoch proof, and
   *   throw NoAffordablePublisherError if none can.
   * @returns A new ProverNodePublisher instance.
   */
  public async create(opts?: { requireAffordableSubmission?: boolean }): Promise<ProverNodePublisher> {
    const l1Publisher = await this.deps.publisherManager.getAvailablePublisher(undefined, {
      requirement: opts?.requireAffordableSubmission ? SUBMIT_EPOCH_PROOF_REQUIREMENT : undefined,
    });
    return this.createWith(l1Publisher);
  }

  /**
   * Creates a publisher for a discretionary proof, over an account that is not needed for mandatory ones: another
   * account has to be idle, and able to pay for a proof. Returns undefined if there is none.
   */
  public async tryCreateSpare(): Promise<SparePublisher | undefined> {
    const lease = await this.tryLeaseSpareAccount();
    if (!lease) {
      return undefined;
    }
    lease.startSigning();
    return { publisher: this.createWith(lease.publisher), release: () => lease.release() };
  }

  /**
   * Returns what sending a discretionary proof would cost now, or undefined if there is no account for it. The gas is
   * the limit of the last proof that went the same way, since it changes with the L1 fork and with the epoch.
   */
  public async estimateSpareCost(): Promise<ProofSubmissionCost | undefined> {
    const { publisherManager } = this.deps;
    const reserved = await this.findReservedAccount();
    // Without a lease, which would keep a mandatory proof from using the account in the meantime.
    const spare =
      reserved && (await this.findAccount(account => account !== reserved && publisherManager.isLeasable(account)));
    if (!spare) {
      return undefined;
    }
    const { maxFeePerGas } = await spare.getFeesPerGas();
    const recordsProof = this.forwarderChecker?.getVerified() !== undefined;
    return { gasLimit: this.lastGasLimits.get(recordsProof) ?? SUBMIT_EPOCH_PROOF_GAS, maxFeePerGas, recordsProof };
  }

  private async tryLeaseSpareAccount(): Promise<PublisherLease<L1TxUtils> | undefined> {
    const reserved = await this.findReservedAccount();
    return (
      reserved &&
      (await this.deps.publisherManager.tryAcquireLease({
        requirement: SUBMIT_EPOCH_PROOF_REQUIREMENT,
        expiresInMs: SPARE_PUBLISHER_LEASE_MS,
        filter: publisher => publisher !== reserved,
      }))
    );
  }

  /** Returns the account that a mandatory proof would get now, or undefined if it would have to wait for it. */
  private async findReservedAccount(): Promise<L1TxUtils | undefined> {
    const reserved = await this.findAccount();
    return reserved && this.deps.publisherManager.isLeasable(reserved) ? reserved : undefined;
  }

  private async findAccount(filter?: PublisherFilter<L1TxUtils>): Promise<L1TxUtils | undefined> {
    try {
      const requirement = SUBMIT_EPOCH_PROOF_REQUIREMENT;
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
        relayProofForwarder: this.forwarderChecker?.getVerified(),
        telemetry: this.deps.telemetry,
        onGasLimit: (gasLimit, recordsProof) => this.lastGasLimits.set(recordsProof, gasLimit),
      },
      this.bindings,
    );
  }
}
