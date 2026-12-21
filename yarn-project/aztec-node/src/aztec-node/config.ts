import { type ArchiverConfig, archiverConfigMappings } from '@aztec-labs/archiver/config';
import { type GenesisStateConfig, genesisStateConfigMappings } from '@aztec-labs/ethereum/config';
import { type L1RpcGraderConfig, l1RpcGraderConfigMappings } from '@aztec-labs/ethereum/l1-reader';
import { type ConfigMappingsType, booleanConfigHelper, getConfigFromMappings } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DateProvider, TestDateProvider } from '@aztec-labs/foundation/timer';
import {
  type KeyStore,
  type ValidatorKeyStore,
  ethPrivateKeySchema,
  keyStoreConfigMappings,
} from '@aztec-labs/node-keystore';
import { type SharedNodeConfig, sharedNodeConfigMappings } from '@aztec-labs/node-lib/config';
import { type P2PConfig, p2pConfigMappings } from '@aztec-labs/p2p/config';
import { type ProverClientUserConfig, proverClientConfigMappings } from '@aztec-labs/prover-client/config';
import {
  type ProverNodeConfig,
  proverNodeConfigMappings,
  specificProverNodeConfigMappings,
} from '@aztec-labs/prover-node/config';
import {
  type SequencerClientConfig,
  type SequencerTxSenderConfig,
  sequencerClientConfigMappings,
} from '@aztec-labs/sequencer-client/config';
import { slasherConfigMappings } from '@aztec-labs/slasher';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type NodeRPCConfig, nodeRpcConfigMappings } from '@aztec-labs/stdlib/config';
import type { SlasherConfig } from '@aztec-labs/stdlib/interfaces/server';
import { type DataStoreConfig, dataConfigMappings } from '@aztec-labs/stdlib/kv-store';
import { type ValidatorClientConfig, validatorClientConfigMappings } from '@aztec-labs/validator-client/config';
import {
  type WorldStateConfig,
  type WorldStateHistoryRetention,
  resolveWorldStateHistoryRetention,
  worldStateConfigMappings,
} from '@aztec-labs/world-state/config';
import { privateKeyToAddress } from 'viem/accounts';

import { type SentinelConfig, sentinelConfigMappings } from '../sentinel/config.js';

export { sequencerClientConfigMappings, type SequencerClientConfig };

/**
 * The configuration the aztec node.
 */
export type AztecNodeConfig = ArchiverConfig &
  SequencerClientConfig &
  ValidatorClientConfig &
  ProverClientUserConfig &
  WorldStateConfig &
  Pick<ProverClientUserConfig, 'bbBinaryPath' | 'bbWorkingDirectory' | 'realProofs'> &
  P2PConfig &
  DataStoreConfig &
  SentinelConfig &
  SharedNodeConfig &
  GenesisStateConfig &
  NodeRPCConfig &
  SlasherConfig &
  ProverNodeConfig &
  L1RpcGraderConfig & {
    /** Whether the validator is disabled for this node */
    disableValidator: boolean;
    /** Whether to skip waiting for the archiver to be fully synced before starting other services */
    skipArchiverInitialSync: boolean;
    /** A flag to force verification of tx Chonk proofs. Only used for testnet */
    debugForceTxProofVerification: boolean;
    /** Whether to enable the prover node as a subsystem. */
    enableProverNode: boolean;
    /** Whether to run the slashing watchers to collect offenses even if not a validator. */
    enableOffenseCollection: boolean;
    /**
     * Test-only: use the deterministic AutomineSequencer instead of the production Sequencer.
     * Requires `aztecTargetCommitteeSize === 0` on the deployed rollup and anvil-backed L1.
     * See `AUTOMINE_E2E_OPTS` in `end-to-end/src/fixtures/fixtures.ts`.
     */
    useAutomineSequencer?: boolean;
    /**
     * Test-only: have the AutomineSequencer automatically prove epochs (write epoch out hashes into
     * the L1 Outbox and advance the proven tip) as checkpoints land, replacing the standalone
     * `EpochTestSettler`. A time warp then also proves the checkpoints to date and makes them final. Set by the
     * local network/sandbox; the e2e `AUTOMINE_E2E_OPTS` fixture leaves it off so tests drive proving manually via
     * `prove` / `cheatCodes.rollup.markAsProven`.
     */
    automineEnableProveEpoch?: boolean;
  };

