import type { L1BuildersConfig } from '@aztec-labs/ethereum/private-bundles';
import {
  type ConfigMappingsType,
  type EnvVar,
  SecretValue,
  bigintConfigHelper,
  booleanConfigHelper,
  enumConfigHelper,
  floatConfigHelper,
  numberConfigHelper,
  secretStringConfigHelper,
} from '@aztec-labs/foundation/config';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { ethPrivateKeySchema } from '@aztec-labs/node-keystore/schemas';
import type { EthPrivateKey, KeyStore } from '@aztec-labs/node-keystore/types';
import { DEFAULT_RELAY_PRIORITY_FEE_SETTINGS, MAX_EXECUTION_PRIORITY_FEE_BLOCK_COUNT } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { privateKeyToAddress } from 'viem/accounts';

import { RelayerConfigError } from './errors.js';
import { DEFAULT_MAX_IN_FLIGHT_WEI } from './in-flight-config.js';
import { DEFAULT_OXIDE_LOOKUP_CONFIG, MAX_OXIDE_LOOKUP_CONFIG } from './oxide-config.js';
import {
  DEFAULT_PARTIAL_PROOFS_PROVING_TIME_S,
  PARTIAL_PROOFS_EXITS,
  type PartialProofsExits,
} from './partial-proofs-config.js';
import { DEFAULT_BUNDLE_SIMULATION_MAX_GAS } from './proof-bundles-config.js';
import { RELAYER_MODES, type RelayerMode } from './relayer-mode.js';
import {
  DEFAULT_RELAY_SCREENING_CONFIG,
  MAX_SCREENED_ADDRESSES,
  SCREENING_METHODS,
  type ScreeningMethod,
} from './screening-config.js';
import { DEFAULT_RELAY_SETTLEMENT_CONFIG } from './settlement-config.js';
import {
  type AppTiming,
  DEFAULT_RELAY_TIMING,
  DEFAULT_RELAY_WORKER_CONFIG,
  RELAY_TIMINGS,
  type RelayTiming,
} from './worker-config.js';

export { RelayerConfigError } from './errors.js';

/**
 * How the relayer sends the transactions that execute requests:
 * - `protect`: only to an endpoint with the API of Flashbots Protect, which does not show them before they are mined.
 * - `builders`: only to L1 builders.
 * - `public`: through the L1 RPC of the node, where anyone can see and copy them. Not available on mainnet.
 */
export type RelayRouteType = (typeof RELAY_ROUTE_TYPES)[number];

export const RELAY_ROUTE_TYPES = ['protect', 'builders', 'public'] as const;

