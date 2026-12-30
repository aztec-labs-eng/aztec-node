import { compactArray, times, uniqueBy } from '@aztec-labs/foundation/collection';
import type { EnvVar } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { KeystoreManager } from '@aztec-labs/node-keystore';
import {
  RELAY_DEFAULT_DEPLOYMENTS,
  type RelayManifest,
  type RelayRollup,
  describeRollup,
  getDefaultRelayDeployment,
} from '@aztec-labs/relay-lib';
import type { RelayerVault } from '@aztec-labs/stdlib/interfaces/server';

import { AllowedApps } from './allowed-apps.js';
import type { AllowedHosts } from './allowed-hosts.js';
import {
  type RelayerAccountSourceConfig,
  type RelayerAccountsConfig,
  type RelayerConfig,
  RelayerConfigError,
  type RelayerL1Config,
  type RelayerProverConfig,
  type RelayerStorageConfig,
} from './config.js';
import { describeError } from './errors.js';
import { type ExecutionPolicy, resolveExecutionPolicy } from './execution-policy.js';
import { resolveMaxInFlightWei } from './in-flight-config.js';
import { getInactiveSettings } from './inactive-settings.js';
import type { BuildersDeps } from './l1-builders.js';
import { type OxideLookupConfig, resolveOxideLookupConfig } from './oxide-config.js';
import {
  type NodeProver,
  type PartialProofsConfig,
  resolvePartialProofsConfig,
  resolveProofExitShare,
} from './partial-proofs-config.js';
import { type ProofBundlesSettings, resolveProofBundlesConfig } from './proof-bundles-config.js';
import { resolveRelayerId } from './relayer-identity.js';
import { type RelayerMode, getRelayerWork } from './relayer-mode.js';
import { assertNoRemovedSettings } from './removed-settings.js';
import { type RelayScreeningConfig, resolveRelayScreeningConfig } from './screening-config.js';
import { type RelaySenderConfig, resolveRelaySenderConfig } from './sender-config.js';
import { type RelaySettlementConfig, resolveRelaySettlementConfig } from './settlement-config.js';
import { type RelayWorkerConfig, checkExecutionAuthorityIds, resolveRelayWorkerConfig } from './worker-config.js';

/** Accounts of a relayer that is not off, once checked. */
export type RelayerAccounts = {
  /** L1 address that receives what the relayer earns. */
  payee: EthAddress;
  /** L1 accounts that send the transactions of the relayer. No other role of the node uses them. */
  publishers: EthAddress[];
};

/** Where the relayer looks for the arguments that some requests leave to it. */
export type RelayLookupConfig = {
  l1Resolvers: boolean;
  /** Servers that L1 resolvers can ask for data from. */
  gateways: boolean;
  appServers: boolean;
  /** Where the requests to servers that strangers choose can go. */
  allowedHosts: AllowedHosts;
  /** Unset if the relayer does not finalize withdrawals from Oxide. */
  oxide?: OxideLookupConfig;
};

/** Whose transactions the relayer adds up, to know what the operator pays. */
export type RelayAccountingConfig = {
  /** L1 accounts of the relayer and, if the node proves, of its prover. */
  accounts: EthAddress[];
  /** The prover whose proofs those accounts send, if the node proves. */
  ownProverId?: EthAddress;
  /** Whether the relayer earns the tips of a prover that is not in the node, so it cannot know what its proofs cost. */
  hasOtherProvers: boolean;
};

/** What a relayer that executes requests needs for it. */
export type ExecutionSettings = {
  /** Says which requests the relayer executes, and when. */
  policy: ExecutionPolicy;
  worker: RelayWorkerConfig;
  sender: RelaySenderConfig;
  lookups: RelayLookupConfig;
} & ProofBundlesSettings;

/**
 * Settings of a relayer that is not off, once checked. Each kind of work that its mode does not have is missing, so
 * nothing else has to look at the mode. The vault is apart, since the node has to know its rollup first.
 */
export type RelayerSettings = RelayerAccounts & {
  mode: Exclude<RelayerMode, 'off'>;
  /** Name of the relayer in its metrics. Unset if the operator did not choose one. */
  id?: string;
  /** Unset if the relayer does not add up what the operator earns and pays. */
  accounting?: RelayAccountingConfig;
  /** IDs of the executors in the vault that the relayer uses. */
  executionAuthorityIds: number[];
  /**
   * Most that the node can have committed at once to executions and to partial proofs, in wei. Unset if the relayer starts
   * no new work.
   */
  maxInFlightWei?: bigint;
  /** Unset if the relayer does not execute requests. */
  execution?: ExecutionSettings;
  /** Unset if the relayer does not look at the addresses that take part in its calls, nor at who else it pays. */
  screening?: RelayScreeningConfig;
  settlement: RelaySettlementConfig;
  /** Whether the prover can offer a proof in the same block as the proposal of its last checkpoint. */
  provesNextCheckpoint?: boolean;
  /** Unset if the relayer does not ask for proofs. */
  partialProofs?: PartialProofsConfig;
  /** Set if exits can pay for those proofs too. How much of what they are worth counts to start one. */
  exitShare?: number;
  /** Whether to measure the exits that more of those proofs would make possible. */
  measuresExits?: boolean;
  /** Names of the settings that the operator changed, and that do nothing with this mode. */
  inactive: EnvVar[];
};

