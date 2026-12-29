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
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { privateKeyToAddress } from 'viem/accounts';

import { RelayerConfigError } from './errors.js';
import { DEFAULT_OXIDE_LOOKUP_CONFIG, MAX_OXIDE_LOOKUP_CONFIG } from './oxide-config.js';
import { DEFAULT_PARTIAL_PROOFS_PROVING_TIME_S } from './partial-proofs-config.js';
import { DEFAULT_BUNDLE_SIMULATION_MAX_GAS, DEFAULT_PROOF_BUNDLES_MIN_WINDOW_SHARE } from './proof-bundles-config.js';
import {
  DEFAULT_RELAY_SCREENING_CONFIG,
  MAX_SCREENED_ADDRESSES,
  SCREENING_METHODS,
  type ScreeningMethod,
} from './screening-config.js';
import { DEFAULT_RELAY_SETTLEMENT_CONFIG } from './settlement-config.js';
import { DEFAULT_RELAY_WORKER_CONFIG, RELAY_TIMINGS, type RelayTiming } from './worker-config.js';

export { RelayerConfigError } from './errors.js';

/**
 * How the relayer sends the transactions that execute requests:
 * - `private`: only to a private endpoint, which does not show them before they are mined.
 * - `ordinary`: through the L1 RPC of the node, where anyone can see and copy them. Not available on mainnet.
 * - `none`: it does not execute requests, and only gets paid for what it is owed.
 */
export type RelayRouteType = (typeof RELAY_ROUTE_TYPES)[number];

export const RELAY_ROUTE_TYPES = ['private', 'builders', 'ordinary', 'none'] as const;

/** Settings of the relayer. Everything else that it needs comes from the node. */
export type RelayerConfig = {
  /** Whether the node runs a relayer. */
  relayerEnabled: boolean;
  /** Name of the relayer in its metrics. By default, one that depends on its deployment, payee and provers. */
  relayerId?: string;
  /** Whether to add up what the operator earns and pays. */
  relayerAccountingEnabled: boolean;
  /** L1 contract that holds the funds of relay requests. */
  relayerVaultAddress?: EthAddress;
  /** L1 address that receives what the relayer earns. */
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
  /** Key that signs the requests to the private endpoint. The relayer creates and keeps one if it is not set. */
  relayerPrivateRpcAuthKey?: SecretValue<EthPrivateKey>;
  /** Whether Flashbots should pay the gas refunds of that key to the payee. Defaults to only if the relayer created it. */
  relayerPrivateRpcDelegateRefunds?: boolean;
  /** Least that the relayer has to earn with an execution, in wei. */
  relayerMinProfitWei?: bigint;
  /** When the relayer can execute a request. */
  relayerExecutionTiming: RelayTiming;
  /** Most that the relayer can have committed to executions at once, in wei. Optional with the timing `l1-checkpoint`. */
  relayerMaxInFlightWei?: bigint;
  /** How long to try to execute a request, in seconds. */
  relayerMonitoringWindowS: number;
  /** Time to wait after a failure of L1 or of the node, in milliseconds. Doubles with each one in a row. */
  relayerRetryInitialDelayMs: number;
  relayerRetryMaxDelayMs: number;
  /** IDs of the executors in the vault that the relayer uses. */
  relayerExecutionAuthorityIds: number[];
  /** L2 apps whose requests the relayer executes. All of them if it is not set. */
  relayerAllowedApps?: AztecAddress[];
  /** Whether to execute the requests that leave no arguments to the relayer. */
  relayerVanillaEnabled: boolean;
  /** Whether to call the L1 contracts that have the arguments of some requests. */
  relayerL1ResolversEnabled: boolean;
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
  /** Whether to ask the prover of the node to prove part of an epoch when latency tips pay for it. */
  relayerPartialProofsEnabled: boolean;
  /** Least that the operator has to earn with such a proof, in wei. */
  relayerPartialProofsMinProfitWei?: bigint;
  /** Time that the prover takes to prove part of an epoch, in seconds. */
  relayerPartialProofsProvingTimeS: number;
  /** L2 apps whose latency tips can pay for such a proof. Defaults to the ones whose requests the relayer executes. */
  proverLatencyTipsAllowedApps?: AztecAddress[];
  /** Whether to offer the proofs of the node to the L1 builders in bundles with an exit. */
  relayerProofBundlesEnabled: boolean;
  /** Part of the submission window that has to be left to offer the proof of a whole epoch. */
  relayerProofBundlesMinWindowShare: number;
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
  | 'relayerEnabled'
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
  proverNodeSameBlockPublish?: 'off' | 'on';
};

/** Setting of the node that says where it stores its data. */
export type RelayerStorageConfig = { dataDirectory?: string };