/** Settings of the relayer. Everything else that it needs comes from the node. */
export type RelayerConfig = {
  /** What the relayer of the node does, if it has one. */
  relayerMode: RelayerMode;
  /** Name of the relayer in its metrics. By default, one that depends on its deployment, payee and provers. */
  relayerId?: string;
  /** Whether to add up what the operator earns and pays. */
  relayerAccountingEnabled: boolean;
  /** L1 contract that holds the funds of relay requests. */
  relayerVaultAddress?: EthAddress;
  /** L1 address that receives what the relayer earns. Defaults to the prover of the node if it executes nothing. */
  relayerPayeeAddress?: EthAddress;
  /** Keys of the L1 accounts that send the transactions of the relayer. */
  relayerPublisherPrivateKeys?: SecretValue<EthPrivateKey>[];
  /** L1 accounts that send the transactions of the relayer and sign with the node's Web3Signer. */
  relayerPublisherAddresses?: EthAddress[];
  /** How the relayer sends the transactions that execute requests. */
  relayerExecutionRoute: RelayRouteType;
  /** URL of the private endpoint. Can hold credentials. Defaults to the relay of Flashbots, on the L1 chains that it has. */
  relayerPrivateRpcUrl?: SecretValue<string>;
  /** Whether the private endpoint can share the transactions with more builders and searchers. It can if it is not set. */
  relayerPrivateRpcFast?: boolean;
  /** Most consecutive L1 blocks in which the private endpoint can include each transaction. 3 if it is not set. */
  relayerPrivateRpcMaxBlocks?: number;
  /** Key that signs the requests to private endpoints, also those with proofs. The node creates one if it is not set. */
  relayerPrivateRpcAuthKey?: SecretValue<EthPrivateKey>;
  /** Whether Flashbots should pay the gas refunds of that key to the payee. Defaults to only if the node created it. */
  relayerPrivateRpcDelegateRefunds?: boolean;
  /** Least that the relayer has to earn with an execution, in wei. */
  relayerMinProfitWei: bigint;
  /** Percentile of recent L1 block rewards used to estimate execution priority fees, from 0 to 100. */
  relayerExecutionPriorityFeePercentile: number;
  /** Number of recent L1 blocks read via `eth_feeHistory` to estimate execution priority fees. */
  relayerExecutionPriorityFeeBlockCount: number;
  /** When the relayer can execute a request of an app without a timing of its own. */
  relayerExecutionTiming: RelayTiming;
  /** The timing of some apps, in place of the one above. */
  relayerExecutionTimingByApp?: AppTiming[];
  /** Most that the node can have committed at once to executions and to partial proofs, in wei. */
  relayerMaxInFlightWei: bigint;
  /** How long to try to execute a request, in seconds. */
  relayerMonitoringWindowS: number;
  /** IDs of the executors in the vault that the relayer uses. */
  relayerExecutionAuthorityIds: number[];
  /** L2 apps whose requests the relayer executes. All of them if it is not set. */
  relayerAllowedApps?: AztecAddress[];
  /** Whether to execute the requests that leave no arguments to the relayer. */
  relayerVanillaEnabled: boolean;
  /** Whether to call the L1 contracts that have the arguments of some requests. */
  relayerL1ResolversEnabled: boolean;
  /** Whether the L1 contracts can ask for data from the gateways that they choose. */
  relayerCcipReadEnabled: boolean;
  /** Whether to send requests to the servers that have the arguments of some requests, which their apps choose. */
  relayerAppServersEnabled: boolean;
  /** Names of the servers that those requests can go to, and the ones for Oxide. All of them if it is not set. */
  relayerAllowedHttpHosts?: string[];
  /** Whether to finalize withdrawals from Oxide, with the enclaves at the URL that each request has. */
  relayerOxideEnabled: boolean;
  /** L1 portals whose withdrawals from Oxide the relayer finalizes. All of them if it is not set. */
  relayerAllowedOxidePortals?: EthAddress[];
  /** Time to get the keys of an enclave of Oxide, in milliseconds. */
  relayerOxideAttestationTimeoutMs: number;
  /** Time for an enclave of Oxide to sign the finalization of a withdrawal, in milliseconds. */
  relayerOxideFinalizationTimeoutMs: number;
  /** Most to pay per gas to settle requests and to collect, in gwei. */
  relayerSettlementMaxGasPriceGwei: number;
  /** How long the vault can owe something before the relayer settles or collects it, in seconds. */
  relayerSettlementMaxAgeS: number;
  /** Amount that the relayer settles or collects before that, in wei. */
  relayerSettlementAmountWei: bigint;
  /** IDs of the provers whose latency tips the relayer settles and collects. Defaults to the prover of the node. */
  relayerProverIds?: EthAddress[];
  /** Least that the operator has to earn with a proof of part of an epoch that latency tips pay for, in wei. */
  relayerPartialProofsMinProfitWei: bigint;
  /** Whether to measure the exits that more of those proofs would make possible. */
  relayerPartialProofsExits: PartialProofsExits;
  relayerPartialProofsExitShare?: number;
  /** Time that the prover takes to prove part of an epoch, in seconds. */
  relayerPartialProofsProvingTimeS: number;
  /** L2 apps whose latency tips can pay for such a proof. Defaults to the ones whose requests the relayer executes. */
  proverLatencyTipsAllowedApps?: AztecAddress[];
  /** Whether to offer the proofs of the node to the L1 builders in bundles with exits. If the node can, unless it is set. */
  relayerProofBundlesEnabled?: boolean;
  /** Most gas that the proof and the exits of a bundle can have together in a simulation. */
  relayerBundleSimulationMaxGas: number;
  /** File with the addresses that cannot take part in the calls that the relayer executes, nor be paid by it. */
  relayerScreeningListFile?: string;
  /** URL of the service that has to clear all of those addresses. Can hold credentials. */
  relayerScreeningUrl?: SecretValue<string>;
  /** Key for the service. */
  relayerScreeningApiKey?: SecretValue<string>;
  /** Chain to name in the requests to the service. */
  relayerScreeningChain?: string;
  /** Hash that identifies the policy of the operator in the service. */
  relayerScreeningVerificationHash?: string;
  /** How to find the addresses of a call. */
  relayerScreeningMethod: ScreeningMethod;
  /** Most addresses that a call can have. */
  relayerScreeningMaxAddresses: number;
  /** Most gas of a transaction to trace, for L1 RPCs that do not run JavaScript tracers. */
  relayerScreeningTraceMaxGas?: number;
};

/** The settings that say which contract and accounts the relayer uses. */
export type RelayerAccountsConfig = Pick<
  RelayerConfig,
  | 'relayerMode'
  | 'relayerVaultAddress'
  | 'relayerPayeeAddress'
  | 'relayerPublisherPrivateKeys'
  | 'relayerPublisherAddresses'
>;

/** Settings of the node that say where the accounts of the relayer come from. */
export type RelayerAccountSourceConfig = { keyStoreDirectory?: string; web3SignerUrl?: string };

/** Settings of the node that say which L1 chain it uses, and how it reaches it. */
export type RelayerL1Config = L1BuildersConfig & { l1ChainId: number; l1RpcUrls: string[]; l1DebugRpcUrls?: string[] };

