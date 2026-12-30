import type { ACVMConfig, BBConfig } from '@aztec-labs/bb-prover/config';
import {
  type ConfigMappingsType,
  type SecretValue,
  booleanConfigHelper,
  getConfigFromMappings,
  numberConfigHelper,
  pickConfigMappings,
} from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type KeyStoreConfig, keyStoreConfigMappings } from '@aztec-labs/node-keystore/config';
import { ethPrivateKeySchema } from '@aztec-labs/node-keystore/schemas';
import type { KeyStore } from '@aztec-labs/node-keystore/types';
import { type SharedNodeConfig, sharedNodeConfigMappings } from '@aztec-labs/node-lib/config';
import {
  type ProverAgentConfig,
  type ProverBrokerConfig,
  proverAgentConfigMappings,
  proverBrokerConfigMappings,
} from '@aztec-labs/prover-client/broker/config';
import {
  type ProverClientUserConfig,
  bbConfigMappings,
  proverClientConfigMappings,
} from '@aztec-labs/prover-client/config';
import {
  type ProverPublisherConfig,
  type ProverTxSenderConfig,
  proverPublisherConfigMappings,
  proverTxSenderConfigMappings,
} from '@aztec-labs/sequencer-client/config';
import { type DataStoreConfig, dataConfigMappings } from '@aztec-labs/stdlib/kv-store';

export type ProverNodeConfig = ProverClientUserConfig &
  ProverPublisherConfig &
  ProverTxSenderConfig &
  DataStoreConfig &
  KeyStoreConfig &
  SpecificProverNodeEnvConfig &
  Pick<SharedNodeConfig, 'web3SignerUrl'>;

/** How a proof that goes without exits gets to L1. Says nothing about which contract it goes to. */
export type ProofRoute = 'public' | 'protect' | 'builders';

/** Whether proofs can be offered in the same L1 block as the proposal of their last checkpoint. */
export type SameBlockPublishMode = 'off' | 'on';

export const DEFAULT_FULL_PROOF_PUBLIC_AFTER_BLOCKS = 6;
export const DEFAULT_DISPATCH_LEAD_MS = 2_000;
export const DEFAULT_MAX_EXIT_PLANNING_MS = 4_000;

type SpecificProverNodeEnvConfig = {
  proverNodeMaxPendingJobs: number;
  proverNodePollingIntervalMs: number;
  proverNodeMaxParallelBlocksPerEpoch: number;
  proverNodeFailedEpochStore: string | undefined;
  proverNodeEpochProvingDelayMs: number | undefined;
  proverNodeDisableProofPublish?: boolean;
  proverNodeDisableFullEpochProving?: boolean;
  proverNodeEarlyBlockProving?: boolean;
  txGatheringTimeoutMs: number;
  txGatheringIntervalMs: number;
  txGatheringBatchSize: number;
  txGatheringMaxParallelRequestsPerNode: number;
  proofSubmissionTargetAddress?: EthAddress;
};

/** Settings provided by callers of the prover publisher, including its private proof options. */
export type SpecificProverNodeConfig = SpecificProverNodeEnvConfig & {
  relayProofForwarderAddress?: EthAddress;
  /** For the proofs that the prover has to publish. */
  proverNodeProofRoute?: ProofRoute;
  /** For the proofs that latency tips pay for. */
  proverNodeFastProofRoute?: ProofRoute;
  /** Can hold credentials. */
  proverNodePrivateRpcUrl?: SecretValue<string>;
  proverNodePrivateRpcFast?: boolean;
  proverNodeFullProofPublicAfterBlocks?: number;
  proverNodeDispatchLeadMs?: number;
  proverNodeMaxExitPlanningMs?: number;
  proverNodeSameBlockPublish?: SameBlockPublishMode;
};