export const relayerConfigMappings: ConfigMappingsType<RelayerConfig> = {
  relayerEnabled: {
    env: 'RELAYER_ENABLED',
    description: 'Whether to run a relayer in the node.',
    ...booleanConfigHelper(false),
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
      'L1 address that receives what the relayer earns. Required to run a relayer, unless the keystore sets it.',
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
      "How to send the transactions that execute requests: 'private' for only to RELAYER_PRIVATE_RPC_URL, 'builders' for " +
      'only to the builders in L1_BUILDER_IDS with the exit use, each transaction to all of them at the same time ' +
      '(experimental). Without that setting on Ethereum mainnet, those are all the default builders of this release: ' +
      'Titan, BuilderNet, Quasar, Bombora and Eureka, which then see every execution before it is on L1. A list replaces ' +
      "them. Use 'ordinary' to send through the L1 RPC of the node, which is not available on mainnet, or 'none' to only " +
      'settle requests and collect what the relayer is owed.',
    ...enumConfigHelper<RelayRouteType>([...RELAY_ROUTE_TYPES], 'private'),
  },
  relayerPrivateRpcUrl: {
    env: 'RELAYER_PRIVATE_RPC_URL',
    description:
      'URL of a private endpoint with eth_sendPrivateTransaction, for the private route. Defaults to the relay of ' +
      'Flashbots on mainnet and Sepolia, and is required on other L1 chains. An empty value is an error.',
    ...secretStringConfigHelper(),
    parseEmptyEnv: true,
  },
  relayerPrivateRpcFast: {
    env: 'RELAYER_PRIVATE_RPC_FAST',
    description:
      'Whether to ask the private endpoint for the fast mode of Flashbots Protect, which shares each transaction ' +
      'with all registered builders and with searchers in secure enclaves. True for the private route if it is not set.',
    // Not marked as a boolean, so that its flag takes a value and can turn it off.
    parseEnv: booleanConfigHelper().parseEnv,
  },
  relayerPrivateRpcMaxBlocks: {
    env: 'RELAYER_PRIVATE_RPC_MAX_BLOCKS',
    description:
      'Most consecutive L1 blocks, from the next one on, in which the private endpoint can include each execution. 3 for ' +
      'the private route if it is not set. From 1 to 25, which is how long Flashbots tries, and not a limit of L1: ' +
      'other endpoints can have others.',
    parseEnv: numberConfigHelper(0).parseEnv,
  },
  relayerPrivateRpcAuthKey: {
    env: 'RELAYER_PRIVATE_RPC_AUTH_KEY',
    description:
      'Private key that signs the requests to the private endpoint, and identifies the relayer there. Use a new key ' +
      'without funds, which no account of the node has. If it is not set, the relayer creates one and keeps it in ' +
      'DATA_DIRECTORY.',
    parseEnv: (val: string) => new SecretValue(parsePrivateKey('RELAYER_PRIVATE_RPC_AUTH_KEY', val)),
  },
  relayerPrivateRpcDelegateRefunds: {
    env: 'RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS',
    description:
      'Whether to ask Flashbots to pay the gas refunds of the relayer to its payee, in place of whoever got them before. ' +
      'If it is not set, only when RELAYER_PRIVATE_RPC_AUTH_KEY is not set either.',
    parseEnv: booleanConfigHelper().parseEnv,
  },
  relayerMinProfitWei: {
    env: 'RELAYER_MIN_PROFIT_WEI',
    description:
      'Least that an execution has to earn at current prices, in wei, after its cost and that of its settlement, for ' +
      'the relayer to send it. Required to execute requests.',
    parseEnv: (val: string) => parseWei('RELAYER_MIN_PROFIT_WEI', val),
  },
  relayerExecutionTiming: {
    env: 'RELAYER_EXECUTION_TIMING',
    description:
      "When to execute a request: 'l1-checkpoint' for once its block is in a checkpoint that was mined on L1, " +
      "'l2-block' for once an L2 block has it, or 'mempool' for before any block has it. With the last two, others can " +
      'make the relayer lose what executions cost, and it needs RELAYER_MAX_IN_FLIGHT_WEI.',
    ...enumConfigHelper([...RELAY_TIMINGS], DEFAULT_RELAY_WORKER_CONFIG.timing),
  },
  relayerMaxInFlightWei: {
    env: 'RELAYER_MAX_IN_FLIGHT_WEI',
    description:
      'Most that the relayer can have committed at once to executions, in wei. Each one counts until it is mined and its ' +
      "request is proven on L1, even if it reverted. Required with the timings 'l2-block' and 'mempool', and there is no " +
      'limit without it. It does not limit what the relayer can lose over time.',
    parseEnv: bigintConfigHelper(0n).parseEnv,
  },
  relayerMonitoringWindowS: {
    env: 'RELAYER_MONITORING_WINDOW_S',
    description:
      'How long to try to execute a request, in seconds since the L2 block that its transaction was built on.',
    ...numberConfigHelper(DEFAULT_RELAY_WORKER_CONFIG.monitoringWindowS),
  },
  relayerRetryInitialDelayMs: {
    env: 'RELAYER_RETRY_INITIAL_DELAY_MS',
    description:
      'Time to wait before trying a request again after a failure of L1 or of the node, in milliseconds. Doubles with ' +
      'each failure in a row.',
    ...numberConfigHelper(DEFAULT_RELAY_WORKER_CONFIG.initialRetryDelayMs),
  },
  relayerRetryMaxDelayMs: {
    env: 'RELAYER_RETRY_MAX_DELAY_MS',
    description: 'Longest time to wait before trying a request again after a failure, in milliseconds.',
    ...numberConfigHelper(DEFAULT_RELAY_WORKER_CONFIG.maxRetryDelayMs),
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
  relayerAppServersEnabled: {
    env: 'RELAYER_APP_SERVERS_ENABLED',
    description:
      'Whether to execute the requests whose arguments come from a server that their app chooses, or from a gateway that ' +
      'an L1 contract chooses. Those servers see the IP address of the node and which requests it is about to execute.',
    ...booleanConfigHelper(false),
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
    ...booleanConfigHelper(false),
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
  relayerPartialProofsEnabled: {
    env: 'RELAYER_PARTIAL_PROOFS_ENABLED',
    description:
      'Whether the prover of this node also proves part of an epoch when the latency tips of relay requests pay for the ' +
      'L1 transactions. Needs a prover node in the same node, with two publisher accounts or more.',
    ...booleanConfigHelper(false),
  },
  relayerPartialProofsMinProfitWei: {
    env: 'RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI',
    description:
      'Least that a proof of part of an epoch has to earn after the most that its L1 transactions can cost, in wei. Does ' +
      'not include the work of the prover. Required with RELAYER_PARTIAL_PROOFS_ENABLED.',
    parseEnv: (val: string) => parseWei('RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI', val),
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
      'Experimental. Whether the prover of this node first offers each proof to L1 builders in a private bundle with the ' +
      'relay requests that wait for it, so that all land in the same L1 block. If they do not, the proof is sent as usual. ' +
      'Needs a prover node in the same node. They go to the builders in L1_BUILDER_IDS with the joint use or, without that ' +
      'setting on Ethereum mainnet, to all the default builders of this release, which then see each proof and request first.',
    ...booleanConfigHelper(false),
  },
  relayerProofBundlesMinWindowShare: {
    env: 'RELAYER_PROOF_BUNDLES_MIN_WINDOW_SHARE',
    description:
      'Part of the time that L1 takes proofs of an epoch that has to be left for a proof that the prover has to send to go ' +
      'to private endpoints first, from 0 to 1. With less time left, it is sent as usual at once. Also applies to ' +
      'PROVER_NODE_PROOF_ROUTE.',
    ...floatConfigHelper(DEFAULT_PROOF_BUNDLES_MIN_WINDOW_SHARE),
  },
  relayerBundleSimulationMaxGas: {
    env: 'RELAYER_BUNDLE_SIMULATION_MAX_GAS',
    description:
      'Most gas that the relayer asks the L1 RPC to simulate at once for RELAYER_PROOF_BUNDLES_ENABLED: the gas limits of ' +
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
 * Creates a keystore with the relayer accounts set in the environment. Returns undefined if the relayer is disabled or
 * no accounts are set.
 * @throws RelayerConfigError if the accounts are incomplete or ambiguous.
 */
export function createKeyStoreForRelayer(
  config: RelayerAccountsConfig & Pick<RelayerAccountSourceConfig, 'web3SignerUrl'>,
): KeyStore | undefined {
  const privateKeys = config.relayerPublisherPrivateKeys ?? [];
  const addresses = config.relayerPublisherAddresses ?? [];
  const { relayerPayeeAddress: payee, web3SignerUrl } = config;

  if (!config.relayerEnabled || (privateKeys.length === 0 && addresses.length === 0)) {
    return undefined;
  }
  if (privateKeys.length > 0 && addresses.length > 0) {
    throw new RelayerConfigError('set either RELAYER_PUBLISHER_PRIVATE_KEYS or RELAYER_PUBLISHER_ADDRESSES, not both.');
  }
  if (addresses.length > 0 && !web3SignerUrl) {
    throw new RelayerConfigError('RELAYER_PUBLISHER_ADDRESSES needs a remote signer. Set WEB3_SIGNER_URL.');
  }
  if (!payee) {
    throw new RelayerConfigError('set RELAYER_PAYEE_ADDRESS to the L1 address that receives what the relayer earns.');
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

/** Parses an amount that the operator has to choose, so a blank one is not 0. */
function parseWei(env: EnvVar, value: string): bigint {
  if (value.trim() === '') {
    throw new RelayerConfigError(`${env} is empty. Set it to an amount in wei, which can be 0.`);
  }
  return bigintConfigHelper(0n).parseEnv!(value);
}

/** Returns no apps if there is nothing in the list, which only matters to a node that runs a relayer. */
function parseApps(env: EnvVar, value: string): AztecAddress[] {
  return splitList(value).map((entry, i) => {
    // The whole address, so that an L1 address is not taken for the app with the same number.
    const field = /^0x[0-9a-fA-F]{64}$/.test(entry) ? BigInt(entry) : 0n;
    // No contract can have the address that stands for a call without a sender, so it would not match any request.
    if (field === 0n || field >= Fr.MODULUS || field === AztecAddress.NULL_MSG_SENDER.toBigInt()) {
      throw new RelayerConfigError(`${describeSetting(env, i)} is not the address of an L2 app.`);
    }
    return AztecAddress.fromBigIntUnsafe(field);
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