/** Settings of the node that say if it proves, with which ID, and if it publishes the proofs. */
export type RelayerProverConfig = {
  enableProverNode?: boolean;
  proverId?: EthAddress;
  proverNodeDisableProofPublish?: boolean;
  proofSubmissionTargetAddress?: EthAddress;
  proverNodeMaxPendingJobs?: number;
  proverNodeSameBlockPublish?: 'off' | 'on';
};

/** Setting of the node that says where it stores its data. */
export type RelayerStorageConfig = { dataDirectory?: string };

export const relayerConfigMappings: ConfigMappingsType<RelayerConfig> = {
  relayerMode: {
    env: 'RELAYER_MODE',
    description:
      "What the relayer of the node does: 'execute' for executing requests, 'prove' for proofs of part of an epoch when " +
      "the latency tips of requests pay for their L1 transactions, 'both', or 'collect' for only settling requests and " +
      "collecting what it is owed, which the other three also do. It does nothing with 'off'. No other setting starts any " +
      'of this.',
    ...enumConfigHelper<RelayerMode>([...RELAYER_MODES], 'off'),
  },
  relayerId: {
    env: 'RELAYER_ID',
    description:
      'Name of the relayer in its metrics. Nodes that work for the same payee and vault can share it. By default, it ' +
      'depends on the rollup, the vault, the payee and the prover IDs, so it changes with them.',
  },
  relayerAccountingEnabled: {
    env: 'RELAYER_ACCOUNTING_ENABLED',
    description:
      'Whether to add up what the operator earned and paid in the last 7 and 30 days, for the metrics. Turn it off in all ' +
      'but one of the nodes that have the same payee or prover ID, since each one would count the same earnings.',
    ...booleanConfigHelper(true),
  },
  relayerVaultAddress: {
    env: 'RELAYER_VAULT_ADDRESS',
    description:
      'L1 address of the relay vault. A relayer uses the default of this release for its rollup if it is not set, and ' +
      'does not run if there is none. Without a relayer there is no default. An empty value is an error with a relayer.',
    // Zero is no vault either, and a node without a relayer can have a blank one.
    parseEnv: (val: string) => (val.trim() === '' ? EthAddress.ZERO : parseAddress('RELAYER_VAULT_ADDRESS', val)),
    parseEmptyEnv: true,
  },
  relayerPayeeAddress: {
    env: 'RELAYER_PAYEE_ADDRESS',
    description:
      'L1 address that receives what the relayer earns. Required to execute requests, unless the keystore sets it. A ' +
      'relayer that does not execute them uses the ID of the prover of the node if it is not set.',
    parseEnv: (val: string) => parseAddress('RELAYER_PAYEE_ADDRESS', val),
  },
  relayerPublisherPrivateKeys: {
    env: 'RELAYER_PUBLISHER_PRIVATE_KEYS',
    description: 'Private keys of the L1 accounts of the relayer. No other role of the node may use these accounts.',
    parseEnv: (val: string) =>
      val.split(',').map((key, i) => new SecretValue(parsePrivateKey('RELAYER_PUBLISHER_PRIVATE_KEYS', key, i))),
    defaultValue: [],
  },
  relayerPublisherAddresses: {
    env: 'RELAYER_PUBLISHER_ADDRESSES',
    description:
      'Addresses of the L1 accounts of the relayer, if they sign with the Web3Signer of the node. No other role of the ' +
      'node may use these accounts.',
    parseEnv: (val: string) =>
      val.split(',').map((address, i) => parseAddress('RELAYER_PUBLISHER_ADDRESSES', address, i)),
    defaultValue: [],
  },
  relayerExecutionRoute: {
    env: 'RELAYER_EXECUTION_ROUTE',
    description:
      "How to send the transactions that execute requests: 'protect' for only to RELAYER_PRIVATE_RPC_URL, 'builders' for " +
      'only to the builders in L1_BUILDER_IDS with the exit use, each transaction to all of them at the same time ' +
      '(experimental). Without that setting on Ethereum mainnet, those are all the default builders of this release: ' +
      'Titan, BuilderNet, Quasar, Bombora and Eureka, which then see every execution before it is on L1. A list replaces ' +
      "them. Use 'public' to send through the L1 RPC of the node, which is not available on mainnet.",
    parseEnv: parseRoute,
    defaultValue: 'protect',
  },
  relayerPrivateRpcUrl: {
    env: 'RELAYER_PRIVATE_RPC_URL',
    description:
      'URL of a private endpoint with eth_sendPrivateTransaction, for the protect route. Defaults to the relay of ' +
      'Flashbots on mainnet and Sepolia, and is required on other L1 chains. An empty value is an error.',
    ...secretStringConfigHelper(),
    parseEmptyEnv: true,
  },
  relayerPrivateRpcFast: {
    env: 'RELAYER_PRIVATE_RPC_FAST',
    description:
      'Whether to ask the private endpoint for the fast mode of Flashbots Protect, which shares each transaction ' +
      'with all registered builders and with searchers in secure enclaves. True for the protect route if it is not set.',
    // Not marked as a boolean, so that its flag takes a value and can turn it off.
    parseEnv: booleanConfigHelper().parseEnv,
  },
  relayerPrivateRpcMaxBlocks: {
    env: 'RELAYER_PRIVATE_RPC_MAX_BLOCKS',
    description:
      'Most consecutive L1 blocks, from the next one on, in which the private endpoint can include each execution. 3 for ' +
      'the protect route if it is not set. From 1 to 25, which is how long Flashbots tries, and not a limit of L1: ' +
      'other endpoints can have others.',
    parseEnv: numberConfigHelper(0).parseEnv,
  },
  relayerPrivateRpcAuthKey: {
    env: 'RELAYER_PRIVATE_RPC_AUTH_KEY',
    description:
      'Private key that signs the requests to RELAYER_PRIVATE_RPC_URL and PROVER_NODE_PRIVATE_RPC_URL, and identifies the ' +
      'node there, for executions and for proofs. Use a new key without funds, which no account of the node has. If it is ' +
      'not set, the node creates one and keeps it in DATA_DIRECTORY.',
    parseEnv: (val: string) => new SecretValue(parsePrivateKey('RELAYER_PRIVATE_RPC_AUTH_KEY', val)),
  },
  relayerPrivateRpcDelegateRefunds: {
    env: 'RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS',
    description:
      'Whether to ask Flashbots to pay the gas refunds of that key to the payee, in place of whoever got them before. ' +
      'If it is not set, only when RELAYER_PRIVATE_RPC_AUTH_KEY is not set either.',
    parseEnv: booleanConfigHelper().parseEnv,
  },
  relayerMinProfitWei: {
    env: 'RELAYER_MIN_PROFIT_WEI',
    description:
      'Least that an execution has to earn at current prices, in wei, after its cost and that of its settlement, for ' +
      'the relayer to send it. With 0, it only has to pay for itself.',
    parseEnv: (val: string) => parseWei('RELAYER_MIN_PROFIT_WEI', val),
    defaultValue: 0n,
  },
  relayerExecutionPriorityFeePercentile: {
    env: 'RELAYER_EXECUTION_PRIORITY_FEE_PERCENTILE',
    description:
      'Percentile (0–100) of per-block L1 priority fee rewards from eth_feeHistory used to compute the median ' +
      'execution priority fee floor. Settlement and collection use the raw L1 RPC priority fee suggestion.',
    ...floatConfigHelper(DEFAULT_RELAY_PRIORITY_FEE_SETTINGS.percentile),
  },
  relayerExecutionPriorityFeeBlockCount: {
    env: 'RELAYER_EXECUTION_PRIORITY_FEE_BLOCK_COUNT',
    description:
      `Number of recent L1 blocks (1–${MAX_EXECUTION_PRIORITY_FEE_BLOCK_COUNT}) queried via eth_feeHistory to ` +
      'compute the median execution priority fee floor.',
    ...numberConfigHelper(DEFAULT_RELAY_PRIORITY_FEE_SETTINGS.blockCount),
  },
  relayerExecutionTiming: {
    env: 'RELAYER_EXECUTION_TIMING',
    description:
      "When to execute a request: 'l1-checkpoint' for once its block is in a checkpoint that was mined on L1, " +
      "'l2-block' for once an L2 block has it, or 'mempool' for before any block has it. With the last two, others can " +
      'make the relayer lose what executions cost. RELAYER_EXECUTION_TIMING_BY_APP can say something else for some apps.',
    ...enumConfigHelper([...RELAY_TIMINGS], DEFAULT_RELAY_TIMING),
  },
  relayerExecutionTimingByApp: {
    env: 'RELAYER_EXECUTION_TIMING_BY_APP',
    description:
      'When to execute the requests of some L2 apps, in place of RELAYER_EXECUTION_TIMING. Pairs of the address of an app ' +
      'and a timing, such as 0x...:mempool, separated by commas. Does not allow an app that is not in RELAYER_ALLOWED_APPS. ' +
      'An empty list is an error.',
    parseEnv: parseTimingByApp,
    parseEmptyEnv: true,
  },
  relayerMaxInFlightWei: {
    env: 'RELAYER_MAX_IN_FLIGHT_WEI',
    description:
      'Most that the node can have committed at once to executions and to partial proofs, in wei. An execution counts until ' +
      'it is mined and its request is proven on L1, even if it reverted. A partial proof, also one that the operator asks ' +
      'for, counts until its nonce is used. The proofs of whole epochs do not count. It does not limit what can be lost ' +
      'over time.',
    ...bigintConfigHelper(DEFAULT_MAX_IN_FLIGHT_WEI),
  },
  relayerMonitoringWindowS: {
    env: 'RELAYER_MONITORING_WINDOW_S',
    description:
      'How long to try to execute a request, in seconds since the L2 block that its transaction was built on.',
    ...numberConfigHelper(DEFAULT_RELAY_WORKER_CONFIG.monitoringWindowS),
  },
  relayerExecutionAuthorityIds: {
    env: 'RELAYER_EXECUTION_AUTHORITY_IDS',
    description: 'IDs of the executors in the vault that the relayer uses. It ignores the requests for others.',
    parseEnv: (val: string) => val.split(',').map(parseExecutionAuthorityId),
    defaultValue: DEFAULT_RELAY_WORKER_CONFIG.executionAuthorityIds,
  },
  relayerAllowedApps: {
    env: 'RELAYER_ALLOWED_APPS',
    description:
      'Addresses of the L2 apps whose requests the relayer executes. It ignores those of others, and still settles and ' +
      'collects what it is owed for them. Allows all the apps if it is not set. An empty list is an error.',
    parseEnv: (val: string) => parseApps('RELAYER_ALLOWED_APPS', val),
    parseEmptyEnv: true,
  },
  relayerVanillaEnabled: {
    env: 'RELAYER_VANILLA_ENABLED',
    description:
      'Whether to execute the requests whose calls have all their arguments. Such a call can be to any L1 contract, so ' +
      'without this the relayer also ignores those that finalize a withdrawal from Oxide by themselves.',
    ...booleanConfigHelper(true),
  },
  relayerL1ResolversEnabled: {
    env: 'RELAYER_L1_RESOLVERS_ENABLED',
    description:
      'Whether to execute the requests whose arguments come from an L1 contract, which the relayer calls through the L1 ' +
      'RPC of the node.',
    ...booleanConfigHelper(true),
  },
  relayerCcipReadEnabled: {
    env: 'RELAYER_CCIP_READ_ENABLED',
    description:
      'Whether the L1 contracts of RELAYER_L1_RESOLVERS_ENABLED can ask for data from gateways that they choose, as in ' +
      'ERC-3668. Those servers see the IP address of the node and which requests it is about to execute.',
    ...booleanConfigHelper(true),
  },
  relayerAppServersEnabled: {
    env: 'RELAYER_APP_SERVERS_ENABLED',
    description:
      'Whether to execute the requests whose arguments come from a server that their app chooses. That server sees the IP ' +
      'address of the node and which requests it is about to execute.',
    ...booleanConfigHelper(true),
  },
  relayerAllowedHttpHosts: {
    env: 'RELAYER_ALLOWED_HTTP_HOSTS',
    description:
      'Exact DNS names of the servers that the relayer can send requests to when an app or an L1 contract chooses the ' +
      'URL, including the enclaves of Oxide. Names under them are not included. Allows all of them if it is not set. An ' +
      'empty list is an error. Does not turn on those requests, nor limits the servers of the operator.',
    parseEnv: splitList,
    parseEmptyEnv: true,
  },
  relayerOxideEnabled: {
    env: 'RELAYER_OXIDE_ENABLED',
    description:
      'Whether to execute the requests that finalize withdrawals from Oxide, which need a signature of an enclave at a URL ' +
      'that their app chooses. That server sees the IP address of the node and which withdrawals it is about to finalize.',
    ...booleanConfigHelper(true),
  },
  relayerAllowedOxidePortals: {
    env: 'RELAYER_ALLOWED_OXIDE_PORTALS',
    description:
      'L1 addresses of the Oxide portals whose withdrawals the relayer finalizes with RELAYER_OXIDE_ENABLED. Allows all ' +
      'the portals if it is not set. An empty list is an error. Does not limit the other kinds of requests, whose calls ' +
      'can also reach a portal. To execute only withdrawals from these portals, set RELAYER_VANILLA_ENABLED, ' +
      'RELAYER_L1_RESOLVERS_ENABLED and RELAYER_APP_SERVERS_ENABLED to false.',
    parseEnv: (val: string) => parsePortals('RELAYER_ALLOWED_OXIDE_PORTALS', val),
    parseEmptyEnv: true,
  },
  relayerOxideAttestationTimeoutMs: {
    env: 'RELAYER_OXIDE_ATTESTATION_TIMEOUT_MS',
    description: `Time to get the keys of an enclave of Oxide, in milliseconds. At most ${MAX_OXIDE_LOOKUP_CONFIG.attestationTimeoutMs}.`,
    ...numberConfigHelper(DEFAULT_OXIDE_LOOKUP_CONFIG.attestationTimeoutMs),
  },
  relayerOxideFinalizationTimeoutMs: {
    env: 'RELAYER_OXIDE_FINALIZATION_TIMEOUT_MS',
    description:
      'Time for an enclave of Oxide to sign the finalization of a withdrawal, in milliseconds. At most ' +
      `${MAX_OXIDE_LOOKUP_CONFIG.finalizationTimeoutMs}.`,
    ...numberConfigHelper(DEFAULT_OXIDE_LOOKUP_CONFIG.finalizationTimeoutMs),
  },
  relayerSettlementMaxGasPriceGwei: {
    env: 'RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI',
    description:
      'Most to pay per gas to settle requests and to collect what the relayer is owed, in gwei, with the priority fee. ' +
      'It also waits for a base fee as low as in the cheapest 10% of the L1 blocks of the last day.',
    ...floatConfigHelper(DEFAULT_RELAY_SETTLEMENT_CONFIG.maxGasPriceGwei),
  },
  relayerSettlementMaxAgeS: {
    env: 'RELAYER_SETTLEMENT_MAX_AGE_S',
    description: 'How long the relayer can be owed something before it settles or collects it, in seconds.',
    ...numberConfigHelper(DEFAULT_RELAY_SETTLEMENT_CONFIG.maxAgeS),
  },
  relayerSettlementAmountWei: {
    env: 'RELAYER_SETTLEMENT_AMOUNT_WEI',
    description:
      'If what the relayer is owed is worth this much at current prices, in wei, it settles or collects without ' +
      'waiting for the age. That includes the gas of its executions.',
    ...bigintConfigHelper(DEFAULT_RELAY_SETTLEMENT_CONFIG.minAmountWei),
  },
  relayerProverIds: {
    env: 'RELAYER_PROVER_IDS',
    description:
      'IDs of the provers whose latency tips the relayer settles and collects. Defaults to the prover of the node, if it ' +
      'has one.',
    parseEnv: (val: string) => val.split(',').map((address, i) => parseAddress('RELAYER_PROVER_IDS', address, i)),
  },
  relayerPartialProofsExits: {
    env: 'RELAYER_PARTIAL_PROOFS_EXITS',
    description:
      "With 'measure', the relayer logs and counts the exits that more proofs of part of an epoch would make possible, and " +
      "what became of them. It never starts a proof for them. With 'guarded', the exits that a proof makes possible can also " +
      'pay for it, and it then only goes in a private bundle with them, to builders with the use guarded. That needs ' +
      "the submission guard on L1 and RELAYER_PARTIAL_PROOFS_EXIT_SHARE. 'off' by default. Has no effect unless " +
      "RELAYER_MODE is 'both'.",
    ...enumConfigHelper<PartialProofsExits>([...PARTIAL_PROOFS_EXITS], 'off'),
  },
  relayerPartialProofsExitShare: {
    env: 'RELAYER_PARTIAL_PROOFS_EXIT_SHARE',
    description:
      'How much of what exits are worth counts to start a proof that needs them, above 0 and at most 1. The rest is for ' +
      "those that others win or that are lost until the proof is done. Needed if RELAYER_PARTIAL_PROOFS_EXITS is 'guarded', " +
      'and not used otherwise.',
    parseEnv: (val: string) => Number(val),
  },
  relayerPartialProofsMinProfitWei: {
    env: 'RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI',
    description:
      'Least that a proof of part of an epoch has to earn after the most that its L1 transactions can cost, in wei. Does ' +
      'not include the work of the prover, which nothing else counts either.',
    parseEnv: (val: string) => parseWei('RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI', val),
    defaultValue: 0n,
  },
  relayerPartialProofsProvingTimeS: {
    env: 'RELAYER_PARTIAL_PROOFS_PROVING_TIME_S',
    description:
      'Time that the prover takes to prove part of an epoch, in seconds. The relayer only counts the latency tips whose ' +
      'deadline is after that.',
    ...numberConfigHelper(DEFAULT_PARTIAL_PROOFS_PROVING_TIME_S),
  },
  proverLatencyTipsAllowedApps: {
    env: 'PROVER_LATENCY_TIPS_ALLOWED_APPS',
    description:
      'Addresses of the L2 apps whose latency tips count to decide if a proof of part of an epoch pays. The proof can ' +
      'also win the tips of others, which are collected as usual. Defaults to RELAYER_ALLOWED_APPS, or to all the apps ' +
      'if neither is set. An empty list is an error.',
    parseEnv: (val: string) => parseApps('PROVER_LATENCY_TIPS_ALLOWED_APPS', val),
    parseEmptyEnv: true,
  },
  relayerProofBundlesEnabled: {
    env: 'RELAYER_PROOF_BUNDLES_ENABLED',
    description:
      'Experimental. Whether the prover of this node offers each proof to L1 builders in a private bundle with the ' +
      'relay requests that wait for it, so that all land in the same L1 block. They go to the builders in L1_BUILDER_IDS ' +
      'with the joint use or, without that setting on Ethereum mainnet, to all the default builders of this release, ' +
      'which then see each proof and request first. If it is not set, there are bundles if the relayer executes requests, ' +
      "the prover of the node publishes its proofs, there is such a builder, and RELAYER_SCREENING_METHOD is not 'trace'. " +
      'With true, the node does not start if any of that is missing. All the proofs of the node then wait for those requests, ' +
      'for up to PROVER_NODE_MAX_EXIT_PLANNING_MS. A bundle that does not land is offered again for the ' +
      'next L1 block, and only the proof of a full epoch goes through the L1 RPC in the end, after ' +
      'PROVER_NODE_FULL_PROOF_PUBLIC_AFTER_BLOCKS. A proof that no request waits for goes as PROVER_NODE_PROOF_ROUTE or ' +
      'PROVER_NODE_FAST_PROOF_ROUTE says.',
    // Not marked as a boolean, so that its flag takes a value and can turn them off.
    parseEnv: booleanConfigHelper().parseEnv,
  },
  relayerBundleSimulationMaxGas: {
    env: 'RELAYER_BUNDLE_SIMULATION_MAX_GAS',
    description:
      'Most gas that the relayer asks the L1 RPC to simulate at once for a bundle with a proof: the gas limits of ' +
      'the proof and of the requests that go after it. Fewer requests go with a proof if they do not fit. The default is ' +
      'what Geth takes. Set it to the limit of your L1 RPC if that is lower (--rpc.gascap in Geth), or the simulations ' +
      'fail and the proofs go without requests.',
    ...numberConfigHelper(DEFAULT_BUNDLE_SIMULATION_MAX_GAS),
  },
  relayerScreeningListFile: {
    env: 'RELAYER_SCREENING_LIST_FILE',
    description:
      'File with L1 addresses, one per line. The relayer does not execute a request if any of them takes part in its ' +
      'call, nor settles one that pays any of them. Read when the node starts.',
  },
  relayerScreeningUrl: {
    env: 'RELAYER_SCREENING_URL',
    description:
      'URL of a service that has to clear each address that takes part in a call before the relayer executes it, and ' +
      'each payee of another relayer before it settles a request. Used as it is, with one POST request per address. If ' +
      'RELAYER_SCREENING_LIST_FILE is also set, both have to accept an address, and the list goes first.',
    ...secretStringConfigHelper(),
  },
  relayerScreeningApiKey: {
    env: 'RELAYER_SCREENING_API_KEY',
    description: 'Key for RELAYER_SCREENING_URL, sent in the x-api-key header.',
    ...secretStringConfigHelper(),
  },
  relayerScreeningChain: {
    env: 'RELAYER_SCREENING_CHAIN',
    description: "Value of 'chain' in the requests to RELAYER_SCREENING_URL. They do not have it if it is not set.",
  },
  relayerScreeningVerificationHash: {
    env: 'RELAYER_SCREENING_VERIFICATION_HASH',
    description:
      "Value of 'verification_hash' in the requests to RELAYER_SCREENING_URL. They do not have it if it is not set.",
  },
  relayerScreeningMethod: {
    env: 'RELAYER_SCREENING_METHOD',
    description:
      "How to find the addresses to screen: 'simulateV1' for the target, the contracts that emit logs and those in " +
      "transfers of ETH and tokens, or 'trace' for also every other address that is called, which needs debug_traceCall " +
      'on ETHEREUM_DEBUG_HOSTS, or on ETHEREUM_HOSTS if that is not set.',
    ...enumConfigHelper([...SCREENING_METHODS], DEFAULT_RELAY_SCREENING_CONFIG.method),
  },
  relayerScreeningMaxAddresses: {
    env: 'RELAYER_SCREENING_MAX_ADDRESSES',
    description:
      'Most addresses that can take part in a call. The relayer does not execute one with more. At most ' +
      `${MAX_SCREENED_ADDRESSES}.`,
    ...numberConfigHelper(DEFAULT_RELAY_SCREENING_CONFIG.maxAddresses),
  },
  relayerScreeningTraceMaxGas: {
    env: 'RELAYER_SCREENING_TRACE_MAX_GAS',
    description:
      'Only for an L1 RPC that does not run JavaScript tracers, which the relayer needs to measure a call before it traces ' +
      'it. Traces without measuring them the transactions with this gas limit or less, and does not send the others. A ' +
      'call can make a trace take several GB of memory in the L1 client from 300000 gas on.',
    parseEnv: numberConfigHelper(0).parseEnv,
  },
};

