import type { IL1TxMetrics, L1TxState } from '@aztec-labs/ethereum/l1-tx-utils';
import { TxUtilsState } from '@aztec-labs/ethereum/l1-tx-utils';
import { createLogger } from '@aztec-labs/foundation/log';
import {
  Attributes,
  type Histogram,
  type Meter,
  type MetricAttributesType,
  Metrics,
  type UpDownCounter,
  createUpDownCounterWithDefault,
} from '@aztec-labs/telemetry-client';

export type L1TxScope = 'sequencer' | 'prover' | 'relayer' | 'funder' | 'other';

/**
 * Metrics for L1 transaction utils tracking tx lifecycle and gas costs.
 */
export class L1TxMetrics implements IL1TxMetrics {
  // Time until tx is mined
  private txMinedDuration: Histogram;

  // Number of attempts until mined
  private txAttemptsUntilMined: Histogram;

  // Counters for end states
  private txMinedCount: UpDownCounter;
  private txRevertedCount: UpDownCounter;
  private txCancelledCount: UpDownCounter;
  private txNotMinedCount: UpDownCounter;

  // Gas price histograms (at end state, in wei)
  private maxPriorityFeeHistogram: Histogram;
  private maxFeeHistogram: Histogram;
  private blobFeeHistogram: Histogram;

  constructor(
    private meter: Meter,
    private scope: L1TxScope = 'other',
    private logger = createLogger('l1-tx-utils:metrics'),
  ) {
    this.txMinedDuration = this.meter.createHistogram(Metrics.L1_TX_MINED_DURATION);

    this.txAttemptsUntilMined = this.meter.createHistogram(Metrics.L1_TX_ATTEMPTS_UNTIL_MINED);

    const scopeAttributes = [{ [Attributes.L1_TX_SCOPE]: this.scope }];
    this.txMinedCount = createUpDownCounterWithDefault(this.meter, Metrics.L1_TX_MINED_COUNT, scopeAttributes);

    this.txRevertedCount = createUpDownCounterWithDefault(this.meter, Metrics.L1_TX_REVERTED_COUNT, scopeAttributes);

    this.txCancelledCount = createUpDownCounterWithDefault(this.meter, Metrics.L1_TX_CANCELLED_COUNT, scopeAttributes);

    this.txNotMinedCount = createUpDownCounterWithDefault(this.meter, Metrics.L1_TX_NOT_MINED_COUNT, scopeAttributes);

    this.maxPriorityFeeHistogram = this.meter.createHistogram(Metrics.L1_TX_MAX_PRIORITY_FEE);

    this.maxFeeHistogram = this.meter.createHistogram(Metrics.L1_TX_MAX_FEE);

    this.blobFeeHistogram = this.meter.createHistogram(Metrics.L1_TX_BLOB_FEE);
  }

  /**
   * Records metrics when a transaction is mined.
   * @param state - The L1 transaction state
   * @param l1Timestamp - The current L1 timestamp
   */
  public recordMinedTx(state: L1TxState, l1Timestamp: Date): void {
    if (state.status !== TxUtilsState.MINED) {
      this.logger.warn(
        `Attempted to record mined tx metrics for a tx not in MINED state (state: ${TxUtilsState[state.status]})`,
        { scope: this.scope, nonce: state.nonce },
      );
      return;
    }

    const attributes = { [Attributes.L1_TX_SCOPE]: this.scope };
    const isCancelTx = state.cancelTxHashes.length > 0;
    const isReverted = state.receipt?.status === 'reverted';

    if (isCancelTx) {
      this.txCancelledCount.add(1, attributes);
    } else if (isReverted) {
      this.txRevertedCount.add(1, attributes);
    } else {
      this.txMinedCount.add(1, attributes);
    }

    // Record time to mine using provided L1 timestamp
    const duration = Math.floor((l1Timestamp.getTime() - state.sentAtL1Ts.getTime()) / 1000);
    this.recordFinite(this.txMinedDuration, duration, attributes, Metrics.L1_TX_MINED_DURATION.name);

    // Record number of attempts until mined
    const attempts = isCancelTx ? state.cancelTxHashes.length : state.txHashes.length;
    this.recordFinite(this.txAttemptsUntilMined, attempts, attributes, Metrics.L1_TX_ATTEMPTS_UNTIL_MINED.name);

    // Prefer the fees of the tx attempt that actually mined when available in feesPerGasHistory.
    const minedHash = state.receipt?.transactionHash.toLowerCase();
    const minedTxIndex = minedHash ? state.txHashes.findIndex(hash => hash.toLowerCase() === minedHash) : -1;
    const minedFees =
      minedTxIndex >= 0 && state.feesPerGasHistory && minedTxIndex < state.feesPerGasHistory.length
        ? state.feesPerGasHistory[minedTxIndex]
        : state.feesPerGas;

    // Record fees per gas at end state, converted from wei to gwei to match metric unit definitions
    const weiToGwei = 1e9;
    const maxPriorityFeeGwei = Number(minedFees.maxPriorityFeePerGas) / weiToGwei;
    const maxFeeGwei = Number(minedFees.maxFeePerGas) / weiToGwei;
    const blobFeeGwei = minedFees.maxFeePerBlobGas ? Number(minedFees.maxFeePerBlobGas) / weiToGwei : undefined;

    this.recordFinite(
      this.maxPriorityFeeHistogram,
      maxPriorityFeeGwei,
      attributes,
      Metrics.L1_TX_MAX_PRIORITY_FEE.name,
    );
    this.recordFinite(this.maxFeeHistogram, maxFeeGwei, attributes, Metrics.L1_TX_MAX_FEE.name);

    if (blobFeeGwei !== undefined) {
      this.recordFinite(this.blobFeeHistogram, blobFeeGwei, attributes, Metrics.L1_TX_BLOB_FEE.name);
    }

    this.logger.debug(`Recorded tx end state metrics`, {
      status: TxUtilsState[state.status],
      nonce: state.nonce,
      isCancelTx,
      isReverted,
      scope: this.scope,
      maxPriorityFeeGwei: Number.isFinite(maxPriorityFeeGwei) ? maxPriorityFeeGwei : String(maxPriorityFeeGwei),
      maxFeeGwei: Number.isFinite(maxFeeGwei) ? maxFeeGwei : String(maxFeeGwei),
      blobFeeGwei:
        blobFeeGwei === undefined ? undefined : Number.isFinite(blobFeeGwei) ? blobFeeGwei : String(blobFeeGwei),
    });
  }

  private recordFinite(
    histogram: Histogram,
    value: number,
    attributes: MetricAttributesType,
    metricName: string,
  ): void {
    if (!Number.isFinite(value)) {
      this.logger.warn(`Skipping non-finite value for L1 tx metric ${metricName}`, {
        metricName,
        value: String(value),
        scope: this.scope,
      });
      return;
    }
    histogram.record(value, attributes);
  }

  public recordDroppedTx(state: L1TxState): void {
    if (state.status !== TxUtilsState.NOT_MINED) {
      this.logger.warn(
        `Attempted to record dropped tx metrics for a tx not in NOT_MINED state (state: ${TxUtilsState[state.status]})`,
        { scope: this.scope, nonce: state.nonce },
      );
      return;
    }

    const attributes = { [Attributes.L1_TX_SCOPE]: this.scope };
    this.txNotMinedCount.add(1, attributes);

    this.logger.debug(`Recorded tx dropped metrics`, {
      status: TxUtilsState[state.status],
      nonce: state.nonce,
      scope: this.scope,
    });
  }
}
