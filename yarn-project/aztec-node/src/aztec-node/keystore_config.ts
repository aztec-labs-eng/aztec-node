import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import { times } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { BadRequestError } from '@aztec-labs/foundation/json-rpc';
import type { Logger } from '@aztec-labs/foundation/log';
import {
  type KeyStore,
  KeyStoreLoadError,
  KeystoreConflictError,
  KeystoreError,
  KeystoreManager,
  LocalSigner,
  type PublisherSenderSnapshot,
  RemoteSigner,
  type ResolvedPublisherAccounts,
  loadKeystores,
  mergeKeystores,
} from '@aztec-labs/node-keystore';
import { NodeKeystoreAdapter, ValidatorClient } from '@aztec-labs/validator-client';
import { isDeepStrictEqual } from 'node:util';
import { privateKeyToAddress } from 'viem/accounts';

import type { AztecNodeConfig } from './config.js';

/** A file is authoritative. Explicit CLI and environment settings may only repeat what it declares. */
export function validateKeystoreSettings(
  config: Partial<AztecNodeConfig>,
  manager: KeystoreManager,
  accounts: ResolvedPublisherAccounts,
  roles: { validators: boolean; prover: boolean; relayer?: boolean },
): void {
  const conflicts: string[] = [];
  const conflict = (name: string, field: string) => {
    conflicts.push(
      `${name} conflicts with KEY_STORE_DIRECTORY. Remove the setting or make it match ${field} in the keystore.`,
    );
  };
  const checkAccounts = (
    prefix: string,
    field: string,
    keys: readonly `0x${string}`[] | undefined,
    addresses: readonly EthAddress[] | undefined,
    signers: EthSigner[],
  ) => {
    if (!keys?.length && !addresses?.length) {
      return;
    }
    const expected = new Set(signers.map(s => s.address.toString()));
    const matches = (values: Set<string>) => values.size === expected.size && values.isSubsetOf(expected);
    if (keys?.length) {
      let match = false;
      try {
        match =
          signers.every(s => s instanceof LocalSigner) &&
          matches(new Set(keys.map(key => privateKeyToAddress(key).toLowerCase())));
      } catch {
        // Invalid private keys may appear verbatim in the underlying conversion error.
      }
      if (!match) {
        conflict(`${prefix}_PRIVATE_KEYS`, field);
      }
    }
    if (
      addresses?.length &&
      (!signers.every(s => s instanceof RemoteSigner) || !matches(new Set(addresses.map(a => a.toString()))))
    ) {
      conflict(`${prefix}_ADDRESSES`, field);
    }
  };

  if (roles.validators) {
    const { coinbase, feeRecipient } = config;
    const blocks = times(manager.getValidatorCount(), i => i);
    if (config.validatorPrivateKeys?.getValue().length || config.validatorAddresses?.length) {
      checkAccounts(
        'VALIDATOR',
        'validators[].attester',
        config.validatorPrivateKeys?.getValue(),
        config.validatorAddresses,
        blocks.flatMap(i => manager.createAttesterSigners(i)),
      );
    }
    checkAccounts(
      'SEQ_PUBLISHER',
      'validators[].publisher or the v2 file publisher',
      config.sequencerPublisherPrivateKeys?.map(key => key.getValue()),
      config.sequencerPublisherAddresses,
      blocks.every(i => manager.hasConfiguredPublisher(i)) ? accounts.validators.map(p => p.signer) : [],
    );
    if (coinbase && (!blocks.length || !blocks.every(i => manager.getConfiguredCoinbase(i)?.equals(coinbase)))) {
      conflict('COINBASE', 'coinbase');
    }
    if (feeRecipient && (!blocks.length || !blocks.every(i => manager.getFeeRecipient(i).equals(feeRecipient)))) {
      conflict('FEE_RECIPIENT', 'feeRecipient');
    }
  }
  if (roles.prover) {
    checkAccounts(
      'PROVER_PUBLISHER',
      'prover.publisher',
      config.proverPublisherPrivateKeys?.map(key => key.getValue()),
      config.proverPublisherAddresses,
      accounts.prover?.publishers.map(p => p.signer) ?? [],
    );
  }
  if (
    (roles.validators || roles.prover || roles.relayer) &&
    config.web3SignerUrl &&
    !manager.matchesRemoteSignerUrl(config.web3SignerUrl, roles)
  ) {
    conflict('WEB3_SIGNER_URL', 'remoteSigner');
  }
  if (conflicts.length) {
    throw new KeystoreConflictError(conflicts.join('\n'));
  }
}

/** The manager can change on reload. L1 senders remain bound to the original snapshot. */
export type NodeKeystore = {
  manager: KeystoreManager;
  readonly startup: PublisherSenderSnapshot;
};