/**
 * Creates a keystore with the relayer accounts set in the environment. Returns undefined if the relayer is off or no
 * accounts are set.
 * @throws RelayerConfigError if the accounts are incomplete or ambiguous.
 */
export function createKeyStoreForRelayer(
  config: RelayerAccountsConfig & Pick<RelayerAccountSourceConfig, 'web3SignerUrl'>,
): KeyStore | undefined {
  const privateKeys = config.relayerPublisherPrivateKeys ?? [];
  const addresses = config.relayerPublisherAddresses ?? [];
  const { relayerPayeeAddress: payee, web3SignerUrl } = config;

  if (config.relayerMode === 'off' || (privateKeys.length === 0 && addresses.length === 0)) {
    return undefined;
  }
  if (privateKeys.length > 0 && addresses.length > 0) {
    throw new RelayerConfigError('set either RELAYER_PUBLISHER_PRIVATE_KEYS or RELAYER_PUBLISHER_ADDRESSES, not both.');
  }
  if (addresses.length > 0 && !web3SignerUrl) {
    throw new RelayerConfigError('RELAYER_PUBLISHER_ADDRESSES needs a remote signer. Set WEB3_SIGNER_URL.');
  }

  // The accounts carry the signer URL because the keystore-level default is shared with the other roles.
  const publisher = web3SignerUrl ? addresses.map(address => ({ address, remoteSignerUrl: web3SignerUrl })) : [];
  return {
    schemaVersion: 1,
    relayer: { payee, publisher: privateKeys.length > 0 ? privateKeys.map(key => key.getValue()) : publisher },
  };
}