/**
 * Returns the node's effective world-state history retention. A prover node, identified by its rollup's proof
 * submission window, must retain checkpoints for that whole window of (proofSubmissionEpochs + 1) epochs: unset
 * retention widens to cover it, and a shorter configured rolling window is rejected.
 */
export function resolveNodeWorldStateHistoryRetention(
  configured: WorldStateHistoryRetention | undefined,
  proofSubmissionWindow: { proofSubmissionEpochs: number; epochDuration: number } | undefined,
): WorldStateHistoryRetention {
  if (proofSubmissionWindow === undefined) {
    return resolveWorldStateHistoryRetention(configured);
  }
  const { proofSubmissionEpochs, epochDuration } = proofSubmissionWindow;
  return resolveWorldStateHistoryRetention(configured, {
    checkpoints: (proofSubmissionEpochs + 1) * epochDuration,
    purpose: "a prover node's proof submission window",
  });
}

/**
 * Returns the node's clock. A node that runs the automine sequencer gets a {@link TestDateProvider} by default, since
 * that sequencer moves the node clock to each slot it builds, and is refused one it cannot move. The same clock comes
 * back as `automineDateProvider`, typed for the automine sequencer, exactly when this node runs one.
 */
export function resolveNodeDateProvider(
  config: Pick<AztecNodeConfig, 'useAutomineSequencer' | 'disableValidator'>,
  injected: DateProvider | undefined,
): { dateProvider: DateProvider; automineDateProvider: TestDateProvider | undefined } {
  if (!config.useAutomineSequencer || config.disableValidator) {
    return { dateProvider: injected ?? new DateProvider(), automineDateProvider: undefined };
  }
  const dateProvider = injected ?? new TestDateProvider();
  if (!(dateProvider instanceof TestDateProvider)) {
    throw new Error(
      `The automine sequencer requires a TestDateProvider, since it moves the node clock to each slot it builds (got ${dateProvider.constructor.name})`,
    );
  }
  return { dateProvider, automineDateProvider: dateProvider };
}

export const aztecNodeConfigMappings: ConfigMappingsType<AztecNodeConfig> = {
  ...dataConfigMappings,
  ...keyStoreConfigMappings,
  ...archiverConfigMappings,
  ...sequencerClientConfigMappings,
  ...proverNodeConfigMappings,
  ...validatorClientConfigMappings,
  ...proverClientConfigMappings,
  ...worldStateConfigMappings,
  ...p2pConfigMappings,
  ...sentinelConfigMappings,
  ...sharedNodeConfigMappings,
  ...genesisStateConfigMappings,
  ...nodeRpcConfigMappings,
  ...slasherConfigMappings,
  ...specificProverNodeConfigMappings,
  ...l1RpcGraderConfigMappings,
  disableValidator: {
    env: 'VALIDATOR_DISABLED',
    description: 'Whether the validator is disabled for this node.',
    ...booleanConfigHelper(),
  },
  skipArchiverInitialSync: {
    env: 'SKIP_ARCHIVER_INITIAL_SYNC',
    description: 'Whether to skip waiting for the archiver to be fully synced before starting other services.',
    ...booleanConfigHelper(false),
  },
  debugForceTxProofVerification: {
    env: 'DEBUG_FORCE_TX_PROOF_VERIFICATION',
    description: 'Whether to skip waiting for the archiver to be fully synced before starting other services.',
    ...booleanConfigHelper(false),
  },
  enableProverNode: {
    env: 'ENABLE_PROVER_NODE',
    description: 'Whether to enable the prover node as a subsystem.',
    ...booleanConfigHelper(false),
  },
  enableOffenseCollection: {
    env: 'OFFENSE_COLLECTION_ENABLED',
    description: 'Whether to run the slashing watchers to collect offenses even if not a validator.',
    ...booleanConfigHelper(false),
  },
  useAutomineSequencer: {
    env: 'USE_AUTOMINE_SEQUENCER',
    description: 'Test-only: use AutomineSequencer instead of the production Sequencer.',
    ...booleanConfigHelper(false),
  },
  automineEnableProveEpoch: {
    env: 'AUTOMINE_ENABLE_PROVE_EPOCH',
    description:
      'Test-only: have the AutomineSequencer prove epochs as checkpoints land, and make them final in a time warp.',
    ...booleanConfigHelper(false),
  },
};

