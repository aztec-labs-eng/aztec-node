import { createLogger } from '@aztec-labs/foundation/log';
import { jest } from '@jest/globals';
import { trace } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { Resource } from '@opentelemetry/resources';
import { LoggerProvider } from '@opentelemetry/sdk-logs';
import {
  AggregationTemporality,
  DataPointType,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';

import * as Attributes from './attributes.js';
import * as Metrics from './metrics.js';
import { OpenTelemetryClient } from './otel.js';
import { OtelFilterMetricExporter } from './otel_filter_metric_exporter.js';
import { InMemoryMetrics } from './test/in_memory_metrics.js';

describe('OpenTelemetryClient', () => {
  // The constructor is protected; the prover-node/aztec-node share a single client, which is the case we exercise.
  class TestOpenTelemetryClient extends OpenTelemetryClient {
    constructor(meterProvider: MeterProvider, loggerProvider: LoggerProvider) {
      const log = createLogger('test');
      super(Resource.empty(), meterProvider, trace.getTracerProvider(), loggerProvider, undefined, log);
    }
  }

  const makeClient = () => {
    const meterProvider = new MeterProvider();
    const loggerProvider = new LoggerProvider();
    return {
      client: new TestOpenTelemetryClient(meterProvider, loggerProvider),
      meterShutdown: jest.spyOn(meterProvider, 'shutdown'),
      meterForceFlush: jest.spyOn(meterProvider, 'forceFlush'),
      loggerShutdown: jest.spyOn(loggerProvider, 'shutdown'),
      loggerForceFlush: jest.spyOn(loggerProvider, 'forceFlush'),
    };
  };

  it('only shuts the providers down once when stop is called multiple times', async () => {
    const { client, meterShutdown, loggerShutdown } = makeClient();

    await Promise.all([client.stop(), client.stop()]);
    await client.stop();

    expect(meterShutdown).toHaveBeenCalledTimes(1);
    expect(loggerShutdown).toHaveBeenCalledTimes(1);
  });

  it('does not force flush after the client has been stopped', async () => {
    const { client, meterForceFlush, loggerForceFlush } = makeClient();

    await client.stop();
    meterForceFlush.mockClear();
    loggerForceFlush.mockClear();

    await client.flush();

    expect(meterForceFlush).not.toHaveBeenCalled();
    expect(loggerForceFlush).not.toHaveBeenCalled();
  });
});

describe('WrappedMeter non-finite guards', () => {
  let metrics: InMemoryMetrics;

  beforeEach(() => {
    metrics = new InMemoryMetrics();
  });

  afterEach(async () => {
    await metrics.stop();
  });

  it('skips non-finite values on histograms, gauges, and up-down counters without poisoning exports', async () => {
    const meter = metrics.getMeter('test-non-finite');
    const histogram = meter.createHistogram(Metrics.L1_TX_BLOB_FEE);
    const gauge = meter.createGauge(Metrics.L1_PUBLISHER_LOADED_COUNT);
    const counter = meter.createUpDownCounter(Metrics.L1_TX_MINED_COUNT);
    const attrs = { [Attributes.L1_TX_SCOPE]: 'sequencer' };

    histogram.record(12.5, attrs);
    histogram.record(Infinity, attrs);
    histogram.record(-Infinity, attrs);
    histogram.record(NaN, attrs);

    gauge.record(3, attrs);
    gauge.record(Infinity, attrs);
    gauge.record(NaN, attrs);

    counter.add(2, attrs);
    counter.add(Infinity, attrs);
    counter.add(NaN, attrs);
    counter.add(1, attrs);

    const exported = await metrics.collect();

    expect(exported[Metrics.L1_TX_BLOB_FEE.name]).toHaveLength(1);
    const histValue = exported[Metrics.L1_TX_BLOB_FEE.name][0].value as {
      count: number;
      sum: number;
      min: number;
      max: number;
    };
    expect(histValue.count).toBe(1);
    expect(histValue.sum).toBe(12.5);
    expect(histValue.min).toBe(12.5);
    expect(histValue.max).toBe(12.5);
    expect(JSON.stringify(histValue)).not.toContain('null');

    expect(exported[Metrics.L1_PUBLISHER_LOADED_COUNT.name]).toEqual([{ value: 3, attributes: attrs }]);
    expect(exported[Metrics.L1_TX_MINED_COUNT.name]).toEqual([{ value: 3, attributes: attrs }]);
  });

  it('skips non-finite values in observable and batch observable callbacks and supports removing callbacks', async () => {
    const meter = metrics.getMeter('test-observables');
    const obsGauge = meter.createObservableGauge(Metrics.L1_BLOCK_HEIGHT);
    const obsCounter = meter.createObservableUpDownCounter(Metrics.L1_TX_NOT_MINED_COUNT);
    const batchGauge = meter.createObservableGauge(Metrics.L1_GAS_PRICE_WEI);

    const goodAttrs = { [Attributes.L1_TX_SCOPE]: 'sequencer' };
    const badAttrs = { [Attributes.L1_TX_SCOPE]: 'prover' };
    let gaugeCalls = 0;
    let counterCalls = 0;
    let batchCalls = 0;

    const gaugeCb = (result: { observe: (v: number, attrs?: typeof goodAttrs) => void }) => {
      gaugeCalls++;
      result.observe(Infinity, badAttrs);
      result.observe(NaN, badAttrs);
      result.observe(100, goodAttrs);
    };
    const counterCb = (result: { observe: (v: number, attrs?: typeof goodAttrs) => void }) => {
      counterCalls++;
      result.observe(Infinity, badAttrs);
      result.observe(5, goodAttrs);
    };
    const batchCb = (result: { observe: (obs: typeof batchGauge, v: number, attrs?: typeof goodAttrs) => void }) => {
      batchCalls++;
      result.observe(batchGauge, -Infinity, badAttrs);
      result.observe(batchGauge, 42, goodAttrs);
    };

    obsGauge.addCallback(gaugeCb);
    obsCounter.addCallback(counterCb);
    meter.addBatchObservableCallback(batchCb, [batchGauge]);

    const first = await metrics.collect();
    expect(first[Metrics.L1_BLOCK_HEIGHT.name]).toEqual([{ value: 100, attributes: goodAttrs }]);
    expect(first[Metrics.L1_TX_NOT_MINED_COUNT.name]).toEqual([{ value: 5, attributes: goodAttrs }]);
    expect(first[Metrics.L1_GAS_PRICE_WEI.name]).toEqual([{ value: 42, attributes: goodAttrs }]);

    obsGauge.removeCallback(gaugeCb);
    obsCounter.removeCallback(counterCb);
    meter.removeBatchObservableCallback(batchCb, [batchGauge]);

    await metrics.collect();
    expect(gaugeCalls).toBe(1);
    expect(counterCalls).toBe(1);
    expect(batchCalls).toBe(1);
  });
});

describe('OtelFilterMetricExporter non-finite defense in depth', () => {
  it('drops histogram data points whose cumulative sum overflowed to Infinity while exporting healthy metrics', async () => {
    const exportedBatches: ResourceMetrics[] = [];
    const innerExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const capturingExporter = {
      export: (resourceMetrics: ResourceMetrics, resultCallback: (result: { code: ExportResultCode }) => void) => {
        exportedBatches.push(resourceMetrics);
        innerExporter.export(resourceMetrics, resultCallback);
      },
      forceFlush: () => innerExporter.forceFlush(),
      shutdown: () => innerExporter.shutdown(),
      selectAggregationTemporality: innerExporter.selectAggregationTemporality.bind(innerExporter),
    };

    const filterExporter = new OtelFilterMetricExporter(capturingExporter, [], 'deny');
    const reader = new PeriodicExportingMetricReader({
      exporter: filterExporter,
      exportIntervalMillis: 60 * 60 * 1000,
    });
    const provider = new MeterProvider({ readers: [reader] });

    try {
      // Bypass WrappedMeter (like HostMetrics or an internal sum overflow of finite inputs).
      const rawMeter = provider.getMeter('raw');
      const hist = rawMeter.createHistogram(Metrics.L1_TX_BLOB_FEE.name);
      hist.record(1e308, { scope: 'overflow' });
      hist.record(1e308, { scope: 'overflow' });
      hist.record(5, { scope: 'healthy' });

      const healthyCounter = rawMeter.createUpDownCounter(Metrics.L1_TX_MINED_COUNT.name);
      healthyCounter.add(1);

      await reader.forceFlush();

      expect(exportedBatches).toHaveLength(1);
      const allMetrics = exportedBatches[0].scopeMetrics.flatMap(sm => sm.metrics);
      const histMetric = allMetrics.find(m => m.descriptor.name === Metrics.L1_TX_BLOB_FEE.name);
      expect(histMetric?.dataPointType).toBe(DataPointType.HISTOGRAM);
      expect(histMetric?.dataPoints).toHaveLength(1);
      expect(histMetric?.dataPoints[0].attributes).toEqual({ scope: 'healthy' });

      const counterMetric = allMetrics.find(m => m.descriptor.name === Metrics.L1_TX_MINED_COUNT.name);
      expect(counterMetric?.dataPoints).toHaveLength(1);
      expect(JSON.stringify(exportedBatches[0])).not.toContain(':null');
    } finally {
      await provider.shutdown();
    }
  });
});