/** Resolve and validate the replacement before updating any of the running services. */
export async function prepareKeystoreReload(
  config: Partial<AztecNodeConfig>,
  current: NodeKeystore,
  roles: { sequencer: boolean; prover: boolean },
  log: Logger,
) {
  log.info('Reloading keystore from disk');
  const files = loadReloadFiles(config.keyStoreDirectory!, log);
  const enabled = {
    validators: true,
    prover: roles.prover,
    relayer: current.startup.relayerPublishers !== undefined,
  };
  const { manager, snapshot } = resolveReloadFiles(files, config, enabled, log);
  const adapter = NodeKeystoreAdapter.fromKeyStoreManager(manager);
  validateSenderChanges(current.startup, snapshot, roles.sequencer ? adapter : undefined);
  await manager.validateSigners(enabled);
  ValidatorClient.validateKeyStoreConfiguration(manager, log);
  const previous = NodeKeystoreAdapter.fromKeyStoreManager(current.manager);
  logAttesterChanges(previous.getAttesterAddresses(), adapter.getAttesterAddresses(), log);
  return { manager, adapter };
}

function loadReloadFiles(directory: string, log: Logger) {
  try {
    return loadKeystores(directory);
  } catch (err) {
    if (err instanceof KeyStoreLoadError) {
      log.warn('Failed to load keystore file', { filePath: err.filePath });
      throw new BadRequestError('Cannot reload keystore: invalid keystore file. Check the node log for its path.');
    }
    throw err;
  }
}

function resolveReloadFiles(
  files: KeyStore[],
  config: Partial<AztecNodeConfig>,
  roles: { validators: boolean; prover: boolean; relayer: boolean },
  log: Logger,
) {
  try {
    const manager = new KeystoreManager(mergeKeystores(files));
    manager.validateResolvedUniqueAttesterAddresses();
    const accounts = manager.createPublisherAccounts(roles);
    validateKeystoreSettings(config, manager, accounts, roles);
    return { manager, snapshot: accounts.snapshot };
  } catch (err) {
    // Conflicts identify public addresses or setting names. Parser and decryption errors can contain secrets.
    if (err instanceof KeyStoreLoadError || err instanceof KeystoreConflictError) {
      throw new BadRequestError(`Cannot reload keystore: ${err.message}`);
    }
    if (err instanceof KeystoreError) {
      if (err.filePath) {
        log.warn('Failed to load encrypted keystore', { filePath: err.filePath });
        throw new BadRequestError(
          'Cannot reload keystore: check the encrypted key file and password. See the node log for its path.',
        );
      }
      throw new BadRequestError('Cannot reload keystore: check account keys and remote signer settings.');
    }
    throw err;
  }
}

function validateSenderChanges(
  startup: PublisherSenderSnapshot,
  candidate: PublisherSenderSnapshot,
  sequencerKeystore?: NodeKeystoreAdapter,
) {
  if (!isDeepStrictEqual(candidate.relayerPublishers, startup.relayerPublishers)) {
    throw new BadRequestError(
      'Cannot reload keystore: relayer publisher configuration changed. Restart the node to apply this change.',
    );
  }

  if (!isDeepStrictEqual(candidate.fundingAssignments, startup.fundingAssignments)) {
    throw new BadRequestError(
      'Cannot reload keystore: publisher funding assignments changed. Restart the node to apply this change.',
    );
  }

  for (const [address, candidateSource] of candidate.senderSources) {
    const startupSource = startup.senderSources.get(address);
    if (startupSource !== undefined && startupSource !== candidateSource) {
      throw new BadRequestError(
        `Cannot reload keystore: signing settings changed for active sender ${address}. Restart the node to apply this change.`,
      );
    }
  }

  if (!isDeepStrictEqual(candidate.proverPublishers, startup.proverPublishers)) {
    throw new BadRequestError(
      'Cannot reload keystore: prover publisher configuration changed. Restart the node to apply this change.',
    );
  }

  // Validate that every validator's publisher keys overlap with the L1 signers
  // that were initialized at startup. Publishers cannot be hot-reloaded, so a
  // validator with a publisher key that doesn't match any existing L1 signer
  // would silently fail on every proposer slot.
  if (sequencerKeystore) {
    for (const attester of sequencerKeystore.getAttesterAddresses()) {
      const pubs = sequencerKeystore.getPublisherAddresses(attester);
      if (pubs.length > 0 && !pubs.some(p => startup.validatorPublishers.has(p.toString().toLowerCase()))) {
        throw new BadRequestError(
          `Cannot reload keystore: validator ${attester} has publisher keys ` +
            `[${pubs.map(p => p.toString()).join(', ')}] but none match the L1 signers initialized at startup ` +
            `[${[...startup.validatorPublishers].join(', ')}]. Publishers cannot be hot-reloaded — ` +
            `use an existing publisher key or restart the node.`,
        );
      }
    }
  }
}

function logAttesterChanges(oldAddresses: EthAddress[], newAddresses: EthAddress[], log: Logger) {
  const oldSet = new Set(oldAddresses.map(a => a.toString()));
  const newSet = new Set(newAddresses.map(a => a.toString()));
  const added = newAddresses.filter(a => !oldSet.has(a.toString()));
  const removed = oldAddresses.filter(a => !newSet.has(a.toString()));

  if (added.length > 0) {
    log.info(`Keystore reload: adding attester keys: ${added.map(a => a.toString()).join(', ')}`);
  }
  if (removed.length > 0) {
    log.info(`Keystore reload: removing attester keys: ${removed.map(a => a.toString()).join(', ')}`);
  }
  if (added.length === 0 && removed.length === 0) {
    log.info('Keystore reload: attester keys unchanged');
  }
}
