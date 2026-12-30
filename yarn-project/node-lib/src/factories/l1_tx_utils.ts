import type { BlobKzgInstance } from '@aztec-labs/blob-lib/types';
import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import { createDelayer, createL1TxUtils as createL1TxUtilsBase } from '@aztec-labs/ethereum/l1-tx-utils';
import type { IL1TxObserver, L1TxUtils, L1TxUtilsConfig } from '@aztec-labs/ethereum/l1-tx-utils';
import { createForwarderL1TxUtils as createForwarderL1TxUtilsBase } from '@aztec-labs/ethereum/l1-tx-utils-with-blobs';
import { PublisherFunder, type PublisherFundingAmounts } from '@aztec-labs/ethereum/publisher-funder';
import type { Publisher } from '@aztec-labs/ethereum/publisher-manager';
import type { ExtendedViemWalletClient, ViemClient } from '@aztec-labs/ethereum/types';
import { omit } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { createStore } from '@aztec-labs/kv-store/lmdb-v2';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import type { TelemetryClient } from '@aztec-labs/telemetry-client';

import type { L1TxScope } from '../metrics/l1_tx_metrics.js';
import { L1TxMetrics } from '../metrics/l1_tx_metrics.js';
import { PublisherFunderMetrics } from '../metrics/publisher_funder_metrics.js';
import { L1TxStore } from '../stores/l1_tx_store.js';

const L1_TX_STORE_NAME = 'l1-tx-utils';
const RELAYER_L1_TX_STORE_NAME = 'relayer-l1-tx-utils';

async function openL1TxStore(name: string, config: DataStoreConfig, logger: Logger): Promise<L1TxStore> {
  // Note that we do NOT bind them to the rollup address, since we still need to
  // monitor and cancel txs for previous rollups to free up our nonces.
  const noRollupConfig = omit(config, 'rollupAddress');
  const kvStore = await createStore(name, L1TxStore.SCHEMA_VERSION, noRollupConfig, logger.getBindings());
  return new L1TxStore(kvStore, logger);
}

/**
 * Opens the store for the transactions of the relayer. It has its own, since it opens and closes it on its own schedule,
 * and the same LMDB database must not be opened twice in a process.
 */
export function createRelayerL1TxStore(config: DataStoreConfig, logger: Logger): Promise<L1TxStore> {
  return openL1TxStore(RELAYER_L1_TX_STORE_NAME, config, logger);
}

/**
 * Creates shared dependencies (logger, store, metrics, delayer) for L1TxUtils instances.
 * When enableDelayer is set in config, a single shared delayer is created and passed to all instances.
 */
async function createSharedDeps(
  config: DataStoreConfig & Partial<L1TxUtilsConfig> & { scope?: L1TxScope },
  deps: {
    telemetry: TelemetryClient;
    logger?: ReturnType<typeof createLogger>;
    dateProvider: DateProvider;
    observer?: IL1TxObserver;
  },
) {
  const logger = deps.logger ?? createLogger('l1-tx-utils');

  const store = await openL1TxStore(L1_TX_STORE_NAME, config, logger);

  const meter = deps.telemetry.getMeter('L1TxUtils');
  const metrics = new L1TxMetrics(meter, config.scope ?? 'other', logger);

  // Create a single shared delayer for all L1TxUtils instances in this group
  const delayer =
    config.enableDelayer && config.ethereumSlotDuration !== undefined
      ? createDelayer(deps.dateProvider, { ethereumSlotDuration: config.ethereumSlotDuration }, logger.getBindings())
      : undefined;

  return { logger, store, metrics, dateProvider: deps.dateProvider, delayer, observer: deps.observer };
}

/**
 * Creates L1TxUtils from multiple Viem wallet clients, sharing store, metrics, and delayer.
 * When kzg is provided in deps, blob support is enabled.
 */
export async function createL1TxUtilsFromWallets(
  clients: ExtendedViemWalletClient[],
  config: DataStoreConfig & Partial<L1TxUtilsConfig> & { debugMaxGasLimit?: boolean; scope?: L1TxScope },
  deps: {
    telemetry: TelemetryClient;
    logger?: ReturnType<typeof createLogger>;
    dateProvider: DateProvider;
    observer?: IL1TxObserver;
    kzg?: BlobKzgInstance;
  },
) {
  const sharedDeps = await createSharedDeps(config, deps);

  return clients.map(client => createL1TxUtilsBase(client, { ...sharedDeps, kzg: deps.kzg }, config));
}

/**
 * Creates L1TxUtils from multiple EthSigners, sharing store, metrics, and delayer.
 * When kzg is provided in deps, blob support is enabled.
 * Deduplicates signers by address to avoid creating multiple instances for the same publisher.
 */
