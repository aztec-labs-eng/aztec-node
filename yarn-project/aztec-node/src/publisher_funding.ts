import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import { PublisherFunder, type PublisherFundingAmounts } from '@aztec-labs/ethereum/publisher-funder';
import type { ViemClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import type { Logger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { KeystoreManager } from '@aztec-labs/node-keystore';
import { createL1TxUtilsFromSigners } from '@aztec-labs/node-lib/factories';
import { PublisherFunderMetrics } from '@aztec-labs/node-lib/metrics';
import { RelayerConfigError } from '@aztec-labs/relayer';
import type { TelemetryClient } from '@aztec-labs/telemetry-client';

import type { AztecNodeConfig } from './aztec-node/config.js';

type PublisherFundingConfig = Pick<
  AztecNodeConfig,
  'publisherFundingThreshold' | 'publisherFundingAmount' | 'disableValidator' | 'enableProverNode'
>;

/** The funding account of a node, and what it tops up its publishers with. Without amounts, it sends nothing. */
export type PublisherFunding = { signer: EthSigner; amounts?: PublisherFundingAmounts };

/**
 * Checks how to top up the publishers of all the roles of a node. Returns undefined if there is no funding account, or if
 * the node cannot use it.
 * @param opts.hasRelayer - Whether the node has a relayer. Then it does not start with settings that are wrong. Without
 * one, those are logged and turn the top-ups off.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolvePublisherFunding(
  config: PublisherFundingConfig,
  keyStoreManager: KeystoreManager | undefined,
  { hasRelayer, log }: { hasRelayer: boolean; log: Logger },
): PublisherFunding | undefined {
  if (config.disableValidator && !config.enableProverNode && !hasRelayer) {
    return undefined;
  }
  try {
    const signer = createFundingSigner(keyStoreManager);
    if (signer) {
      checkFunderIsDedicated(signer, keyStoreManager!);
    }
    const amounts = getAmounts(config);
    if (amounts && !signer) {
      throw new Error(
        "PUBLISHER_FUNDING_THRESHOLD and PUBLISHER_FUNDING_AMOUNT need a 'fundingAccount' in a keystore in " +
          'KEY_STORE_DIRECTORY.',
      );
    }
    return signer && { signer, amounts };
  } catch (err) {
    const reason = describeErrorWithoutUrls(err);
    if (hasRelayer) {
      throw new RelayerConfigError(reason, { cause: err });
    }
    log.error(`The node does not top up its publishers: ${reason}`);
    return undefined;
  }
}

/** Creates the only sender of the funding account, for all the roles of the node. Does not start it. */
export async function createPublisherFunder(
  client: ViemClient,
  { signer, amounts }: PublisherFunding,
  config: Omit<Parameters<typeof createL1TxUtilsFromSigners>[2], 'scope'>,
  { telemetry, dateProvider, log }: { telemetry: TelemetryClient; dateProvider: DateProvider; log: Logger },
): Promise<PublisherFunder> {
  const [l1TxUtils] = await createL1TxUtilsFromSigners(
    client,
    [signer],
    { ...config, scope: 'funder' },
    { telemetry, logger: log.createChild('l1-tx-utils:funder'), dateProvider },
  );
  return new PublisherFunder(l1TxUtils, amounts, {
    bindings: log.getBindings(),
    metrics: new PublisherFunderMetrics(telemetry),
    dateProvider,
  });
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

function createFundingSigner(keyStoreManager: KeystoreManager | undefined): EthSigner | undefined {
  try {
    return keyStoreManager?.createFundingSigner();
  } catch (err) {
    throw new Error(`cannot load 'fundingAccount' from the keystore: ${describeErrorWithoutUrls(err)}`, { cause: err });
  }
}

function checkFunderIsDedicated({ address }: EthSigner, keyStoreManager: KeystoreManager): void {
  const roles = [
    { role: 'a validator', signers: keyStoreManager.createAllValidatorPublisherSigners() },
    { role: 'the prover', signers: keyStoreManager.createProverSigners()?.signers ?? [] },
    { role: 'the relayer', signers: keyStoreManager.createRelayerSigners()?.signers ?? [] },
  ];
  const user = roles.find(({ signers }) => signers.some(signer => signer.address.equals(address)));
  if (user) {
    throw new Error(
      `the 'fundingAccount' ${address} in the keystore is also a publisher of ${user.role}. Give it an account of its own.`,
    );
  }
}
