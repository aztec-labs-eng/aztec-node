import type { PublisherFundingAmounts } from '@aztec-labs/ethereum/publisher-funder';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import type { Logger } from '@aztec-labs/foundation/log';
import { RelayerConfigError } from '@aztec-labs/relayer';

import type { AztecNodeConfig } from './aztec-node/config.js';

type PublisherFundingConfig = Pick<
  AztecNodeConfig,
  'publisherFundingThreshold' | 'publisherFundingAmount' | 'disableValidator' | 'enableProverNode'
>;

/** Check the node-wide top-up amounts independently of each publisher's optional payer. */
export function resolvePublisherFunding(
  config: PublisherFundingConfig,
  { hasRelayer, log }: { hasRelayer: boolean; log: Logger },
): PublisherFundingAmounts | undefined {
  if (config.disableValidator && !config.enableProverNode && !hasRelayer) {
    return undefined;
  }
  try {
    return getAmounts(config);
  } catch (err) {
    const reason = describeErrorWithoutUrls(err);
    if (hasRelayer) {
      throw new RelayerConfigError(reason, { cause: err });
    }
    log.error(`The node does not top up its publishers: ${reason}`);
    return undefined;
  }
}

function getAmounts({
  publisherFundingThreshold: threshold,
  publisherFundingAmount: amount,
}: PublisherFundingConfig): PublisherFundingAmounts | undefined {
  for (const [setting, value] of [
    ['PUBLISHER_FUNDING_THRESHOLD', threshold],
    ['PUBLISHER_FUNDING_AMOUNT', amount],
  ] as const) {
    if (value !== undefined && value <= 0n) {
      throw new Error(`${setting} has to be more than 0.`);
    }
  }
  if (threshold === undefined && amount === undefined) {
    return undefined;
  }
  if (threshold === undefined || amount === undefined) {
    const [present, missing] =
      threshold === undefined
        ? ['PUBLISHER_FUNDING_AMOUNT', 'PUBLISHER_FUNDING_THRESHOLD']
        : ['PUBLISHER_FUNDING_THRESHOLD', 'PUBLISHER_FUNDING_AMOUNT'];
    throw new Error(`${present} also needs ${missing}. Set both, or none to have no top-ups.`);
  }
  return { threshold, amount };
}
