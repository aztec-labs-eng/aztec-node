import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { Timer } from '@aztec-labs/foundation/timer';
import { jest } from '@jest/globals';

import { NoopTelemetryClient } from './noop.js';
import { OtelAvgMinMax, OtelGauge, OtelHistogram } from './prom_otel_adapter.js';
import type { Histogram, Meter, ObservableGauge } from './telemetry.js';

const makeObservableGauge = (): ObservableGauge => ({ addCallback: jest.fn(), removeCallback: jest.fn() });

describe('OtelGauge', () => {
  let mockLogger: Logger;
  let mockMeter: Meter;
  let mockObservableGauge: ObservableGauge;
  let otelGauge: OtelGauge<Record<string, never>>;

  beforeEach(() => {
    mockLogger = createLogger('telemetry:test');
    jest.spyOn(mockLogger, 'error');
    mockObservableGauge = makeObservableGauge();
    mockMeter = new NoopTelemetryClient().getMeter();
    jest.spyOn(mockMeter, 'createObservableGauge').mockReturnValue(mockObservableGauge);

    otelGauge = new OtelGauge(mockLogger, mockMeter, 'test_gauge', 'Test gauge');
  });

  test('increments value without labels', () => {
    otelGauge.inc();
    expect(otelGauge['currentValue']).toBe(1);

    otelGauge.inc(5);
    expect(otelGauge['currentValue']).toBe(6);
  });

  test('sets value without labels', () => {
    otelGauge.set(10);
    expect(otelGauge['currentValue']).toBe(10);
  });

  test('decrements value without labels', () => {
    otelGauge.set(5);
    otelGauge.dec();
    expect(otelGauge['currentValue']).toBe(4);

    otelGauge.dec();
    expect(otelGauge['currentValue']).toBe(3);
  });

  test('resets value without labels', () => {
    otelGauge.set(5);
    otelGauge.reset();
    expect(otelGauge['currentValue']).toBe(0);
  });

  test('increments and sets value with labels', () => {
    const labelConfig = { region: 'us-east-1', instance: 'test-instance' };
    const otelGaugeWithLabels = new OtelGauge(
      mockLogger,
      mockMeter,
      'test_gauge_with_labels',
      'Test gauge with labels',
      ['region', 'instance'],
    );

    otelGaugeWithLabels.inc(labelConfig, 3);
    expect(otelGaugeWithLabels['labeledValues'].get(JSON.stringify(labelConfig))).toBe(3);

    otelGaugeWithLabels.set(labelConfig, 10);
    expect(otelGaugeWithLabels['labeledValues'].get(JSON.stringify(labelConfig))).toBe(10);
  });

  test('decrements value with labels', () => {
    const labelConfig = { region: 'us-east-1', instance: 'test-instance' };
    const otelGaugeWithLabels = new OtelGauge(
      mockLogger,
      mockMeter,
      'test_gauge_with_labels',
      'Test gauge with labels',
      ['region', 'instance'],
    );

    otelGaugeWithLabels.set(labelConfig, 5);
    otelGaugeWithLabels.dec(labelConfig);
    expect(otelGaugeWithLabels['labeledValues'].get(JSON.stringify(labelConfig))).toBe(4);
  });

  test('handles invalid labels with error', () => {
    const invalidLabelConfig = { invalid: 'label' };
    const otelGaugeWithLabels = new OtelGauge(
      mockLogger,
      mockMeter,
      'test_gauge_with_labels',
      'Test gauge with labels',
      ['region', 'instance'],
    );

    expect(() => otelGaugeWithLabels.inc(invalidLabelConfig, 1)).toThrow('Invalid label key: invalid');
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  test('executes addCollect functions', () => {
    const collectFn = jest.fn();
    otelGauge.addCollect(collectFn);
    otelGauge['handleObservation']({ observe: jest.fn() });

    expect(collectFn).toHaveBeenCalledWith(otelGauge);
  });

  test('parses and observes labeled values safely', () => {
    otelGauge = new OtelGauge(mockLogger, mockMeter, 'test_gauge', 'Test gauge', ['type']);

    const labelConfig = { type: 'ping' };
    const labelStr = JSON.stringify(labelConfig);
    otelGauge['labeledValues'].set(labelStr, 5);

    const mockResult = { observe: jest.fn() };
    otelGauge['handleObservation'](mockResult);

    expect(mockResult.observe).toHaveBeenCalledWith(5, labelConfig);
  });
});

describe('OtelHistogram', () => {
  let mockLogger: Logger;
  let mockMeter: Meter;
  let mockHistogram: Histogram;
  let otelHistogram: OtelHistogram<Record<string, never>>;

  beforeEach(() => {
    mockLogger = createLogger('telemetry:test');
    mockHistogram = { record: jest.fn() };
    mockMeter = new NoopTelemetryClient().getMeter();
    jest.spyOn(mockMeter, 'createHistogram').mockReturnValue(mockHistogram);

    otelHistogram = new OtelHistogram(mockLogger, mockMeter, 'test_histogram', 'Test histogram');

    jest.spyOn(Timer.prototype, 's').mockImplementation(function (this: Timer) {
      return 100;
    });
  });

  test('observes value without labels', () => {
    otelHistogram.observe(5);
    expect(mockHistogram.record).toHaveBeenCalledWith(5);
  });

  test('observes value with labels', () => {
    const labelConfig = { topic: 'tx' };
    const otelHistogramWithLabels = new OtelHistogram(
      mockLogger,
      mockMeter,
      'test_histogram_with_labels',
      'Test histogram with labels',
      [],
      ['topic'],
    );

    otelHistogramWithLabels.observe(labelConfig, 10);
    expect(mockHistogram.record).toHaveBeenCalledWith(10, labelConfig);
  });

  test('throws error for invalid labels', () => {
    const invalidLabelConfig = { invalid: 'tx' };
    const otelHistogramWithLabels = new OtelHistogram(
      mockLogger,
      mockMeter,
      'test_histogram_with_labels',
      'Test histogram with labels',
      [],
      ['topic'],
    );

    expect(() => otelHistogramWithLabels.observe(invalidLabelConfig, 5)).toThrow('Invalid label key: invalid');
  });

  test('starts timer and records duration without labels', () => {
    const timer = otelHistogram.startTimer();
    timer();

    expect(mockHistogram.record).toHaveBeenCalledWith(100);
  });

  test('starts timer and records duration with labels', () => {
    const labelConfig1 = { topic: 'tx' };
    const labelConfig2 = { topic: 'block_proposal' };
    const otelHistogramWithLabels = new OtelHistogram(
      mockLogger,
      mockMeter,
      'test_histogram_with_labels',
      'Test histogram with labels',
      [],
      ['topic'],
    );

    const timer1 = otelHistogramWithLabels.startTimer(labelConfig1);
    timer1();

    const timer2 = otelHistogramWithLabels.startTimer(labelConfig2);
    timer2();

    expect(mockHistogram.record).toHaveBeenCalledWith(100, labelConfig1);
    expect(mockHistogram.record).toHaveBeenCalledWith(100, labelConfig2);
  });
});

describe('OtelAvgMinMax', () => {
  let mockLogger: Logger;
  let mockMeter: Meter;
  let mockAvgGauge: ObservableGauge;
  let mockMinGauge: ObservableGauge;
  let mockMaxGauge: ObservableGauge;
  let otelAvgMinMax: OtelAvgMinMax<Record<string, never>>;

  beforeEach(() => {
    mockLogger = createLogger('telemetry:test');
    mockAvgGauge = makeObservableGauge();
    mockMinGauge = makeObservableGauge();
    mockMaxGauge = makeObservableGauge();
    mockMeter = new NoopTelemetryClient().getMeter();
    jest
      .spyOn(mockMeter, 'createObservableGauge')
      .mockReturnValueOnce(mockAvgGauge)
      .mockReturnValueOnce(mockMinGauge)
      .mockReturnValueOnce(mockMaxGauge);
  });

  test('creates three gauges with correct names and descriptions', () => {
    otelAvgMinMax = new OtelAvgMinMax(mockLogger, mockMeter, 'test_avgminmax', 'Test AvgMinMax');
    expect(mockMeter.createObservableGauge).toHaveBeenCalledWith({
      name: 'test_avgminmax_avg',
      description: 'Test AvgMinMax (average)',
    });
    expect(mockMeter.createObservableGauge).toHaveBeenCalledWith({
      name: 'test_avgminmax_min',
      description: 'Test AvgMinMax (minimum)',
    });
    expect(mockMeter.createObservableGauge).toHaveBeenCalledWith({
      name: 'test_avgminmax_max',
      description: 'Test AvgMinMax (maximum)',
    });
  });

  test('handles empty values array', () => {
    otelAvgMinMax = new OtelAvgMinMax(mockLogger, mockMeter, 'test_avgminmax', 'Test AvgMinMax');
    otelAvgMinMax.set([]);
    expect(otelAvgMinMax['currentValues']).toEqual([]);

    const mockResult = { observe: jest.fn() };
    otelAvgMinMax['observeAvg'](mockResult);
    expect(mockResult.observe).not.toHaveBeenCalled();
  });

  test('calculates aggregations for unlabeled values', () => {
    otelAvgMinMax = new OtelAvgMinMax(mockLogger, mockMeter, 'test_avgminmax', 'Test AvgMinMax');
    const values = [6, 1, 2];
    otelAvgMinMax.set(values);

    const mockResult = { observe: jest.fn() };

    otelAvgMinMax['observeAvg'](mockResult);
    expect(mockResult.observe).toHaveBeenCalledWith(3);

    mockResult.observe.mockClear();
    otelAvgMinMax['observeMin'](mockResult);
    expect(mockResult.observe).toHaveBeenCalledWith(1);

    mockResult.observe.mockClear();
    otelAvgMinMax['observeMax'](mockResult);
    expect(mockResult.observe).toHaveBeenCalledWith(6);
  });

  test('calculates aggregations for labeled values', () => {
    const otelAvgMinMaxWithLabels = new OtelAvgMinMax(
      mockLogger,
      mockMeter,
      'test_avgminmax_with_labels',
      'Test AvgMinMax with labels',
      ['topic'],
    );
    const labelConfig = { topic: 'tx' };

    otelAvgMinMaxWithLabels.set(labelConfig, [6, 1, 2]);

    const mockResult = { observe: jest.fn() };

    otelAvgMinMaxWithLabels['observeAvg'](mockResult);
    expect(mockResult.observe).toHaveBeenCalledWith(3, labelConfig);

    mockResult.observe.mockClear();
    otelAvgMinMaxWithLabels['observeMin'](mockResult);
    expect(mockResult.observe).toHaveBeenCalledWith(1, labelConfig);

    mockResult.observe.mockClear();
    otelAvgMinMaxWithLabels['observeMax'](mockResult);
    expect(mockResult.observe).toHaveBeenCalledWith(6, labelConfig);
  });
});
