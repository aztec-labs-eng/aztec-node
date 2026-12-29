import type { ACVMConfig, BBConfig } from '@aztec-labs/bb-prover/config';
import {
  type ConfigMappingsType,
  type EnvVar,
  type SecretValue,
  booleanConfigHelper,
  enumConfigHelper,
  getConfigFromMappings,
  numberConfigHelper,
  pickConfigMappings,
  secretStringConfigHelper,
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
  SpecificProverNodeConfig &
  Pick<SharedNodeConfig, 'web3SignerUrl'>;

const PROOF_ROUTES = ['public', 'protect', 'builders'] as const;

/** How a proof that goes without exits gets to L1. Says nothing about which contract it goes to. */
export type ProofRoute = (typeof PROOF_ROUTES)[number];

const SAME_BLOCK_PUBLISH_MODES = ['off', 'on'] as const;

/** Whether proofs can be offered in the same L1 block as the proposal of their last checkpoint. */
export type SameBlockPublishMode = (typeof SAME_BLOCK_PUBLISH_MODES)[number];

export const DEFAULT_FULL_PROOF_PUBLIC_AFTER_BLOCKS = 6;
export const DEFAULT_DISPATCH_LEAD_MS = 2_000;
export const DEFAULT_MAX_EXIT_PLANNING_MS = 4_000;

export type SpecificProverNodeConfig = {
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

export const specificProverNodeConfigMappings: ConfigMappingsType<SpecificProverNodeConfig> = {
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
      'and forward to the rollup. Defaults to the proof forwarder of the relay vault, if there is one, or to the rollup.',
    parseEnv: (val: string) => EthAddress.fromString(val),
    defaultValue: undefined,
  },
  relayProofForwarderAddress: {
    env: 'PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS',
    description:
      'Optional L1 address of the proof forwarder of a relay vault, which records each proof in the vault in the ' +
      'transaction that submits it. Defaults to the one that this release deploys for the vault in ' +
      'RELAYER_VAULT_ADDRESS, or for the default vault of the relayer in the same node. Proofs go straight to the rollup while the forwarder cannot be used. ' +
      'Ignored if PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS is set. Not related to SEQ_PUBLISHER_FORWARDER_ADDRESS, ' +
      'which wraps the transactions of a sequencer in tests.',
    parseEnv: (val: string) => EthAddress.fromString(val),
    defaultValue: undefined,
  },
  proverNodeProofRoute: {
    env: 'PROVER_NODE_PROOF_ROUTE',
    description:
      'How to send the proofs that the prover has to publish and that go without exits, which are those of full epochs ' +
      "and those that the operator asks for: 'public' for through the L1 RPC of the node, 'protect' for " +
      "PROVER_NODE_PRIVATE_RPC_URL, or 'builders' for the L1 builders with the proof use. The last two are private, " +
      'and offer the proof again for each new L1 block. Only the proof of a full epoch goes through the L1 RPC in ' +
      'the end, after PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS. Does not change the contract that they go to. ' +
      "Defaults to 'public'.",
    // Without a default here, so that the node knows if the operator chose it.
    parseEnv: value => parseProofRoute('PROVER_NODE_PROOF_ROUTE', value),
  },
  proverNodeFastProofRoute: {
    env: 'PROVER_NODE_FAST_PROOF_ROUTE',
    description:
      'The same for the proofs of part of an epoch that latency tips pay for, which the relayer asks for if RELAYER_MODE ' +
      "is 'prove' or 'both'. They never go through the L1 RPC unless this is 'public': one that a private route does not " +
      "get into a block while it pays is lost. Defaults to 'protect'.",
    parseEnv: value => parseProofRoute('PROVER_NODE_FAST_PROOF_ROUTE', value),
  },
  proverNodePrivateRpcUrl: {
    env: 'PROVER_NODE_PRIVATE_RPC_URL',
    description:
      "URL of an endpoint with the API of Flashbots Protect, for the proofs whose route is 'protect'. Defaults to the " +
      'relay of Flashbots on mainnet and Sepolia, and is required on other L1 chains. An empty value is an error.',
    ...secretStringConfigHelper(),
    parseEmptyEnv: true,
  },
  proverNodePrivateRpcFast: {
    env: 'PROVER_NODE_PRIVATE_RPC_FAST',
    description:
      'Whether to ask PROVER_NODE_PRIVATE_RPC_URL for the fast mode of Flashbots Protect, which shares each proof with ' +
      'all registered builders and with searchers in secure enclaves. True if it is not set.',
    // Not marked as a boolean, so that its flag takes a value and can turn it off.
    parseEnv: booleanConfigHelper().parseEnv,
  },
  proverNodeFullProofPublicAfterBlocks: {
    env: 'PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS',
    description:
      'How many L1 blocks can go by without the proof of a full epoch, from the first one that it could be offered for ' +
      'in private, before it goes alone through the L1 RPC of the node. It also does when its deadline is about 2 ' +
      'minutes away. A whole number from 1. Has no effect on a proof that is not offered in private, nor on partial ' +
      `proofs, which never go public after a private offer. Defaults to ${DEFAULT_FULL_PROOF_PUBLIC_AFTER_BLOCKS}.`,
    parseEnv: numberConfigHelper(DEFAULT_FULL_PROOF_PUBLIC_AFTER_BLOCKS).parseEnv,
  },
  proverNodeDispatchLeadMs: {
    env: 'PROVER_NODE_DISPATCH_LEAD_MS',
    description:
      'Time before the next L1 block at which a proof stops waiting for an exit of the relayer, in milliseconds. A proof ' +
      'that is ready is sent at once, however little time is left. More than 0, and less than an L1 slot. Defaults to ' +
      `${DEFAULT_DISPATCH_LEAD_MS}. Has no effect without the bundles of RELAYER_PROOF_BUNDLES_ENABLED.`,
    parseEnv: numberConfigHelper(DEFAULT_DISPATCH_LEAD_MS).parseEnv,
  },
  proverNodeMaxExitPlanningMs: {
    env: 'PROVER_NODE_MAX_EXIT_PLANNING_MS',
    description:
      'Most time that a proof waits for the exits of the relayer, in milliseconds. With 0, it only takes those that are ' +
      `signed by the time it is. Defaults to ${DEFAULT_MAX_EXIT_PLANNING_MS}, which is also the most that it can be. ` +
      'Has no effect without the bundles of RELAYER_PROOF_BUNDLES_ENABLED.',
    parseEnv: numberConfigHelper(DEFAULT_MAX_EXIT_PLANNING_MS).parseEnv,
  },
  proverNodeSameBlockPublish: {
    env: 'PROVER_NODE_SAME_BLOCK_PUBLISH',
    description:
      'Experimental. Whether to offer a proof that the prover does not have to send before L1 has its last checkpoint, in ' +
      "a private bundle with the pending proposal of that checkpoint: 'on' or 'off'. Needs PROVER_NODE_FAST_PROOF_ROUTE " +
      "as 'builders', an L1 builder with the proof and proposal uses, PROVER_NODE_EARLY_BLOCK_PROVING, and an L1 RPC that " +
      'gives the signed blob transactions of its pool.',
    ...enumConfigHelper<SameBlockPublishMode>([...SAME_BLOCK_PUBLISH_MODES], 'off'),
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

function parseProofRoute(env: EnvVar, value: string): ProofRoute {
  if (value.trim().toLowerCase() === 'ordinary') {
    throw new Error(`${env} cannot be '${value.trim()}'. It is called 'public' now.`);
  }
  return enumConfigHelper<ProofRoute>([...PROOF_ROUTES]).parseEnv!(value)!;
}