// The parsers leave the value out of their errors, since it can be a key pasted in the wrong setting.

function parseAddress(env: EnvVar, value: string, index?: number): EthAddress {
  const trimmed = value.trim();
  if (!EthAddress.isAddress(trimmed)) {
    throw new RelayerConfigError(`${describeSetting(env, index)} is not an L1 address.`);
  }
  return EthAddress.fromString(trimmed);
}

/** Says what to set instead of the values of earlier versions, which a node cannot take for others. */
const REMOVED_ROUTES: Record<string, string> = {
  private: "It is called 'protect' now",
  ordinary: "It is called 'public' now",
  none: "Remove it, and set RELAYER_MODE to 'collect', or to 'prove' to also ask for proofs that latency tips pay for",
};

function parseRoute(value: string): RelayRouteType {
  const removed = REMOVED_ROUTES[value.trim().toLowerCase()];
  if (removed) {
    throw new RelayerConfigError(`RELAYER_EXECUTION_ROUTE cannot be '${value.trim()}'. ${removed}.`);
  }
  return enumConfigHelper<RelayRouteType>([...RELAY_ROUTE_TYPES]).parseEnv!(value)!;
}

/** Parses an amount that the operator has to choose, so a blank one is not 0. */
function parseWei(env: EnvVar, value: string): bigint {
  if (value.trim() === '') {
    throw new RelayerConfigError(`${env} is empty. Set it to an amount in wei, which can be 0.`);
  }
  return bigintConfigHelper(0n).parseEnv!(value);
}