/**
 * Checks everything about the configuration of the relayer that does not need L1 or a remote signer. Returns undefined
 * if the relayer is off.
 * @param keyStoreManager - The accounts of all the roles of the node.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveRelayerSettings(
  config: RelayerConfig & RelayerAccountSourceConfig & RelayerStorageConfig & RelayerL1Config & RelayerProverConfig,
  keyStoreManager: KeystoreManager | undefined,
  buildersDeps: BuildersDeps = {},
): RelayerSettings | undefined {
  assertNoRemovedSettings();
  const { relayerMode: mode } = config;
  if (mode === 'off') {
    return undefined;
  }
  const { executes, provesForTips } = getRelayerWork(mode);

  const accounts = resolveRelayerAccounts(config, keyStoreManager);
  if (!config.dataDirectory) {
    throw new RelayerConfigError(
      'set DATA_DIRECTORY. The relayer records its L1 transactions there, so that it does not repeat them after a restart.',
    );
  }
  const id = resolveRelayerId(config.relayerId);
  const prover = getNodeProver(config.proverId, keyStoreManager);
  const settlement = resolveRelaySettlementConfig(config, prover?.id);
  const screening = resolveRelayScreeningConfig(config);
  const execution = executes
    ? resolveExecutionSettings(
        config,
        { payee: accounts.payee, accounts: keyStoreManager!.getAllAddresses() },
        buildersDeps,
      )
    : undefined;
  return {
    ...accounts,
    mode,
    id,
    accounting: config.relayerAccountingEnabled ? resolveAccounting(config, accounts, settlement, prover) : undefined,
    executionAuthorityIds: checkExecutionAuthorityIds(config.relayerExecutionAuthorityIds),
    maxInFlightWei: executes || provesForTips ? resolveMaxInFlightWei(config) : undefined,
    execution,
    screening,
    settlement,
    provesNextCheckpoint: provesForTips && config.proverNodeSameBlockPublish === 'on',
    partialProofs: provesForTips
      ? resolvePartialProofsConfig(config, resolveTipApps(config), settlement.proverIds, prover)
      : undefined,
    exitShare:
      execution && provesForTips && config.relayerPartialProofsExits === 'guarded'
        ? resolveProofExitShare(config, execution, buildersDeps.builders)
        : undefined,
    measuresExits: executes && provesForTips && config.relayerPartialProofsExits === 'measure',
    inactive: getInactiveSettings(config),
  };
}

function resolveExecutionSettings(
  config: RelayerConfig & RelayerL1Config & RelayerProverConfig,
  accounts: { payee: EthAddress; accounts: EthAddress[] },
  buildersDeps: BuildersDeps,
): ExecutionSettings {
  const policy = resolveExecutionPolicy(config);
  const sender = resolveRelaySenderConfig(config, accounts, buildersDeps);
  const transport = sender.route.type === 'builders' ? sender.route.transport : undefined;
  return {
    policy,
    worker: resolveRelayWorkerConfig({
      monitoringWindowS: config.relayerMonitoringWindowS,
      executionAuthorityIds: config.relayerExecutionAuthorityIds,
    }),
    sender,
    lookups: {
      l1Resolvers: config.relayerL1ResolversEnabled,
      gateways: config.relayerL1ResolversEnabled && config.relayerCcipReadEnabled,
      appServers: config.relayerAppServersEnabled,
      allowedHosts: policy.rules.hosts,
      oxide: config.relayerOxideEnabled
        ? resolveOxideLookupConfig({
            attestationTimeoutMs: config.relayerOxideAttestationTimeoutMs,
            finalizationTimeoutMs: config.relayerOxideFinalizationTimeoutMs,
          })
        : undefined,
    },
    ...resolveProofBundlesConfig(config, accounts, { ...buildersDeps, transport }),
  };
}

/** Returns the apps whose latency tips can pay for proofs, which are those of the executions unless they have a list. */
function resolveTipApps({ proverLatencyTipsAllowedApps: tipApps, relayerAllowedApps: apps }: RelayerConfig) {
  return tipApps
    ? AllowedApps.fromSetting('PROVER_LATENCY_TIPS_ALLOWED_APPS', tipApps)
    : AllowedApps.fromSetting('RELAYER_ALLOWED_APPS', apps);
}

