import { type L1TxState, TxUtilsState } from '@aztec-labs/ethereum/l1-tx-utils';
import { type Histogram, type Meter, Metrics, type UpDownCounter } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import type { Hex, TransactionReceipt } from 'viem';

import { L1TxMetrics } from './l1_tx_metrics.js';

function makeState(overrides: Partial<L1TxState> = {}): L1TxState {
  const txHash = '0x0000000000000000000000000000000000000000000000000000000000000001' as Hex;
  const feesPerGas = {
    maxFeePerGas: 10_000_000_000n,
    maxPriorityFeePerGas: 2_000_000_000n,
    maxFeePerBlobGas: 18_000_000_000n,
  };
  return {
    id: 1,
    txHashes: [txHash],
    cancelTxHashes: [],
    gasLimit: 200_000n,
    feesPerGas,
    feesPerGasHistory: [feesPerGas],
    txConfigOverrides: {},
    request: { to: '0x1234567890123456789012345678901234567890' },
    status: TxUtilsState.MINED,
    nonce: 1900,
    sentAtL1Ts: new Date(1_000_000),
    lastSentAtL1Ts: new Date(1_000_000),
    receipt: { transactionHash: txHash, status: 'success' } as TransactionReceipt,
    blobInputs: undefined,
    ...overrides,
  };
}

describe('L1TxMetrics', () => {
  it('skips non-finite fee values even on an unguarded meter and keeps OTLP JSON valid', async () => {
    const recorded = new Map<string, number[]>();
    const rawMeter: Meter = {
      createHistogram: def => {
        const values: number[] = [];
        recorded.set(def.name, values);
        return { record: (v: number) => values.push(v) } as Histogram;
      },
      createUpDownCounter: () => ({ add: () => {} }) as UpDownCounter,
      createGauge: () => ({ record: () => {} }) as any,
      createObservableGauge: () => ({ addCallback: () => {}, removeCallback: () => {} }) as any,
      createObservableUpDownCounter: () => ({ addCallback: () => {}, removeCallback: () => {} }) as any,
      addBatchObservableCallback: () => {},
      removeBatchObservableCallback: () => {},
    };

    const rawMetrics = new L1TxMetrics(rawMeter, 'sequencer');
    const hugeBlobState = makeState({
      feesPerGas: {
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 10_000_000_000n,
        maxFeePerBlobGas: 10n ** 400n,
      },
      feesPerGasHistory: undefined,
    });

    rawMetrics.recordMinedTx(hugeBlobState, new Date(1_012_000));

    expect(recorded.get(Metrics.L1_TX_BLOB_FEE.name)).toEqual([]);
    expect(recorded.get(Metrics.L1_TX_MAX_FEE.name)).toEqual([10]);
    expect(recorded.get(Metrics.L1_TX_MAX_PRIORITY_FEE.name)).toEqual([10]);

    const inMemory = new InMemoryMetrics();
    try {
      const otelMetrics = new L1TxMetrics(inMemory.getMeter('l1-tx-metrics'), 'sequencer');
      otelMetrics.recordMinedTx(makeState(), new Date(1_012_000));
      otelMetrics.recordMinedTx(hugeBlobState, new Date(1_024_000));

      const exported = await inMemory.collect();
      const blobPoints = exported[Metrics.L1_TX_BLOB_FEE.name];
      expect(blobPoints).toHaveLength(1);
      expect(JSON.stringify(exported)).not.toContain('null');
    } finally {
      await inMemory.stop();
    }
  });

  it('records the fees of the tx hash that actually mined instead of a later speed-up or cancellation', async () => {
    const inMemory = new InMemoryMetrics();
    try {
      const metrics = new L1TxMetrics(inMemory.getMeter('l1-tx-metrics'), 'sequencer');
      const initialHash = '0x000000000000000000000000000000000000000000000000000000000000000a' as Hex;
      const speedUpHash = '0x000000000000000000000000000000000000000000000000000000000000000b' as Hex;
      const initialFees = {
        maxFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 2_000_000_000n,
        maxFeePerBlobGas: 18_000_000_000n,
      };
      const laterFees = {
        maxFeePerGas: 50_000_000_000n,
        maxPriorityFeePerGas: 20_000_000_000n,
        maxFeePerBlobGas: 200_000_000_000n,
      };

      metrics.recordMinedTx(
        makeState({
          txHashes: [initialHash, speedUpHash],
          feesPerGas: laterFees,
          feesPerGasHistory: [initialFees, laterFees],
          receipt: { transactionHash: initialHash.toUpperCase() as Hex, status: 'success' } as TransactionReceipt,
        }),
        new Date(1_012_000),
      );

      const exported = await inMemory.collect();
      const maxFee = exported[Metrics.L1_TX_MAX_FEE.name][0].value as { sum: number };
      const maxPriority = exported[Metrics.L1_TX_MAX_PRIORITY_FEE.name][0].value as { sum: number };
      const blobFee = exported[Metrics.L1_TX_BLOB_FEE.name][0].value as { sum: number };

      expect(maxFee.sum).toBe(10);
      expect(maxPriority.sum).toBe(2);
      expect(blobFee.sum).toBe(18);
    } finally {
      await inMemory.stop();
    }
  });
});