/**
 * Returns the config of the aztec node from environment variables with reasonable defaults.
 * @returns A valid aztec node config.
 */
export function getConfigEnvVars(): AztecNodeConfig {
  return getConfigFromMappings<AztecNodeConfig>(aztecNodeConfigMappings);
}

type ConfigRequiredToBuildKeyStore = SequencerClientConfig & SharedNodeConfig & ValidatorClientConfig;

function createKeyStoreFromWeb3Signer(config: ConfigRequiredToBuildKeyStore): KeyStore | undefined {
  const validatorKeyStores: ValidatorKeyStore[] = [];

  if (
    config.web3SignerUrl === undefined ||
    config.web3SignerUrl.length === 0 ||
    config.validatorAddresses === undefined ||
    config.validatorAddresses.length === 0
  ) {
    return undefined;
  }

  validatorKeyStores.push({
    attester: config.validatorAddresses,
    feeRecipient: config.feeRecipient ?? AztecAddress.ZERO,
    coinbase: config.coinbase ?? config.validatorAddresses[0],
    remoteSigner: config.web3SignerUrl,
    publisher: config.sequencerPublisherAddresses ?? [],
  });

  const keyStore: KeyStore = {
    schemaVersion: 1,
    slasher: undefined,
    prover: undefined,
    remoteSigner: undefined,
    validators: validatorKeyStores,
  };
  return keyStore;
}

function createKeyStoreFromPrivateKeys(config: ConfigRequiredToBuildKeyStore): KeyStore | undefined {
  const validatorKeyStores: ValidatorKeyStore[] = [];
  const ethPrivateKeys = config.validatorPrivateKeys
    ? config.validatorPrivateKeys.getValue().map((x: string) => ethPrivateKeySchema.parse(x))
    : [];

  if (!ethPrivateKeys.length) {
    return undefined;
  }
  const coinbase = config.coinbase ?? EthAddress.fromString(privateKeyToAddress(ethPrivateKeys[0]));
  const feeRecipient = config.feeRecipient ?? AztecAddress.ZERO;

  const publisherKeys = config.sequencerPublisherPrivateKeys
    ? config.sequencerPublisherPrivateKeys.map((k: { getValue: () => string }) =>
        ethPrivateKeySchema.parse(k.getValue()),
      )
    : [];

  validatorKeyStores.push({
    attester: ethPrivateKeys,
    feeRecipient: feeRecipient,
    coinbase: coinbase,
    remoteSigner: undefined,
    publisher: publisherKeys,
  });

  const keyStore: KeyStore = {
    schemaVersion: 1,
    slasher: undefined,
    prover: undefined,
    remoteSigner: undefined,
    validators: validatorKeyStores,
  };
  return keyStore;
}

export function createKeyStoreForValidator(
  config: SequencerTxSenderConfig & SequencerClientConfig & SharedNodeConfig,
): KeyStore | undefined {
  if (config.web3SignerUrl !== undefined && config.web3SignerUrl.length > 0) {
    return createKeyStoreFromWeb3Signer(config);
  }

  return createKeyStoreFromPrivateKeys(config);
}