/** Returns no apps if there is nothing in the list, which only matters to a node that runs a relayer. */
function parseApps(env: EnvVar, value: string): AztecAddress[] {
  return splitList(value).map((entry, i) => parseApp(env, entry, i));
}

function parseApp(env: EnvVar, entry: string, index: number): AztecAddress {
  // The whole address, so that an L1 address is not taken for the app with the same number.
  const field = /^0x[0-9a-fA-F]{64}$/.test(entry) ? BigInt(entry) : 0n;
  // No contract can have the address that stands for a call without a sender, so it would not match any request.
  if (field === 0n || field >= Fr.MODULUS || field === AztecAddress.NULL_MSG_SENDER.toBigInt()) {
    throw new RelayerConfigError(`${describeSetting(env, index)} is not the address of an L2 app.`);
  }
  return AztecAddress.fromBigIntUnsafe(field);
}

function parseTimingByApp(value: string): AppTiming[] {
  const env = 'RELAYER_EXECUTION_TIMING_BY_APP';
  return splitList(value).map((entry, i) => {
    const [address, name, ...rest] = entry.split(':').map(part => part.trim());
    const timing = RELAY_TIMINGS.find(timing => timing === name);
    if (!timing || rest.length > 0) {
      throw new RelayerConfigError(
        `${describeSetting(env, i)} is not an app and its timing. Write each as <address>:<timing>, with one of ` +
          `${RELAY_TIMINGS.join(', ')}.`,
      );
    }
    return { app: parseApp(env, address, i), timing };
  });
}