export const specificProverNodeConfigMappings: ConfigMappingsType<SpecificProverNodeEnvConfig> = {
  proverNodeMaxPendingJobs: {
    env: 'PROVER_NODE_MAX_PENDING_JOBS',
    description: 'The maximum number of pending jobs for the prover node',
    ...numberConfigHelper(10),
  },
  proverNodePollingIntervalMs: {
    env: 'PROVER_NODE_POLLING_INTERVAL_MS',
    description: 'The interval in milliseconds to poll for new jobs',
    ...numberConfigHelper(1000),
  },
  proverNodeMaxParallelBlocksPerEpoch: {
    env: 'PROVER_NODE_MAX_PARALLEL_BLOCKS_PER_EPOCH',
    description: 'The Maximum number of blocks to process in parallel while proving an epoch',
    ...numberConfigHelper(0),
  },
  proverNodeFailedEpochStore: {
    env: 'PROVER_NODE_FAILED_EPOCH_STORE',
    description: 'File store where to upload node state when an epoch fails to be proven',
    defaultValue: undefined,
  },
  proverNodeEpochProvingDelayMs: {
    description:
      'Optional delay in milliseconds to wait for late-arriving events (e.g. reorgs) to settle before starting top-tree proving for an epoch',
    defaultValue: undefined,
  },
  txGatheringIntervalMs: {
    env: 'PROVER_NODE_TX_GATHERING_INTERVAL_MS',
    description: 'How often to check that tx data is available',
    ...numberConfigHelper(1_000),
  },
  txGatheringBatchSize: {
    env: 'PROVER_NODE_TX_GATHERING_BATCH_SIZE',
    description: 'How many transactions to gather from a node in a single request',
    ...numberConfigHelper(10),
  },
  txGatheringMaxParallelRequestsPerNode: {
    env: 'PROVER_NODE_TX_GATHERING_MAX_PARALLEL_REQUESTS_PER_NODE',
    description: 'How many tx requests to make in parallel to each node',
    ...numberConfigHelper(100),
  },
  txGatheringTimeoutMs: {
    env: 'PROVER_NODE_TX_GATHERING_TIMEOUT_MS',
    description: 'How long to wait for tx data to be available before giving up',
    ...numberConfigHelper(120_000),
  },
  proverNodeDisableProofPublish: {
    env: 'PROVER_NODE_DISABLE_PROOF_PUBLISH',
    description: 'Whether the prover node skips publishing proofs to L1',
    ...booleanConfigHelper(false),
  },
  proverNodeDisableFullEpochProving: {
    env: 'PROVER_NODE_DISABLE_FULL_EPOCH_PROVING',
    description:
      'Whether the prover node skips proving complete epochs on its own. It still proves partial epochs requested ' +
      'through the startProof admin API, e.g. by a sidecar that pays for early withdrawal proofs.',
    ...booleanConfigHelper(false),
  },
  proverNodeEarlyBlockProving: {
    env: 'PROVER_NODE_EARLY_BLOCK_PROVING',
    description:
      'Whether the prover node starts block-level and checkpoint-level proving ahead of L1 inclusion (for proposed ' +
      'blocks and proposed checkpoints). Shortens the wait for partial epoch proofs.',
    ...booleanConfigHelper(false),
  },
  proofSubmissionTargetAddress: {
    env: 'PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS',
    description:
      'Optional L1 address the submitEpochRootProof tx is sent to. Must expose the identical submitEpochRootProof ABI ' +
      'and forward to the rollup. Defaults to the rollup address.',
    parseEnv: (val: string) => EthAddress.fromString(val),
    defaultValue: undefined,
  },
};

export const proverNodeConfigMappings: ConfigMappingsType<ProverNodeConfig> = {
  ...dataConfigMappings,
  ...keyStoreConfigMappings,
  ...proverClientConfigMappings,
  ...proverPublisherConfigMappings,
  ...proverTxSenderConfigMappings,
  ...specificProverNodeConfigMappings,
  ...pickConfigMappings(sharedNodeConfigMappings, ['web3SignerUrl']),
};

export function getProverNodeConfigFromEnv(): ProverNodeConfig {
  return getConfigFromMappings(proverNodeConfigMappings);
}

export function getProverNodeBrokerConfigFromEnv(): ProverBrokerConfig {
  return {
    ...getConfigFromMappings(proverBrokerConfigMappings),
  };
}

export function getProverNodeAgentConfigFromEnv(): ProverAgentConfig & BBConfig & ACVMConfig {
  return {
    ...getConfigFromMappings(proverAgentConfigMappings),
    ...getConfigFromMappings(bbConfigMappings),
  };
}

function createKeyStoreFromWeb3Signer(config: ProverNodeConfig): KeyStore | undefined {
  // If we don't have a valid prover Id then we can't build a valid key store with remote signers
  if (config.proverId === undefined) {
    return undefined;
  }

  // Also, we need at least one publisher address.
  const publishers = config.proverPublisherAddresses ?? [];

  if (publishers.length === 0) {
    return undefined;
  }

  const keyStore: KeyStore = {
    schemaVersion: 1,
    slasher: undefined,
    prover: {
      id: config.proverId,
      publisher: publishers,
    },
    remoteSigner: config.web3SignerUrl,
    validators: undefined,
  };
  return keyStore;
}

function createKeyStoreFromPublisherKeys(config: ProverNodeConfig): KeyStore | undefined {
  // Extract the publisher keys from the provided config.
  const publisherKeys = config.proverPublisherPrivateKeys
    ? config.proverPublisherPrivateKeys.map((k: { getValue: () => string }) => ethPrivateKeySchema.parse(k.getValue()))
    : [];

  // There must be at least 1.
  if (publisherKeys.length === 0) {
    return undefined;
  }

  // If we have a valid proverId then create a prover key store of the form { id, publisher: [publisherKeys] }
  // Otherwise create one of the form ("0x12345678....." as EthAccount).

  const keyStore: KeyStore = {
    schemaVersion: 1,
    slasher: undefined,
    prover:
      config.proverId === undefined
        ? publisherKeys[0]
        : {
            id: config.proverId,
            publisher: publisherKeys,
          },
    remoteSigner: undefined,
    validators: undefined,
  };
  return keyStore;
}

/**
 * Returns how many of the keys in the environment `createKeyStoreForProver` leaves out. Without an ID, the prover has the
 * address of the first one, and only sends from that account.
 */
export function countIgnoredPublisherKeys({
  proverId,
  proverPublisherPrivateKeys: keys,
}: Pick<ProverNodeConfig, 'proverId' | 'proverPublisherPrivateKeys'>): number {
  return proverId === undefined ? Math.max(0, (keys?.length ?? 0) - 1) : 0;
}

export function createKeyStoreForProver(config: ProverNodeConfig): KeyStore | undefined {
  if (config.web3SignerUrl !== undefined && config.web3SignerUrl.length > 0) {
    const keyStore = createKeyStoreFromWeb3Signer(config);
    if (keyStore) {
      return keyStore;
    }
  }

  return createKeyStoreFromPublisherKeys(config);
}
