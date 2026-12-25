import type { StoreSize } from '@aztec-labs/kv-store';
import { type RelayerState, RelayerStates } from '@aztec-labs/stdlib/interfaces/server';
import {
  Attributes,
  type BatchObservableResult,
  LmdbMetrics,
  Metrics,
  type ObservableGauge,
  type ObservableResult,
  type TelemetryClient,
  type UpDownCounter,
  createUpDownCounterWithDefault,
} from '@aztec-labs/telemetry-client';

/** Telemetry of the relayer. Reads the state when metrics are exported. */
export class RelayerMetrics {
  constructor(
    client: TelemetryClient,
    private readonly getState: () => RelayerState,
  ) {
    client.getMeter('Relayer').createObservableGauge(Metrics.RELAYER_STATE).addCallback(this.observe);
  }

  private observe = (observer: ObservableResult): void => {
    const current = this.getState();
    for (const state of RelayerStates) {
      observer.observe(state === current ? 1 : 0, { [Attributes.STATUS]: state });
    }
  };
}

/** What the store of requests takes. */
export type RequestStoreSize = { requests: number; payloadBytes: number; database: StoreSize };

/** Telemetry of the requests that the relayer finds and keeps. */
export class RequestTrackerMetrics {
  private readonly found: UpDownCounter;
  private readonly withoutPayload: UpDownCounter;
  private readonly rejected: UpDownCounter;
  private readonly storedRequests: ObservableGauge;
  private readonly storedPayloads: ObservableGauge;

  /** @param getSize - Returns undefined while the store is closed. */
  constructor(
    client: TelemetryClient,
    private readonly getSize: () => Promise<RequestStoreSize | undefined>,
  ) {
    const meter = client.getMeter('Relayer');
    this.found = createUpDownCounterWithDefault(meter, Metrics.RELAYER_REQUEST_FOUND_COUNT);
    this.withoutPayload = createUpDownCounterWithDefault(meter, Metrics.RELAYER_REQUEST_WITHOUT_PAYLOAD_COUNT, []);
    this.rejected = createUpDownCounterWithDefault(meter, Metrics.RELAYER_REQUEST_REJECTED_COUNT, []);
    this.storedRequests = meter.createObservableGauge(Metrics.RELAYER_REQUEST_STORE_COUNT);
    this.storedPayloads = meter.createObservableGauge(Metrics.RELAYER_REQUEST_STORE_PAYLOAD_SIZE);
    meter.addBatchObservableCallback(this.observeSize, [this.storedRequests, this.storedPayloads]);
    new LmdbMetrics(meter, { [Attributes.DB_DATA_TYPE]: 'relay-requests' }, async () => {
      const size = await this.getSize();
      return size?.database ?? { mappingSize: 0, physicalFileSize: 0, actualSize: 0, numItems: 0 };
    });
  }

  public recordFound(count: number): void {
    this.found.add(count);
  }

  /** @param reason - Why the relayer will not have a payload for the requests. */
  public recordWithoutPayload(reason: string, count = 1): void {
    this.withoutPayload.add(count, { [Attributes.ERROR_TYPE]: reason });
  }

  /** @param reason - Why an event of the ledger is not a request. */
  public recordRejected(reason: string): void {
    this.rejected.add(1, { [Attributes.ERROR_TYPE]: reason });
  }

  private observeSize = async (observer: BatchObservableResult): Promise<void> => {
    const size = await this.getSize();
    if (size) {
      observer.observe(this.storedRequests, size.requests);
      observer.observe(this.storedPayloads, size.payloadBytes);
    }
  };
}