export async function createL1TxUtilsFromSigners(
  client: ViemClient,
  signers: EthSigner[],
  config: DataStoreConfig & Partial<L1TxUtilsConfig> & { debugMaxGasLimit?: boolean; scope?: L1TxScope },
  deps: {
    telemetry: TelemetryClient;
    logger?: ReturnType<typeof createLogger>;
    dateProvider: DateProvider;
    observer?: IL1TxObserver;
    kzg?: BlobKzgInstance;
  },
) {
  const sharedDeps = await createSharedDeps(config, deps);

  // Deduplicate signers by address to avoid creating multiple L1TxUtils instances
  // for the same publisher address (e.g., when multiple attesters share the same publisher key)
  const signersByAddress = new Map<string, EthSigner>();
  for (const signer of signers) {
    const addressKey = signer.address.toString().toLowerCase();
    if (!signersByAddress.has(addressKey)) {
      signersByAddress.set(addressKey, signer);
    }
  }

  const uniqueSigners = Array.from(signersByAddress.values());

  if (uniqueSigners.length < signers.length) {
    sharedDeps.logger.info(
      `Deduplicated ${signers.length} signers to ${uniqueSigners.length} unique publisher addresses`,
    );
  }

  return uniqueSigners.map(signer => createL1TxUtilsBase({ client, signer }, { ...sharedDeps, kzg: deps.kzg }, config));
}

/**
 * Creates ForwarderL1TxUtils from multiple Viem wallet clients, sharing store, metrics, and delayer.
 * Wraps all transactions through a forwarder contract for testing purposes.
 * When kzg is provided in deps, blob support is enabled.
 */
export async function createForwarderL1TxUtilsFromWallets(
  clients: ExtendedViemWalletClient[],
  forwarderAddress: EthAddress,
  config: DataStoreConfig & Partial<L1TxUtilsConfig> & { debugMaxGasLimit?: boolean; scope?: L1TxScope },
  deps: {
    telemetry: TelemetryClient;
    logger?: ReturnType<typeof createLogger>;
    dateProvider: DateProvider;
    observer?: IL1TxObserver;
    kzg?: BlobKzgInstance;
  },
) {
  const sharedDeps = await createSharedDeps(config, deps);

  return clients.map(client =>
    createForwarderL1TxUtilsBase(client, forwarderAddress, { ...sharedDeps, kzg: deps.kzg }, config),
  );
}

/**
 * Creates ForwarderL1TxUtils from multiple EthSigners, sharing store, metrics, and delayer.
 * Wraps all transactions through a forwarder contract for testing purposes.
 * When kzg is provided in deps, blob support is enabled.
 */
export async function createForwarderL1TxUtilsFromSigners(
  client: ViemClient,
  signers: EthSigner[],
  forwarderAddress: EthAddress,
  config: DataStoreConfig & Partial<L1TxUtilsConfig> & { debugMaxGasLimit?: boolean; scope?: L1TxScope },
  deps: {
    telemetry: TelemetryClient;
    logger?: ReturnType<typeof createLogger>;
    dateProvider: DateProvider;
    observer?: IL1TxObserver;
    kzg?: BlobKzgInstance;
  },
) {
  const sharedDeps = await createSharedDeps(config, deps);

  // Deduplicate signers by address to avoid creating multiple ForwarderL1TxUtils instances
  // for the same publisher address (e.g., when multiple attesters share the same publisher key).
  // Two instances for one account keep independent nonce counts and can collide, dropping a tx.
  const signersByAddress = new Map<string, EthSigner>();
  for (const signer of signers) {
    const addressKey = signer.address.toString().toLowerCase();
    if (!signersByAddress.has(addressKey)) {
      signersByAddress.set(addressKey, signer);
    }
  }

  const uniqueSigners = Array.from(signersByAddress.values());

  if (uniqueSigners.length < signers.length) {
    sharedDeps.logger.info(
      `Deduplicated ${signers.length} signers to ${uniqueSigners.length} unique publisher addresses`,
    );
  }

  return uniqueSigners.map(signer =>
    createForwarderL1TxUtilsBase({ client, signer }, forwarderAddress, { ...sharedDeps, kzg: deps.kzg }, config),
  );
}

type PublisherAccount = { readonly signer: EthSigner; readonly funder?: { readonly signer: EthSigner } };

type RolePublishers<T> = {
  validators: T[];
  prover?: { id?: EthAddress; publishers: T[] };
};

/** Options passed to a custom sender factory inside {@link createNodePublishers}. */
export type CreateNodeSenderOpts = {
  readonly role: 'sequencer' | 'prover' | 'funder';
  readonly scope: L1TxScope;
  readonly forwarderAddress?: EthAddress;
  readonly kzg?: BlobKzgInstance;
};

