import {
  type IPublisherFunderMetrics,
  PUBLISHER_FUNDING_STATUSES,
  type PublisherFundingStatus,
} from '@aztec-labs/ethereum/publisher-funder';
import {
  Attributes,
  Metrics,
  type TelemetryClient,
  type UpDownCounter,
  createUpDownCounterWithDefault,
} from '@aztec-labs/telemetry-client';

/** Telemetry of the top-ups of the publishers of a node. */
export class PublisherFunderMetrics implements IPublisherFunderMetrics {
  private readonly fundingCount: UpDownCounter;

  constructor(client: TelemetryClient) {
    this.fundingCount = createUpDownCounterWithDefault(
      client.getMeter('PublisherFunder'),
      Metrics.L1_PUBLISHER_FUNDING_COUNT,
      { [Attributes.STATUS]: [...PUBLISHER_FUNDING_STATUSES] },
    );
  }

  public recordFunding(status: PublisherFundingStatus): void {
    this.fundingCount.add(1, { [Attributes.STATUS]: status });
  }
}
