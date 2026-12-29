import type { BatchObservableCallback, Context, Observable, ObservableCallback } from '@opentelemetry/api';

import type { MetricDefinition } from './metrics.js';
import type {
  AttributesType,
  Gauge,
  Histogram,
  Meter,
  MetricAttributesType,
  ObservableGauge,
  ObservableUpDownCounter,
  TelemetryClient,
  Tracer,
  UpDownCounter,
} from './telemetry.js';

/** A client whose metrics all have some attributes, whoever records them. An attribute of a data point has priority. */
export class TelemetryClientWithAttributes implements TelemetryClient {
  constructor(
    private readonly client: TelemetryClient,
    private readonly attributes: MetricAttributesType,
  ) {}

  public getMeter(name: string): Meter {
    return new MeterWithAttributes(this.client.getMeter(name), this.attributes);
  }

  public getTracer(name: string): Tracer {
    return this.client.getTracer(name);
  }

  public isEnabled(): boolean {
    return this.client.isEnabled();
  }

  public stop(): Promise<void> {
    return this.client.stop();
  }

  public flush(): Promise<void> {
    return this.client.flush();
  }

  public setExportedPublicTelemetry(prefixes: string[]): void {
    this.client.setExportedPublicTelemetry(prefixes);
  }

  public setPublicTelemetryCollectFrom(roles: string[]): void {
    this.client.setPublicTelemetryCollectFrom(roles);
  }

  public getTraceContext(): string | undefined {
    return this.client.getTraceContext();
  }

  public extractPropagatedContext(traceContext: string): Context | undefined {
    return this.client.extractPropagatedContext(traceContext);
  }
}

class MeterWithAttributes implements Meter {
  /** What the inner meter knows each observable as. */
  private readonly observables = new WeakMap<Observable<any>, Observable<any>>();
  private readonly batchCallbacks = new WeakMap<
    BatchObservableCallback<AttributesType>,
    BatchObservableCallback<AttributesType>
  >();

  constructor(
    private readonly meter: Meter,
    private readonly attributes: MetricAttributesType,
  ) {}

  public createGauge(metric: MetricDefinition): Gauge {
    const gauge = this.meter.createGauge(metric);
    return { record: (value, attributes, context) => gauge.record(value, this.extend(attributes), context) };
  }

  public createHistogram(metric: MetricDefinition, extraOptions?: Parameters<Meter['createHistogram']>[1]): Histogram {
    const histogram = this.meter.createHistogram(metric, extraOptions);
    return { record: (value, attributes, context) => histogram.record(value, this.extend(attributes), context) };
  }

  public createUpDownCounter(metric: MetricDefinition): UpDownCounter {
    const counter = this.meter.createUpDownCounter(metric);
    return { add: (value, attributes, context) => counter.add(value, this.extend(attributes), context) };
  }

  public createObservableGauge(metric: MetricDefinition): ObservableGauge {
    return this.wrapObservable(this.meter.createObservableGauge(metric));
  }

  public createObservableUpDownCounter(metric: MetricDefinition): ObservableUpDownCounter {
    return this.wrapObservable(this.meter.createObservableUpDownCounter(metric));
  }

  public addBatchObservableCallback(
    callback: BatchObservableCallback<AttributesType>,
    observables: Observable<AttributesType>[],
  ): void {
    let wrapped = this.batchCallbacks.get(callback);
    if (!wrapped) {
      wrapped = result =>
        callback({
          observe: (observable, value, attributes) =>
            result.observe(this.unwrap(observable), value, this.extend(attributes)),
        });
      this.batchCallbacks.set(callback, wrapped);
    }
    this.meter.addBatchObservableCallback(
      wrapped,
      observables.map(observable => this.unwrap(observable)),
    );
  }

  public removeBatchObservableCallback(
    callback: BatchObservableCallback<AttributesType>,
    observables: Observable<AttributesType>[],
  ): void {
    this.meter.removeBatchObservableCallback(
      this.batchCallbacks.get(callback) ?? callback,
      observables.map(observable => this.unwrap(observable)),
    );
  }

  private wrapObservable(observable: Observable<MetricAttributesType>): Observable<MetricAttributesType> {
    const callbacks = new WeakMap<ObservableCallback<MetricAttributesType>, ObservableCallback<MetricAttributesType>>();
    const wrapped: Observable<MetricAttributesType> = {
      addCallback: callback => {
        const extended =
          callbacks.get(callback) ??
          (result => callback({ observe: (value, attributes) => result.observe(value, this.extend(attributes)) }));
        callbacks.set(callback, extended);
        observable.addCallback(extended);
      },
      removeCallback: callback => observable.removeCallback(callbacks.get(callback) ?? callback),
    };
    this.observables.set(wrapped, observable);
    return wrapped;
  }

  private unwrap(observable: Observable<any>): Observable<any> {
    return this.observables.get(observable) ?? observable;
  }

  private extend<T extends object>(attributes: T | undefined): T & MetricAttributesType {
    return { ...this.attributes, ...attributes! };
  }
}
