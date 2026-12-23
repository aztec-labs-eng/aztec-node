import { type L1ReaderConfig, l1ReaderConfigMappings } from '@aztec-labs/ethereum/l1-reader';
import {
  type ConfigMappingsType,
  booleanConfigHelper,
  getDefaultConfig,
  numberConfigHelper,
  optionalNumberConfigHelper,
} from '@aztec-labs/foundation/config';
import { pickConfigMappings } from '@aztec-labs/foundation/config';
import { type ChainConfig, chainConfigMappings } from '@aztec-labs/stdlib/config';
import { type DataStoreConfig, dataConfigMappings } from '@aztec-labs/stdlib/kv-store';
import { ProvingRequestType } from '@aztec-labs/stdlib/proofs';
import { z } from 'zod';

export const ProverBrokerConfig = z.object({
  /** If starting a prover broker locally, the max number of retries per proving job */
  proverBrokerJobMaxRetries: z.number().int().nonnegative(),
  /** If starting a prover broker locally, the time after which a job times out and gets assigned to a different agent */
  proverBrokerJobTimeoutMs: z.number().int().nonnegative(),
  /** If starting a prover broker locally, the interval the broker checks for timed out jobs */
  proverBrokerPollIntervalMs: z.number().int().nonnegative(),
  /** If starting a prover broker locally, the directory to store broker data */
  dataDirectory: z.string().optional(),
  /** The size of the data store map */
  dataStoreMapSizeKb: z.number().int().nonnegative(),
  /** The size of the prover broker's database. Will override the dataStoreMapSizeKb if set. */
  proverBrokerStoreMapSizeKb: z.number().int().nonnegative().optional(),
  /** The prover broker may batch jobs together before writing to the database */
  proverBrokerBatchSize: z.number().int().nonnegative(),
  /** How often the job batches get flushed */
  proverBrokerBatchIntervalMs: z.number().int().nonnegative(),
  /** The maximum number of epochs to keep results for */
  proverBrokerMaxEpochsToKeepResultsFor: z.number().int().nonnegative(),
  /** Enable debug replay mode for replaying proving jobs from stored inputs */
  proverBrokerDebugReplayEnabled: z.boolean(),
});

export type ProverBrokerConfig = z.infer<typeof ProverBrokerConfig> &
  Pick<DataStoreConfig, 'dataStoreMapSizeKb' | 'dataStoreMaxReaders' | 'dataDirectory'> &
  L1ReaderConfig &
  Pick<ChainConfig, 'rollupVersion'>;

export const proverBrokerConfigMappings: ConfigMappingsType<ProverBrokerConfig> = {
  proverBrokerJobTimeoutMs: {
    env: 'PROVER_BROKER_JOB_TIMEOUT_MS',
    description: 'Jobs are retried if not kept alive for this long',
    ...numberConfigHelper(30_000),
  },
  proverBrokerPollIntervalMs: {
    env: 'PROVER_BROKER_POLL_INTERVAL_MS',
    description: 'The interval to check job health status',
    ...numberConfigHelper(1_000),
  },
  proverBrokerJobMaxRetries: {
    env: 'PROVER_BROKER_JOB_MAX_RETRIES',
    description: 'If starting a prover broker locally, the max number of retries per proving job',
    ...numberConfigHelper(3),
  },
  proverBrokerBatchSize: {
    env: 'PROVER_BROKER_BATCH_SIZE',
    description: 'The prover broker writes jobs to disk in batches',
    ...numberConfigHelper(100),
  },
  proverBrokerBatchIntervalMs: {
    env: 'PROVER_BROKER_BATCH_INTERVAL_MS',
    description: 'How often to flush batches to disk',
    ...numberConfigHelper(50),
  },
  proverBrokerMaxEpochsToKeepResultsFor: {
    env: 'PROVER_BROKER_MAX_EPOCHS_TO_KEEP_RESULTS_FOR',
    description: 'The maximum number of epochs to keep results for',
    ...numberConfigHelper(1),
  },
  proverBrokerStoreMapSizeKb: {
    env: 'PROVER_BROKER_STORE_MAP_SIZE_KB',
    ...optionalNumberConfigHelper(),
    description: "The size of the prover broker's database. Will override the dataStoreMapSizeKb if set.",
  },
  proverBrokerDebugReplayEnabled: {
    env: 'PROVER_BROKER_DEBUG_REPLAY_ENABLED',
    description: 'Enable debug replay mode for replaying proving jobs from stored inputs',
    ...booleanConfigHelper(false),
  },
  ...dataConfigMappings,
  ...l1ReaderConfigMappings,
  ...pickConfigMappings(chainConfigMappings, ['rollupVersion']),
};

export const defaultProverBrokerConfig: ProverBrokerConfig = getDefaultConfig(proverBrokerConfigMappings);

// A numeric enum also maps each value back to its name, so a lookup by arbitrary string can yield a name or nothing.
const provingRequestTypeEntries: Record<string, string | ProvingRequestType | undefined> = ProvingRequestType;

export const provingRequestTypeCount = Object.values(ProvingRequestType).filter(v => typeof v === 'number').length;

