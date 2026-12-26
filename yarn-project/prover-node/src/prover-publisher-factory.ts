import type { RollupContract } from '@aztec-labs/ethereum/contracts';
import type { L1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import type { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import type { ProverPublisherConfig, ProverTxSenderConfig } from '@aztec-labs/sequencer-client';
import type { TelemetryClient } from '@aztec-labs/telemetry-client';

import { SUBMIT_EPOCH_PROOF_REQUIREMENT } from './gas_constants.js';
import { ProverNodePublisher } from './prover-node-publisher.js';
import { RelayProofForwarderChecker } from './relay-proof-forwarder.js';

export class ProverPublisherFactory {
  private readonly forwarderChecker: RelayProofForwarderChecker | undefined;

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
    const log = createLogger('prover-node:publisher-factory', bindings);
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
    return new ProverNodePublisher(
      this.config,
      {
        rollupContract: this.deps.rollupContract,
        l1TxUtils: l1Publisher,
        proofSubmissionTarget: this.deps.proofSubmissionTarget,
        relayProofForwarder: this.forwarderChecker?.getVerified(),
        telemetry: this.deps.telemetry,
      },
      this.bindings,
    );
  }
}
