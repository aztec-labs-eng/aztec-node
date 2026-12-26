import type { RollupContract } from '@aztec-labs/ethereum/contracts';
import type { L1TxUtils, SendCostRequirement } from '@aztec-labs/ethereum/l1-tx-utils';
import { NoAffordablePublisherError, type PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import type { ProverPublisherConfig, ProverTxSenderConfig } from '@aztec-labs/sequencer-client';
import type { TelemetryClient } from '@aztec-labs/telemetry-client';

import { SUBMIT_EPOCH_PROOF_REQUIREMENT, SUBMIT_RECORDED_EPOCH_PROOF_REQUIREMENT } from './gas_constants.js';
import { ProverNodePublisher } from './prover-node-publisher.js';
import { RelayProofForwarderChecker } from './relay-proof-forwarder.js';

export class ProverPublisherFactory {
  private readonly log: Logger;
  private readonly forwarderChecker: RelayProofForwarderChecker | undefined;

  constructor(
    private config: ProverTxSenderConfig & ProverPublisherConfig,
    private deps: {
      rollupContract: RollupContract;
      publisherManager: PublisherManager<L1TxUtils>;
      proofSubmissionTarget?: EthAddress;
      /** Contract that also records each proof in a relay vault. Not used if there is a submission target. */
      relayProofForwarder?: EthAddress;
      /** Vault of the relayer of this node, if it has one. The forwarder has to be for the same one. */
      relayVault?: EthAddress;
      telemetry?: TelemetryClient;
    },
    private bindings?: LoggerBindings,
  ) {
    this.log = createLogger('prover-node:publisher-factory', bindings);
    const { rollupContract, proofSubmissionTarget, relayProofForwarder, relayVault } = deps;
    if (relayProofForwarder && proofSubmissionTarget) {
      this.log.warn(
        `Proofs are not recorded in the relay vault, since they go to ${proofSubmissionTarget}. ` +
          `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS has priority over PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS.`,
      );
    } else if (relayProofForwarder) {
      this.forwarderChecker = new RelayProofForwarderChecker(
        rollupContract.client,
        relayProofForwarder,
        { rollup: EthAddress.fromString(rollupContract.address), vault: relayVault },
        this.log,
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
    const forwarder = this.forwarderChecker?.getVerified();
    if (!opts?.requireAffordableSubmission) {
      return this.createWith(forwarder);
    }
    if (!forwarder) {
      return this.createWith(undefined, SUBMIT_EPOCH_PROOF_REQUIREMENT);
    }
    try {
      return await this.createWith(forwarder, SUBMIT_RECORDED_EPOCH_PROOF_REQUIREMENT);
    } catch (err) {
      if (!(err instanceof NoAffordablePublisherError)) {
        throw err;
      }
      const publisher = await this.createWith(undefined, SUBMIT_EPOCH_PROOF_REQUIREMENT);
      this.log.warn(
        `No publisher can afford to also record the proof in the relay vault, ${err.describeFunding()}. ` +
          `Sending it to the rollup only.`,
        err.toLogContext(),
      );
      return publisher;
    }
  }

  private async createWith(
    relayProofForwarder: EthAddress | undefined,
    requirement?: SendCostRequirement,
  ): Promise<ProverNodePublisher> {
    const { publisherManager, rollupContract, proofSubmissionTarget, telemetry } = this.deps;
    const l1TxUtils = await publisherManager.getAvailablePublisher(undefined, { requirement });
    return new ProverNodePublisher(
      this.config,
      { rollupContract, l1TxUtils, proofSubmissionTarget, relayProofForwarder, telemetry },
      this.bindings,
    );
  }
}
