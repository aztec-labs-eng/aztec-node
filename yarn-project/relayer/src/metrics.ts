import { type RelayerState, RelayerStates } from '@aztec-labs/stdlib/interfaces/server';
import { Attributes, Metrics, type ObservableResult, type TelemetryClient } from '@aztec-labs/telemetry-client';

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