function parsePortals(env: EnvVar, value: string): EthAddress[] {
  return splitList(value).map((entry, i) => {
    const portal = entry.startsWith('0x') && EthAddress.isAddress(entry) ? EthAddress.fromString(entry) : undefined;
    if (!portal || portal.isZero()) {
      throw new RelayerConfigError(`${describeSetting(env, i)} is not the L1 address of a portal.`);
    }
    return portal;
  });
}

/** Splits a list by its commas. Keeps the empty entries, unless all of them are. */
function splitList(value: string): string[] {
  const entries = value.split(',').map(entry => entry.trim());
  return entries.some(entry => entry !== '') ? entries : [];
}

function parseExecutionAuthorityId(value: string, index: number): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RelayerConfigError(`${describeSetting('RELAYER_EXECUTION_AUTHORITY_IDS', index)} is not an ID.`);
  }
  return Number(trimmed);
}

function parsePrivateKey(env: EnvVar, value: string, index?: number): EthPrivateKey {
  const key = tryParsePrivateKey(value);
  if (!key) {
    throw new RelayerConfigError(`${describeSetting(env, index)} is not a valid private key.`);
  }
  return key;
}

/** Returns undefined if the text is not the private key of an L1 account. */
export function tryParsePrivateKey(value: string): EthPrivateKey | undefined {
  const { success, data } = ethPrivateKeySchema.safeParse(`0x${value.trim().replace(/^0x/, '')}`);
  return success && isOnCurve(data) ? data : undefined;
}

function isOnCurve(privateKey: EthPrivateKey): boolean {
  try {
    privateKeyToAddress(privateKey);
    return true;
  } catch {
    return false;
  }
}

function describeSetting(env: EnvVar, index?: number): string {
  return index === undefined ? env : `entry ${index + 1} of ${env}`;
}