function resolveAccounting(
  { enableProverNode: isProving }: RelayerProverConfig,
  { publishers }: RelayerAccounts,
  { proverIds }: RelaySettlementConfig,
  prover: NodeProver | undefined,
): RelayAccountingConfig {
  const own = isProving ? prover : undefined;
  return {
    accounts: uniqueBy([...publishers, ...(own?.publishers ?? [])], String),
    ownProverId: own?.id,
    hasOtherProvers: proverIds.some(id => !own?.id.equals(id)),
  };
}

/** Returns the prover in the accounts of the node, with the ID with which it proves, or undefined if they have none. */
function getNodeProver(
  configured: EthAddress | undefined,
  keyStoreManager: KeystoreManager | undefined,
): NodeProver | undefined {
  const prover = createSigners('prover', () => keyStoreManager?.createProverSigners());
  const publishers = prover?.signers.map(({ address }) => address) ?? [];
  const id = prover && (prover.id ?? (configured?.isZero() ? undefined : configured) ?? publishers.at(0));
  return id && { id, publishers };
}

/**
 * Returns the vault that a relayer works with: the one that the operator set, or else the default of this release
 * for the rollup of the node. The prover next to the relayer has to use the same one.
 * @param payee - The payee of the relayer, which cannot be the vault.
 * @param rollup - The rollup of the node.
 * @param defaults - Where to look for the default.
 * @throws RelayerConfigError with the setting to fix, also if there is no default.
 */
export function resolveRelayerVault(
  config: RelayerAccountsConfig & RelayerAccountSourceConfig,
  payee: EthAddress,
  rollup: RelayRollup,
  defaults: readonly RelayManifest[] = RELAY_DEFAULT_DEPLOYMENTS,
): RelayerVault {
  const configured = getConfiguredVault(config);
  const address = configured ?? getDefaultRelayDeployment(rollup, defaults)?.vault;
  if (!address) {
    throw new RelayerConfigError(
      `set RELAYER_VAULT_ADDRESS to the L1 address of the relay vault. This release has no default for ` +
        `${describeRollup(rollup)}.`,
    );
  }
  checkPayeeIsNotVault(config, payee, address);
  return { address, source: configured ? 'setting' : 'default' };
}

/** Returns the vault that the operator set, if any. */
function getConfiguredVault({ relayerVaultAddress }: RelayerAccountsConfig): EthAddress | undefined {
  if (relayerVaultAddress?.isZero()) {
    throw new RelayerConfigError(
      'RELAYER_VAULT_ADDRESS is empty or zero. Set it to the L1 address of the relay vault, or remove it to use the ' +
        'default of this release for the rollup, if there is one.',
    );
  }
  return relayerVaultAddress;
}

/**
 * Checks that the payee of the relayer is not its vault.
 * @throws RelayerConfigError with the setting to fix.
 */
export function checkPayeeIsNotVault(config: RelayerAccountSourceConfig, payee: EthAddress, vault: EthAddress): void {
  if (payee.equals(vault)) {
    throw new RelayerConfigError(
      `${getPayeeSetting(config)} is the relay vault, from RELAYER_VAULT_ADDRESS or the default of this release. The ` +
        'vault cannot be paid, so set another payee.',
    );
  }
}

function getPayeeSetting({ keyStoreDirectory }: RelayerAccountSourceConfig): string {
  return keyStoreDirectory ? "'relayer.payee' in the keystore" : 'RELAYER_PAYEE_ADDRESS';
}