export const ProverAgentConfig = z.object({
  /** The number of prover agents to start */
  proverAgentCount: z.number(),
  /** The types of proofs the prover agent can generate */
  proverAgentProofTypes: z.array(z.nativeEnum(ProvingRequestType)).max(provingRequestTypeCount),
  /** How often the prover agents poll for jobs */
  proverAgentPollIntervalMs: z.number(),
  /** The URL where this agent takes jobs from */
  proverBrokerUrl: z.string().optional(),
  /** Enable the boosted bb for native proof generation. */
  bbUseBoosted: z.boolean().optional(),
  /** Path to the boosted bb for native proof generation. */
  bbBoostedBinaryPath: z.string().optional(),
  /** Enable GPU proving mode (pools long-lived boosted bb processes to keep CUDA context and SRS resident). */
  bbUseGpu: z.boolean().optional(),
  /** Number of pooled long-lived boosted bb processes. Defaults to 1 when bbUseGpu is enabled. */
  bbBoostedPoolSize: z.number().int().min(1).optional(),
  /** Threads for each bb process that generates a proof. Defaults to bb.js's min(16, CPUs). */
  bbProverThreads: z.number().int().min(1).optional(),
  /** Whether to construct real proofs */
  realProofs: z.boolean(),
  /** The type of artificial delay to introduce */
  proverTestDelayType: z.enum(['fixed', 'realistic']),
  /** If using fixed delay, the time each operation takes. */
  proverTestDelayMs: z.number(),
  /** If using realistic delays, what percentage of realistic times to apply. */
  proverTestDelayFactor: z.number(),
  /** The delay (ms) to inject during fake proof verification */
  proverTestVerificationDelayMs: z.number().optional(),
  /** Whether to abort pending proving jobs when the orchestrator is cancelled */
  cancelJobsOnStop: z.boolean(),
  /** Where to store proving results. Must be accessible to both prover node and agents. If not set will inline-encode the parameters */
  proofStore: z.string().optional(),
});

export type ProverAgentConfig = z.infer<typeof ProverAgentConfig>;

export const proverAgentConfigMappings: ConfigMappingsType<ProverAgentConfig> = {
  proverAgentCount: {
    env: 'PROVER_AGENT_COUNT',
    description: 'Whether this prover has a local prover agent',
    ...numberConfigHelper(1),
  },
  proverAgentPollIntervalMs: {
    env: 'PROVER_AGENT_POLL_INTERVAL_MS',
    description: 'The interval agents poll for jobs at',
    ...numberConfigHelper(1000),
  },
  proverAgentProofTypes: {
    env: 'PROVER_AGENT_PROOF_TYPES',
    description: 'The types of proofs the prover agent can generate',
    parseEnv: (val: string) =>
      val
        .split(',')
        .map(v => provingRequestTypeEntries[v])
        .filter(v => typeof v === 'number'),
  },
  proverBrokerUrl: {
    env: 'PROVER_BROKER_HOST',
    description: 'The URL where this agent takes jobs from',
  },
  bbUseBoosted: {
    env: 'BB_USE_BOOSTED',
    description: 'Use the boosted bb at BB_BOOSTED_BINARY_PATH for proof generation.',
    ...booleanConfigHelper(false),
  },
  bbBoostedBinaryPath: {
    env: 'BB_BOOSTED_BINARY_PATH',
    description: 'Path to the boosted bb enabled by BB_USE_BOOSTED. Verification always uses BB_BINARY_PATH.',
  },
  bbUseGpu: {
    env: 'BB_USE_GPU',
    description: 'Enable GPU proving with boosted bb by pooling long-lived boosted bb processes.',
    ...booleanConfigHelper(false),
  },
  bbBoostedPoolSize: {
    env: 'BB_BOOSTED_POOL_SIZE',
    description:
      'Number of pooled long-lived boosted bb processes. Defaults to 1 when BB_USE_GPU is enabled so multiple agents overlap CPU witness gen onto one GPU process without duplicating VRAM.',
    ...optionalNumberConfigHelper(val => {
      if (val < 1) {
        throw new Error(`BB_BOOSTED_POOL_SIZE must be >= 1, got ${val}`);
      }
    }),
  },
  bbProverThreads: {
    env: 'BB_PROVER_THREADS',
    description: 'Threads for each bb process that generates a proof. Defaults to min(16, CPUs).',
    ...optionalNumberConfigHelper(val => {
      if (val < 1) {
        throw new Error(`BB_PROVER_THREADS must be >= 1, got ${val}`);
      }
    }),
  },
  realProofs: {
    env: 'PROVER_REAL_PROOFS',
    description: 'Whether to construct real proofs',
    ...booleanConfigHelper(true),
  },
  proverTestDelayType: {
    env: 'PROVER_TEST_DELAY_TYPE',
    description: 'The type of artificial delay to introduce',
    defaultValue: 'fixed',
  },
  proverTestDelayMs: {
    env: 'PROVER_TEST_DELAY_MS',
    description: 'Artificial delay to introduce to all operations to the test prover.',
    ...numberConfigHelper(0),
  },
  proverTestDelayFactor: {
    env: 'PROVER_TEST_DELAY_FACTOR',
    description: 'If using realistic delays, what percentage of realistic times to apply.',
    ...numberConfigHelper(1),
  },
  proverTestVerificationDelayMs: {
    env: 'PROVER_TEST_VERIFICATION_DELAY_MS',
    description: 'The delay (ms) to inject during fake proof verification',
    ...numberConfigHelper(10),
  },
  cancelJobsOnStop: {
    env: 'PROVER_CANCEL_JOBS_ON_STOP',
    description:
      'Whether to abort pending proving jobs when the orchestrator is cancelled. ' +
      'When false (default), jobs remain in the broker queue and can be reused on restart/reorg.',
    ...booleanConfigHelper(false),
  },
  proofStore: {
    env: 'PROVER_PROOF_STORE',
    description: 'Optional proof input store for the prover',
  },
};