/** Dependencies for {@link createNodePublishers}. */
export type CreateNodePublishersDeps = {
  telemetry: TelemetryClient;
  dateProvider: DateProvider;
  logger?: Logger;
  kzg?: BlobKzgInstance;
  /** Test-only injected L1TxUtils instance for the prover role. */
  proverL1TxUtils?: L1TxUtils;
  observer?: IL1TxObserver;
  funding?: PublisherFundingAmounts;
  /** Optional sender constructor override for unit tests. */
  createSender?: (signer: EthSigner, opts: CreateNodeSenderOpts) => Promise<L1TxUtils> | L1TxUtils;
};

/** Build all enabled roles together so that each L1 address has one nonce tracker and monitor. */
export async function createNodePublishers(
  client: ViemClient,
  accounts: RolePublishers<PublisherAccount> & { relayer?: { publishers: PublisherAccount[] } },
  config: DataStoreConfig &
    Partial<L1TxUtilsConfig> & {
      debugMaxGasLimit?: boolean;
      sequencerPublisherForwarderAddress?: EthAddress;
    },
  deps: CreateNodePublishersDeps,
): Promise<RolePublishers<Publisher> & { funders: PublisherFunder[]; relayerFunder?: PublisherFunder }> {
  const logger = deps.logger ?? createLogger('publisher:manager');
  const { validators, prover } = accounts;
  // The relayer owns its transaction store and senders. Its publishers all declare the same file-level payer.
  const relayerPayer = accounts.relayer?.publishers[0]?.funder?.signer;
  const proverAccounts = prover?.publishers ?? [];
  const injected = deps.proverL1TxUtils;
  if (
    injected &&
    (proverAccounts.length !== 1 || !injected.getSenderAddress().equals(proverAccounts[0].signer.address))
  ) {
    throw new Error('The injected prover client must match its configured publisher');
  }
  if (!validators.length && !proverAccounts.length && !relayerPayer) {
    return { validators: [], prover: prover && { id: prover.id, publishers: [] }, funders: [] };
  }

  const primaryScope = validators.length ? 'sequencer' : proverAccounts.length ? 'prover' : 'funder';
  const common = deps.createSender ? undefined : await createSharedDeps({ ...config, scope: primaryScope }, deps);
  const byScope = new Map<L1TxScope, L1TxMetrics>();
  const buildSender = (signer: EthSigner, opts: CreateNodeSenderOpts) => {
    if (deps.createSender) {
      return deps.createSender(signer, opts);
    }
    let metrics = opts.scope === primaryScope ? common!.metrics : byScope.get(opts.scope);
    if (!metrics) {
      metrics = new L1TxMetrics(deps.telemetry.getMeter('L1TxUtils'), opts.scope, logger);
      byScope.set(opts.scope, metrics);
    }
    const senderDeps = {
      ...common!,
      metrics,
      observer: opts.role === 'funder' ? undefined : deps.observer,
      logger: logger.createChild(`l1-tx-utils:${opts.role}`),
      kzg: opts.kzg,
    };
    return opts.forwarderAddress
      ? createForwarderL1TxUtilsBase({ client, signer }, opts.forwarderAddress, senderDeps, config)
      : createL1TxUtilsBase({ client, signer }, senderDeps, config);
  };

  // Keystore resolution provides one signer per address and disjoint publisher sets.
  const funders = new Map<EthSigner, PublisherFunder>();
  const getFunder = async (payer: EthSigner) => {
    let funder = funders.get(payer);
    if (!funder) {
      const sender = await buildSender(payer, { role: 'funder', scope: 'funder' });
      funder = new PublisherFunder(sender, deps.funding, {
        bindings: logger.getBindings(),
        metrics: new PublisherFunderMetrics(deps.telemetry),
        dateProvider: deps.dateProvider,
      });
      funders.set(payer, funder);
    }
    return funder;
  };
  const bind = async (entries: PublisherAccount[], scope: 'sequencer' | 'prover') => {
    const result: Publisher[] = [];
    for (const account of entries) {
      const sender =
        scope === 'sequencer'
          ? await buildSender(account.signer, {
              role: scope,
              scope,
              kzg: deps.kzg,
              forwarderAddress: config.sequencerPublisherForwarderAddress,
            })
          : (injected ?? (await buildSender(account.signer, { role: scope, scope })));
      const payer = account.funder?.signer;
      result.push({ sender, funder: payer && (await getFunder(payer)) });
    }
    return result;
  };
  return {
    validators: await bind(validators, 'sequencer'),
    prover: prover && { id: prover.id, publishers: await bind(prover.publishers, 'prover') },
    relayerFunder: relayerPayer && (await getFunder(relayerPayer)),
    funders: [...funders.values()],
  };
}