/**
 * Checks the accounts of a relayer that is not off, and its vault if the operator set one.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveRelayerAccounts(
  config: RelayerAccountsConfig & RelayerAccountSourceConfig & Pick<RelayerProverConfig, 'proverId'>,
  keyStoreManager: KeystoreManager | undefined,
): RelayerAccounts {
  const { executes } = getRelayerWork(config.relayerMode);
  const vault = getConfiguredVault(config);
  const accounts = createSigners('relayer.publisher', () => keyStoreManager?.createRelayerSigners());
  checkAccountSource(config, accounts !== undefined);
  if (!accounts || accounts.signers.length === 0) {
    throw new RelayerConfigError(
      config.keyStoreDirectory
        ? "add a 'relayer' with a 'publisher' to the keystore in KEY_STORE_DIRECTORY."
        : 'the relayer has no L1 accounts. Set RELAYER_PUBLISHER_PRIVATE_KEYS, set RELAYER_PUBLISHER_ADDRESSES and ' +
          "WEB3_SIGNER_URL, or add a 'relayer' to a keystore in KEY_STORE_DIRECTORY.",
    );
  }

  // Without executions, all that it earns is for a prover, which gets it at its ID anyway.
  const payee =
    accounts.payee ??
    config.relayerPayeeAddress ??
    (executes ? undefined : getNodeProver(config.proverId, keyStoreManager)?.id);
  if (!payee) {
    throw new RelayerConfigError(
      `set ${getPayeeSetting(config)} to the L1 address that receives what the relayer earns.` +
        (executes ? '' : ' It can only be missing if the node has the accounts of a prover, whose ID is used then.'),
    );
  }
  if (payee.isZero()) {
    throw new RelayerConfigError(`${getPayeeSetting(config)} is the zero address.`);
  }
  if (vault) {
    checkPayeeIsNotVault(config, payee, vault);
  }
  if (config.relayerPayeeAddress && !config.relayerPayeeAddress.equals(payee)) {
    throw new RelayerConfigError(
      `RELAYER_PAYEE_ADDRESS is ${config.relayerPayeeAddress} but 'relayer.payee' in the keystore is ${payee}. ` +
        'Remove one, or make them equal.',
    );
  }

  const publishers = accounts.signers.map(signer => signer.address);
  checkPublishersAreDedicated(config, publishers, keyStoreManager!);
  return { payee, publishers };
}

/** Rejects accounts set in the environment that the node does not read because it has a keystore directory. */
function checkAccountSource(config: RelayerAccountsConfig & RelayerAccountSourceConfig, isInKeyStore: boolean): void {
  const ignored = [
    config.relayerPublisherPrivateKeys?.length ? 'RELAYER_PUBLISHER_PRIVATE_KEYS' : undefined,
    config.relayerPublisherAddresses?.length ? 'RELAYER_PUBLISHER_ADDRESSES' : undefined,
  ].find(setting => setting !== undefined);
  if (config.keyStoreDirectory && ignored) {
    throw new RelayerConfigError(
      `${ignored} has no effect when KEY_STORE_DIRECTORY is set. ` +
        (isInKeyStore
          ? "Remove it, since the keystore already has a 'relayer'."
          : "Move the accounts to 'relayer.publisher' in the keystore."),
    );
  }
}

/** Rejects publishers that are repeated, or that another role uses. */
function checkPublishersAreDedicated(
  config: RelayerAccountsConfig & RelayerAccountSourceConfig,
  publishers: EthAddress[],
  keyStoreManager: KeystoreManager,
): void {
  const setting = config.keyStoreDirectory
    ? "'relayer.publisher' in the keystore"
    : config.relayerPublisherPrivateKeys?.length
      ? 'RELAYER_PUBLISHER_PRIVATE_KEYS'
      : 'RELAYER_PUBLISHER_ADDRESSES';

  const repeated = publishers.find((publisher, i) => publishers.findIndex(other => other.equals(publisher)) !== i);
  if (repeated) {
    throw new RelayerConfigError(`${setting} has the account ${repeated} more than once.`);
  }

  for (const { role, accounts } of getOtherRoles(keyStoreManager)) {
    const shared = publishers.find(publisher => accounts.some(account => account.equals(publisher)));
    if (shared) {
      throw new RelayerConfigError(
        `${setting} has the account ${shared}, which is also used by ${role}. Give the relayer its own accounts.`,
      );
    }
  }
}

/** Returns the L1 accounts of the roles of the node other than the relayer. */
function getOtherRoles(keyStoreManager: KeystoreManager): { role: string; accounts: EthAddress[] }[] {
  const roles = [
    {
      role: 'a validator',
      signers: createSigners('validators', () =>
        times(keyStoreManager.getValidatorCount(), i => keyStoreManager.createAttesterSigners(i)).flat(),
      ),
    },
    {
      role: 'a validator',
      signers: createSigners('validators', () => keyStoreManager.createAllValidatorPublisherSigners()),
    },
    { role: 'the prover', signers: createSigners('prover', () => keyStoreManager.createProverSigners()?.signers) },
    { role: 'the slasher', signers: createSigners('slasher', () => keyStoreManager.createSlasherSigners()) },
    {
      role: 'the funding account',
      signers: createSigners('fundingAccount', () => [keyStoreManager.createFundingSigner()]),
    },
  ];
  return roles.map(({ role, signers }) => ({ role, accounts: compactArray(signers ?? []).map(s => s.address) }));
}

function createSigners<T>(keyStoreField: string, create: () => T): T {
  try {
    return create();
  } catch (err) {
    throw new RelayerConfigError(`cannot load '${keyStoreField}' from the keystore: ${describeError(err)}`, {
      cause: err,
    });
  }
}
