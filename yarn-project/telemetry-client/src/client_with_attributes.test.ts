import { jest } from '@jest/globals';

import { OK, SOURCE, STATUS } from './attributes.js';
import { TelemetryClientWithAttributes } from './client_with_attributes.js';
import { InMemoryMetrics } from './test/index.js';

describe('TelemetryClientWithAttributes', () => {
  let exported: InMemoryMetrics;

  const define = (name: string) => ({ name, description: name });

  beforeEach(() => {
    exported = new InMemoryMetrics();
  });

  afterEach(async () => {
    await exported.stop();
  });

  it('adds its attributes to the metrics of every type', async () => {
    const meter = new TelemetryClientWithAttributes(exported, { [SOURCE]: 'a' }).getMeter('test');
    meter.createGauge(define('gauge')).record(1);
    meter.createHistogram(define('histogram')).record(1, { [OK]: true });
    meter.createUpDownCounter(define('counter')).add(1, { [OK]: true });
    meter.createObservableGauge(define('observed')).addCallback(result => result.observe(2, { [OK]: false }));
    meter.createObservableUpDownCounter(define('observed_counter')).addCallback(result => result.observe(3));
    const [first, second] = [meter.createObservableGauge(define('first')), meter.createObservableGauge(define('2nd'))];
    meter.addBatchObservableCallback(
      result => {
        result.observe(first, 4, { [STATUS]: 'x' });
        result.observe(second, 5);
      },
      [first, second],
    );

    const metrics = await exported.collect();
    const getAttributes = (name: string) => metrics[name].map(({ attributes }) => attributes);
    expect(getAttributes('gauge')).toEqual([{ [SOURCE]: 'a' }]);
    expect(getAttributes('histogram')).toEqual([{ [SOURCE]: 'a', [OK]: true }]);
    expect(getAttributes('counter')).toEqual([{ [SOURCE]: 'a', [OK]: true }]);
    expect(metrics.observed).toEqual([{ value: 2, attributes: { [SOURCE]: 'a', [OK]: false } }]);
    expect(metrics['observed_counter']).toEqual([{ value: 3, attributes: { [SOURCE]: 'a' } }]);
    expect(metrics.first).toEqual([{ value: 4, attributes: { [SOURCE]: 'a', [STATUS]: 'x' } }]);
    expect(metrics['2nd']).toEqual([{ value: 5, attributes: { [SOURCE]: 'a' } }]);
  });

  it('stops observing what is removed', async () => {
    const meter = new TelemetryClientWithAttributes(exported, { [SOURCE]: 'a' }).getMeter('test');
    const [single, batched] = [
      meter.createObservableGauge(define('single')),
      meter.createObservableGauge(define('batched')),
    ];
    const observe = jest.fn<() => void>();
    meter.addBatchObservableCallback(observe, [batched]);
    single.addCallback(observe);
    meter.removeBatchObservableCallback(observe, [batched]);
    single.removeCallback(observe);
    await exported.collect();
    expect(observe).not.toHaveBeenCalled();
  });
});
