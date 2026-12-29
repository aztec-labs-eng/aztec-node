import { compactArray, times, uniqueBy } from '@aztec-labs/foundation/collection';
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
import type { BuildersDeps } from './l1-builders.js';
import { type OxideLookupConfig, resolveOxideLookupConfig } from './oxide-config.js';
import { type PartialProofsConfig, resolvePartialProofsConfig } from './partial-proofs-config.js';
import { type ProofBundlesConfig, resolveProofBundlesConfig } from './proof-bundles-config.js';
import { resolveRelayerId } from './relayer-identity.js';
import { type RelayScreeningConfig, resolveRelayScreeningConfig } from './screening-config.js';
import { type RelaySenderConfig, resolveRelaySenderConfig } from './sender-config.js';
import { type RelaySettlementConfig, resolveRelaySettlementConfig } from './settlement-config.js';
import { type RelayWorkerConfig, resolveRelayWorkerConfig } from './worker-config.js';

/** Accounts of an enabled relayer, once checked. */
export type RelayerAccounts = {
  /** L1 address that receives what the relayer earns. */
  payee: EthAddress;
  /** L1 accounts that send the transactions of the relayer. No other role of the node uses them. */
  publishers: EthAddress[];
};

/** Where the relayer looks for the arguments that some requests leave to it. */
export type RelayLookupConfig = {
  l1Resolvers: boolean;
  /** Includes the gateways of L1 resolvers. */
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

/** Settings of an enabled relayer, once checked. Its vault is apart, since the node has to know its rollup first. */
export type RelayerSettings = RelayerAccounts & {
  /** Name of the relayer in its metrics. Unset if the operator did not choose one. */
  id?: string;
  /** Unset if the relayer does not add up what the operator earns and pays. */
  accounting?: RelayAccountingConfig;
  /** Says which requests the relayer executes. */
  policy: ExecutionPolicy;
  worker: RelayWorkerConfig;
  /** Unset if the relayer does not execute requests. */
  sender?: RelaySenderConfig;
  /** Most that the relayer can have committed to executions at once, in wei. Unset if nothing limits it. */
  maxInFlightWei?: bigint;
  /** Unset if the relayer does not look at the addresses that take part in its calls, nor at who else it pays. */
  screening?: RelayScreeningConfig;
  lookups: RelayLookupConfig;
  settlement: RelaySettlementConfig;
  /** Whether the prover can offer a proof in the same block as the proposal of its last checkpoint. */
  provesNextCheckpoint?: boolean;
  /** Unset if the relayer does not ask for proofs. */
  partialProofs?: PartialProofsConfig;
  /** Unset if the prover does not offer its proofs in bundles with exits. */
  proofBundles?: ProofBundlesConfig;
};

/**
 * Checks everything about the configuration of the relayer that does not need L1 or a remote signer. Returns undefined
 * if the relayer is disabled.
 * @param keyStoreManager - The accounts of all the roles of the node.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveRelayerSettings(
  config: RelayerConfig & RelayerAccountSourceConfig & RelayerStorageConfig & RelayerL1Config & RelayerProverConfig,
  keyStoreManager: KeystoreManager | undefined,
  buildersDeps: BuildersDeps = {},
): RelayerSettings | undefined {
  if (!config.relayerEnabled) {
    return undefined;
  }

  const accounts = resolveRelayerAccounts(config, keyStoreManager);
  if (!config.dataDirectory) {
    throw new RelayerConfigError(
      'set DATA_DIRECTORY. The relayer records its L1 transactions there, so that it does not repeat them after a restart.',
    );
  }
  const id = resolveRelayerId(config.relayerId);
  const policy = resolveExecutionPolicy(config);
  const tipApps = config.proverLatencyTipsAllowedApps
    ? AllowedApps.fromSetting('PROVER_LATENCY_TIPS_ALLOWED_APPS', config.proverLatencyTipsAllowedApps)
    : policy.rules.apps;
  const worker = resolveRelayWorkerConfig({
    timing: config.relayerExecutionTiming,
    monitoringWindowS: config.relayerMonitoringWindowS,
    initialRetryDelayMs: config.relayerRetryInitialDelayMs,
    maxRetryDelayMs: config.relayerRetryMaxDelayMs,
    executionAuthorityIds: config.relayerExecutionAuthorityIds,
  });
  const nodeProverId = getNodeProverId(config.proverId, keyStoreManager);
  const settlement = resolveRelaySettlementConfig(config, nodeProverId);
  const lookups = {
    l1Resolvers: config.relayerL1ResolversEnabled,
    appServers: config.relayerAppServersEnabled,
    allowedHosts: policy.rules.hosts,
    oxide: config.relayerOxideEnabled
      ? resolveOxideLookupConfig({
          attestationTimeoutMs: config.relayerOxideAttestationTimeoutMs,
          finalizationTimeoutMs: config.relayerOxideFinalizationTimeoutMs,
        })
      : undefined,
  };
  const allAccounts = keyStoreManager!.getAllAddresses();
  const sender = resolveRelaySenderConfig(config, { payee: accounts.payee, accounts: allAccounts }, buildersDeps);
  const maxInFlightWei = resolveMaxInFlightWei(config);
  const partialProofs = resolvePartialProofsConfig(config, tipApps, settlement.proverIds, {
    id: nodeProverId,
    isProving: config.enableProverNode ?? false,
  });
  const screening = resolveRelayScreeningConfig(config);
  const proofBundles = resolveProofBundlesConfig(config, allAccounts, screening !== undefined, buildersDeps);
  return {
    ...accounts,
    id,
    accounting: config.relayerAccountingEnabled
      ? resolveAccounting(config, accounts, settlement.proverIds, keyStoreManager)
      : undefined,
    policy,
    worker,
    sender,
    maxInFlightWei,
    screening,
    lookups,
    settlement,
    provesNextCheckpoint: config.enableProverNode && config.proverNodeSameBlockPublish === 'on',
    partialProofs,
    proofBundles,
  };
}

function resolveAccounting(
  { enableProverNode: isProving, proverId }: RelayerProverConfig,
  { publishers }: RelayerAccounts,
  proverIds: EthAddress[],
  keyStoreManager: KeystoreManager | undefined,
): RelayAccountingConfig {
  const signers = isProving
    ? createSigners('prover', () => keyStoreManager?.createProverSigners())?.signers
    : undefined;
  const ownProverId = isProving ? getNodeProverId(proverId, keyStoreManager) : undefined;
  return {
    accounts: uniqueBy([...publishers, ...(signers ?? []).map(({ address }) => address)], String),
    ownProverId,
    hasOtherProvers: proverIds.some(id => !ownProverId?.equals(id)),
  };
}

/** Returns the ID with which the prover in the accounts of the node proves, or undefined if they have none. */
function getNodeProverId(
  configured: EthAddress | undefined,
  keyStoreManager: KeystoreManager | undefined,
): EthAddress | undefined {
  const prover = createSigners('prover', () => keyStoreManager?.createProverSigners());
  if (!prover) {
    return undefined;
  }
  return prover.id ?? (configured?.isZero() ? undefined : configured) ?? prover.signers.at(0)?.address;
}

/**
 * Returns the vault that an enabled relayer works with: the one that the operator set, or else the default of this release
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
 * Checks the accounts of an enabled relayer, and its vault if the operator set one.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveRelayerAccounts(
  config: RelayerAccountsConfig & RelayerAccountSourceConfig,
  keyStoreManager: KeystoreManager | undefined,
): RelayerAccounts {
  const vault = getConfiguredVault(config);
  const accounts = createSigners('relayer.publisher', () => keyStoreManager?.createRelayerSigners());
  checkAccountSource(config, accounts !== undefined);
  if (!accounts || accounts.signers.length === 0) {
    throw new RelayerConfigError(
      config.keyStoreDirectory
        ? "add a 'relayer' with a 'payee' and a 'publisher' to the keystore in KEY_STORE_DIRECTORY."
        : 'the relayer has no L1 accounts. Set RELAYER_PUBLISHER_PRIVATE_KEYS, set RELAYER_PUBLISHER_ADDRESSES and ' +
          "WEB3_SIGNER_URL, or add a 'relayer' to a keystore in KEY_STORE_DIRECTORY.",
    );
  }

  const { payee } = accounts;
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
