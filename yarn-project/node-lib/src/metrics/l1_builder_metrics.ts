import type { EndpointDelivery, EndpointErrorCause, IL1BuilderMetrics } from '@aztec-labs/ethereum/private-bundles';
import {
  Attributes,
  type Meter,
  Metrics,
  type UpDownCounter,
  createUpDownCounterWithDefault,
} from '@aztec-labs/telemetry-client';

/**
 * Counts what each L1 builder answered to the bundles that it was sent, and other private endpoints to single proofs.
 */
export class L1BuilderMetrics implements IL1BuilderMetrics {
  private readonly offers: UpDownCounter;

  /** @param builderIds - The builders of the node, which start with a count of zero. */
  constructor(meter: Meter, builderIds: string[]) {
    this.offers = createUpDownCounterWithDefault(meter, Metrics.L1_BUILDER_OFFER_COUNT, {
      [Attributes.L1_BUILDER_ID]: builderIds,
      [Attributes.STATUS]: ['accepted', 'refused', 'unknown'],
    });
  }

  public recordAnswer(endpointId: string, status: EndpointDelivery['status'], cause?: EndpointErrorCause): void {
    this.offers.add(1, {
      [Attributes.L1_BUILDER_ID]: endpointId,
      [Attributes.STATUS]: status,
      ...(cause && { [Attributes.REASON]: cause }),
    });
  }
}
