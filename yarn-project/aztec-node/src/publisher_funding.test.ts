import { createLogger } from '@aztec-labs/foundation/log';
import { RelayerConfigError } from '@aztec-labs/relayer';

import { resolvePublisherFunding } from './publisher_funding.js';

describe('resolvePublisherFunding', () => {
  const log = createLogger('aztec-node:test:publisher-funding');
  const amounts = { publisherFundingThreshold: 1n, publisherFundingAmount: 2n };
  const roles = { disableValidator: true, enableProverNode: true };

  it.each([true, false])('applies the node-wide threshold and amount with a relayer: %s', hasRelayer => {
    expect(resolvePublisherFunding({ ...roles, ...amounts }, { hasRelayer, log })).toEqual({
      threshold: 1n,
      amount: 2n,
    });
    expect(resolvePublisherFunding(roles, { hasRelayer, log })).toBeUndefined();
  });

  it.each([
    { publisherFundingThreshold: 1n },
    { publisherFundingAmount: 1n },
    { ...amounts, publisherFundingThreshold: 0n },
    { ...amounts, publisherFundingAmount: -1n },
  ])('rejects invalid amounts with a relayer, and disables top-ups otherwise (%#)', config => {
    expect(() => resolvePublisherFunding({ ...roles, ...config }, { hasRelayer: true, log })).toThrow(
      RelayerConfigError,
    );
    expect(resolvePublisherFunding({ ...roles, ...config }, { hasRelayer: false, log })).toBeUndefined();
  });
});
