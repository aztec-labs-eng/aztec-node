/**
 * Keystore Manager
 *
 * Manages keystore configuration and delegates signing operations to appropriate signers.
 */
import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { compactArray, times, uniqueBy } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Signature } from '@aztec-labs/foundation/eth-signature';
import { createLogger } from '@aztec-labs/foundation/log';
import { makeBackoff, retry } from '@aztec-labs/foundation/retry';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Wallet } from '@ethersproject/wallet';
import { Buffer } from 'buffer';
import { readFileSync, readdirSync, statSync } from 'fs';
import { extname, join } from 'path';
import type { TypedDataDefinition } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

import type { MergedKeyStore } from './loader.js';
import { ethPrivateKeySchema } from './schemas.js';
import { LocalSigner, RemoteSigner, getSigningSourceId } from './signer.js';
import type {
  AttesterAccounts,
  EncryptedKeyFileConfig,
  EthAccount,
  EthAccounts,
  EthRemoteSignerAccount,
  EthRemoteSignerConfig,
  KeyStore,
  MnemonicConfig,
  ProverKeyStore,
  RelayerKeyStore,
  SlasherAccounts,
  ValidatorKeyStore,
} from './types.js';

const logger = createLogger('node-keystore:manager');

/** Accepted inputs for constructing a {@link KeystoreManager}. */
export type KeystoreManagerInput = KeyStore | MergedKeyStore;

/** One signing identity for an L1 address across enabled roles. */
export type ResolvedSenderAccount = {
  readonly signer: EthSigner;
};

/** A resolved publisher account for one role, carrying its signer and optional funder authority. */
export type ResolvedPublisherAccount = {
  readonly signer: EthSigner;
  readonly funder?: ResolvedSenderAccount;
};

/**
 * Credential-free snapshot of active sender relationships captured at startup and compared on hot reload.
 * Stores only normalized addresses, opaque signing source fingerprints, and funding assignments.
 */
export type PublisherSenderSnapshot = {
  /** Normalized lowercase address -> credential-free signing source ID for active publishers and funders. */
  readonly senderSources: ReadonlyMap<string, string>;
  /** Normalized lowercase validator publisher addresses. */
  readonly validatorPublishers: ReadonlySet<string>;
  /** Normalized lowercase prover publisher addresses, when prover role is enabled and configured. */
  readonly proverPublishers?: ReadonlySet<string>;
  /** Normalized lowercase relayer publisher addresses, when relayer role is enabled and configured. */
  readonly relayerPublishers?: ReadonlySet<string>;
  /** Funding assignments for enabled roles at startup. */
  readonly fundingAssignments: readonly {
    role: 'validators' | 'prover' | 'relayer';
    publisher: string;
    funder: string;
  }[];
};

/** Resolved publisher accounts and startup relationship snapshot for enabled node roles. */
export type ResolvedPublisherAccounts = {
  readonly validators: ResolvedPublisherAccount[];
  readonly prover?: {
    readonly id: EthAddress | undefined;
    readonly publishers: ResolvedPublisherAccount[];
  };
  readonly relayer?: {
    readonly payee?: EthAddress;
    readonly publishers: ResolvedPublisherAccount[];
  };
  readonly snapshot: PublisherSenderSnapshot;
};

type FileSigners = { publishers?: EthSigner[]; funder?: EthSigner };

type ScopedValidatorBlock = {
  readonly defaults: FileSigners;
  attesters?: EthSigner[];
  publishers?: EthSigner[];
  readonly validator: ValidatorKeyStore;
  readonly file: KeyStore;
};

type ScopedSlasherEntry = {
  readonly accounts: SlasherAccounts;
  readonly remoteSigner?: EthRemoteSignerConfig;
};

type ScopedProverEntry = {
  readonly defaults: FileSigners;
  readonly prover: ProverKeyStore;
  readonly file: KeyStore;
};

type ScopedRelayerEntry = {
  readonly defaults: FileSigners;
  readonly relayer: RelayerKeyStore;
  readonly file: KeyStore;
};

/**
 * Error thrown when keystore operations fail
 */
export class KeystoreError extends Error {
  constructor(
    message: string,
    public override cause?: Error,
    public readonly filePath?: string,
  ) {
    super(message);
    this.name = 'KeystoreError';
  }
}

/** An account conflict described only by public addresses or setting names, safe to return on reload. */
export class KeystoreConflictError extends KeystoreError {}

/**
 * Keystore Manager - coordinates signing operations based on independently scoped keystore files.
 */
export class KeystoreManager {
  private readonly validatorBlocks: readonly ScopedValidatorBlock[];
  private readonly slasherEntries: readonly ScopedSlasherEntry[];
  private readonly proverEntry?: ScopedProverEntry;
  private readonly relayerEntry?: ScopedRelayerEntry;

  /**
   * Create a keystore manager from one or more validated files.
   * Performs a lightweight duplicate-attester check without decrypting JSON V3 or deriving mnemonics.
   * @param keystore Parsed keystore configuration(s)
   */
  constructor(keystore: KeystoreManagerInput) {
    const keystores = 'keystores' in keystore ? keystore.keystores : [keystore];

    const validatorBlocks: ScopedValidatorBlock[] = [];
    const slasherEntries: ScopedSlasherEntry[] = [];
    let proverEntry: ScopedProverEntry | undefined;
    let relayerEntry: ScopedRelayerEntry | undefined;

    for (const file of keystores) {
      const defaults: FileSigners = {};
      if (file.validators) {
        for (const validator of file.validators) {
          validatorBlocks.push({ validator, file, defaults });
        }
      }
      if (file.slasher !== undefined) {
        slasherEntries.push({ accounts: file.slasher, remoteSigner: file.remoteSigner });
      }
      if (file.prover !== undefined) {
        proverEntry = { prover: file.prover, file, defaults };
      }
      if (file.relayer !== undefined) {
        if (relayerEntry !== undefined) {
          throw new KeystoreConflictError(
            'Multiple relayer configurations found across keystore files. Only one relayer configuration is allowed.',
          );
        }
        relayerEntry = { relayer: file.relayer, file, defaults };
      }
    }

    this.validatorBlocks = validatorBlocks;
    this.slasherEntries = slasherEntries;
    this.proverEntry = proverEntry;
    this.relayerEntry = relayerEntry;

    this.validateUniqueAttesterAddresses();
  }

  /**
   * Validates all applicable remote signers in the keystore are accessible and have the required addresses.
   * Retries each web3signer URL with backoff to tolerate transient unavailability at boot time.
   * Unused file-level defaults (overridden by every block in that file) and disabled roles are skipped.
   */
  async validateSigners(
    roles: { validators?: boolean; prover?: boolean; slasher?: boolean; relayer?: boolean } = {},
  ): Promise<void> {
    const remoteSignersByUrl = this.collectRemoteSignerAddresses(roles);
    // Validate each remote signer URL with all its addresses, retrying on transient failures
    await Promise.all(
      Array.from(remoteSignersByUrl.entries())
        .filter(([, addresses]) => addresses.size > 0)
        .map(([url, addresses]) =>
          retry(
            () => RemoteSigner.validateAccess(url, Array.from(addresses)),
            `Validating web3signer at ${url}`,
            makeBackoff([1, 2, 4, 8, 16]),
          ),
        ),
    );
  }

  /** The relayer retries independently of node startup, so check its signers only once. */
  async validateRelayerSigners(): Promise<void> {
    const endpoints = this.collectRemoteSignerAddresses({
      validators: false,
      prover: false,
      slasher: false,
      relayer: true,
    });
    await Promise.all(Array.from(endpoints, ([url, addresses]) => RemoteSigner.validateAccess(url, [...addresses])));
  }

  /** Compare the active endpoints, or the declared signer defaults if every key is local. */
  public matchesRemoteSignerUrl(
    url: string,
    roles: { validators: boolean; prover: boolean; relayer?: boolean },
  ): boolean {
    const endpoints = this.collectRemoteSignerAddresses(roles);
    if (endpoints.size) {
      return endpoints.size === 1 && endpoints.has(url);
    }

    const defaults = roles.validators
      ? this.validatorBlocks.map(({ validator, file }) => validator.remoteSigner ?? file.remoteSigner)
      : [];
    if (roles.prover) {
      defaults.push(this.proverEntry?.file.remoteSigner);
    }
    if (roles.relayer) {
      defaults.push(this.relayerEntry?.file.remoteSigner);
    }
    const declared = compactArray(defaults);
    return (
      declared.length > 0 &&
      declared.every(signer => (typeof signer === 'string' ? signer : signer.remoteSignerUrl) === url)
    );
  }

  private collectRemoteSignerAddresses(roles: {
    validators?: boolean;
    prover?: boolean;
    slasher?: boolean;
    relayer?: boolean;
  }) {
    const includeValidators = roles.validators ?? true;
    const includeProver = roles.prover ?? true;
    const includeSlasher = roles.slasher ?? true;
    const includeRelayer = roles.relayer ?? false;

    // Collect all applicable remote signers with their addresses grouped by URL
    const remoteSignersByUrl = new Map<string, Set<string>>();

    const getUrl = (config: EthRemoteSignerConfig): string => {
      return typeof config === 'string' ? config : config.remoteSignerUrl;
    };

    const collectRemoteSigners = (accounts: SlasherAccounts, defaultRemoteSigner?: EthRemoteSignerConfig): void => {
      const processAccount = (account: EthAccount): void => {
        if (typeof account === 'object' && !('path' in account) && !('mnemonic' in account)) {
          const remoteSigner = account as EthRemoteSignerAccount;
          const address = 'address' in remoteSigner ? remoteSigner.address : remoteSigner;

          let url: string;
          if ('remoteSignerUrl' in remoteSigner && remoteSigner.remoteSignerUrl) {
            url = remoteSigner.remoteSignerUrl;
          } else if (defaultRemoteSigner) {
            url = getUrl(defaultRemoteSigner);
          } else {
            return;
          }

          let addresses = remoteSignersByUrl.get(url);
          if (!addresses) {
            addresses = new Set();
            remoteSignersByUrl.set(url, addresses);
          }
          addresses.add(address.toString());
        }
      };

      if (Array.isArray(accounts)) {
        accounts.forEach(account => collectRemoteSigners(account, defaultRemoteSigner));
      } else if (typeof accounts === 'object' && 'mnemonic' in accounts) {
        // Skip mnemonic configs
      } else {
        processAccount(accounts as EthAccount);
      }
    };

    if (includeValidators) {
      for (const { validator, file } of this.validatorBlocks) {
        const blockRemoteSigner = validator.remoteSigner ?? file.remoteSigner;

        collectRemoteSigners(this.extractEthAccountsFromAttester(validator.attester), blockRemoteSigner);

        if (validator.publisher !== undefined) {
          collectRemoteSigners(validator.publisher, blockRemoteSigner);
        } else if (file.schemaVersion === 2 && file.publisher !== undefined) {
          collectRemoteSigners(file.publisher, file.remoteSigner);
        }

        if (validator.fundingAccount !== undefined) {
          collectRemoteSigners(validator.fundingAccount, blockRemoteSigner);
        } else if (file.fundingAccount !== undefined) {
          collectRemoteSigners(file.fundingAccount, file.remoteSigner);
        }
      }
    }

    if (includeSlasher) {
      for (const { accounts, remoteSigner } of this.slasherEntries) {
        collectRemoteSigners(accounts, remoteSigner);
      }
    }

    if (includeProver && this.proverEntry) {
      const { prover, file } = this.proverEntry;
      if (typeof prover === 'object' && 'publisher' in prover) {
        collectRemoteSigners(prover.publisher, file.remoteSigner);
      } else {
        collectRemoteSigners(prover, file.remoteSigner);
      }
      if (file.fundingAccount !== undefined) {
        collectRemoteSigners(file.fundingAccount, file.remoteSigner);
      }
    }

    if (includeRelayer && this.relayerEntry) {
      const { relayer, file } = this.relayerEntry;
      collectRemoteSigners(relayer.publisher, file.remoteSigner);
      if (file.fundingAccount !== undefined) {
        collectRemoteSigners(file.fundingAccount, file.remoteSigner);
      }
    }

    return remoteSignersByUrl;
  }

  /**
   * Validates that attester addresses are unique across all validators
   * Only checks simple private key attesters, not JSON-V3 or mnemonic attesters,
   * these are validated when decrypting the JSON-V3 keystore files
   * @throws KeystoreError if duplicate attester addresses are found
   */
  private validateUniqueAttesterAddresses(): void {
    const seenAddresses = new Set<string>();
    const validatorCount = this.getValidatorCount();
    for (let validatorIndex = 0; validatorIndex < validatorCount; validatorIndex++) {
      const validator = this.getValidator(validatorIndex);
      const addresses = this.extractAddressesWithoutSensitiveOperations(validator.attester);
      for (const addr of addresses) {
        const address = addr.toString().toLowerCase();
        if (seenAddresses.has(address)) {
          throw new KeystoreConflictError(
            `Duplicate attester address found: ${addr.toString()}. An attester address may only appear once across all configuration blocks.`,
          );
        }
        seenAddresses.add(address);
      }
    }
  }

  /**
   * Best-effort address extraction that avoids decryption/derivation (no JSON-V3 or mnemonic processing).
   * This is used at construction time to check for obvious duplicates without throwing for invalid inputs.
   */
  private extractAddressesWithoutSensitiveOperations(accounts: AttesterAccounts): EthAddress[] {
    const ethAccounts = this.extractEthAccountsFromAttester(accounts);
    return this.extractAddressesFromEthAccountsNonSensitive(ethAccounts);
  }

  /**
   * Extract addresses from EthAccounts without sensitive operations (no decryption/derivation).
   */
  private extractAddressesFromEthAccountsNonSensitive(accounts: EthAccounts): EthAddress[] {
    const results: EthAddress[] = [];

    const handleAccount = (account: EthAccount): void => {
      if (typeof account === 'string') {
        if (account.startsWith('0x') && account.length === 66) {
          try {
            const signer = new LocalSigner(Buffer32.fromString(ethPrivateKeySchema.parse(account)));
            results.push(signer.address);
          } catch {
            // ignore invalid private key at construction time
          }
        }
        return;
      }

      if ('path' in account) {
        return;
      }

      if ('mnemonic' in account) {
        return;
      }

      const remoteSigner: EthRemoteSignerAccount = account;
      if ('address' in remoteSigner) {
        results.push(remoteSigner.address);
        return;
      }
      results.push(remoteSigner);
    };

    if (Array.isArray(accounts)) {
      for (const account of accounts) {
        handleAccount(account as EthAccount);
      }
      return results;
    }

    if (typeof accounts === 'object' && accounts !== null && 'mnemonic' in accounts) {
      return results;
    }

    handleAccount(accounts as EthAccount);
    return results;
  }

  private getScopedValidator(index: number): ScopedValidatorBlock {
    if (index < 0 || index >= this.validatorBlocks.length) {
      throw new KeystoreError(`Validator index ${index} out of bounds`);
    }
    return this.validatorBlocks[index];
  }

  /**
   * Create signers for validator attester accounts
   */
  createAttesterSigners(validatorIndex: number): EthSigner[] {
    const block = this.getScopedValidator(validatorIndex);
    const { validator, file } = block;
    return (block.attesters ??= this.createSignersFromEthAccounts(
      this.extractEthAccountsFromAttester(validator.attester),
      validator.remoteSigner ?? file.remoteSigner,
    ));
  }

  /** Whether the validator or its file declares publishers, before falling back to attesters. */
  public hasConfiguredPublisher(index: number): boolean {
    const { validator, file } = this.getScopedValidator(index);
    return validator.publisher !== undefined || (file.schemaVersion === 2 && file.publisher !== undefined);
  }

  /** Resolve a publisher in the scope where its key was declared. */
  createPublisherSigners(validatorIndex: number): EthSigner[] {
    const block = this.getScopedValidator(validatorIndex);
    const { validator, file, defaults } = block;
    if (validator.publisher !== undefined) {
      return (block.publishers ??= this.createSignersFromEthAccounts(
        validator.publisher,
        validator.remoteSigner ?? file.remoteSigner,
      ));
    }
    if (file.schemaVersion === 2 && file.publisher !== undefined) {
      return (defaults.publishers ??= this.createSignersFromEthAccounts(file.publisher, file.remoteSigner));
    }
    return this.createAttesterSigners(validatorIndex);
  }

  createAllValidatorPublisherSigners(): EthSigner[] {
    const numValidators = this.getValidatorCount();
    const allPublishers: EthSigner[] = [];

    for (let i = 0; i < numValidators; i++) {
      allPublishers.push(...this.createPublisherSigners(i));
    }

    return allPublishers;
  }

  private fileFunder({ file, defaults }: ScopedValidatorBlock | ScopedProverEntry | ScopedRelayerEntry) {
    if (file.fundingAccount) {
      return (defaults.funder ??= this.createSignerFromEthAccount(file.fundingAccount, file.remoteSigner));
    }
  }

  private validatorFunder(block: ScopedValidatorBlock) {
    const { validator, file } = block;
    return validator.fundingAccount
      ? this.createSignerFromEthAccount(validator.fundingAccount, validator.remoteSigner ?? file.remoteSigner)
      : this.fileFunder(block);
  }

  /** Return the effective payers of all configured roles, excluding fully overridden defaults. */
  public createFundingSigners(): EthSigner[] {
    const funders = compactArray([
      ...this.validatorBlocks.map(block => this.validatorFunder(block)),
      this.proverEntry && this.fileFunder(this.proverEntry),
      this.relayerEntry && this.fileFunder(this.relayerEntry),
    ]);
    return uniqueBy(funders, signer => signer.address.toString());
  }

  /** Resolve each publisher and its optional payer once across the enabled roles. */
  public createPublisherAccounts(roles: {
    validators: boolean;
    prover: boolean;
    relayer?: boolean;
  }): ResolvedPublisherAccounts {
    type Role = 'validators' | 'prover' | 'relayer';
    type Account = { signer: EthSigner; funder?: ResolvedSenderAccount };
    const roleLabel: Record<Role, string> = {
      validators: 'the sequencer',
      prover: 'the prover',
      relayer: 'the relayer',
    };
    const senders = new Map<string, { account: Account; source: string; role: Role | 'funder' }>();
    const validators: ResolvedPublisherAccount[] = [];
    const prover: ResolvedPublisherAccount[] = [];
    const relayer: ResolvedPublisherAccount[] = [];
    const lists: Record<Role, ResolvedPublisherAccount[]> = { validators, prover, relayer };

    const resolve = (signer: EthSigner, role: Role | 'funder') => {
      const address = signer.address.toString();
      const source = getSigningSourceId(signer);
      const existing = senders.get(address);
      if (!existing) {
        const account: Account = { signer };
        senders.set(address, { account, source, role });
        if (role !== 'funder') {
          lists[role].push(account);
        }
        return { account, isNew: true };
      }
      if (existing.role !== role) {
        if (existing.role === 'funder' || role === 'funder') {
          throw new KeystoreConflictError(`Funding account ${address} cannot also be a publisher`);
        }
        throw new KeystoreConflictError(
          `Publisher ${address} cannot be used by both ${roleLabel[existing.role]} and ${roleLabel[role]}`,
        );
      }
      if (existing.source !== source) {
        throw new KeystoreConflictError(`Incompatible signer configurations for account ${address}`);
      }
      if (role === 'relayer') {
        throw new KeystoreConflictError(`Duplicate relayer publisher address ${address}`);
      }
      return { account: existing.account, isNew: false };
    };

    const add = (role: Role, publishers: EthSigner[], payer?: EthSigner) => {
      const funder = payer && resolve(payer, 'funder').account;
      for (const signer of publishers) {
        const { account, isNew } = resolve(signer, role);
        if (funder && account.funder && account.funder !== funder) {
          throw new KeystoreConflictError(`Conflicting funding accounts for publisher ${signer.address}`);
        }
        if (!isNew && !!account.funder !== !!funder) {
          logger.warn('Funded and unfunded validators share a publisher balance', {
            publisher: signer.address.toString(),
          });
        }
        account.funder ??= funder;
      }
    };

    if (roles.validators) {
      for (const [i, block] of this.validatorBlocks.entries()) {
        const publishers = this.createPublisherSigners(i);
        if (publishers.length) {
          add('validators', publishers, this.validatorFunder(block));
        }
      }
    }
    const proof = roles.prover ? this.createProverSigners() : undefined;
    if (proof?.signers.length && this.proverEntry) {
      add('prover', proof.signers, this.fileFunder(this.proverEntry));
    }
    const relayerSigners = roles.relayer ? this.createRelayerSigners() : undefined;
    if (roles.relayer && this.relayerEntry) {
      if (!relayerSigners || relayerSigners.signers.length === 0) {
        throw new KeystoreConflictError('Relayer configuration must specify at least one publisher account');
      }
      add('relayer', relayerSigners.signers, this.fileFunder(this.relayerEntry));
      for (const slasher of this.createSlasherSigners()) {
        const address = slasher.address.toString();
        if (senders.get(address)?.role === 'relayer') {
          throw new KeystoreConflictError(`Publisher ${address} cannot be used by both the relayer and the slasher`);
        }
      }
    }
    const assignments = (role: Role, entries: ResolvedPublisherAccount[]) =>
      entries
        .flatMap(({ signer, funder }) =>
          funder ? [{ role, publisher: signer.address.toString(), funder: funder.signer.address.toString() }] : [],
        )
        .sort((a, b) => a.publisher.localeCompare(b.publisher));
    return {
      validators,
      prover: proof && { id: proof.id, publishers: prover },
      relayer: relayerSigners && { payee: relayerSigners.payee, publishers: relayer },
      snapshot: {
        senderSources: new Map([...senders].map(([address, sender]) => [address, sender.source])),
        validatorPublishers: new Set(validators.map(p => p.signer.address.toString())),
        proverPublishers: proof && new Set(prover.map(p => p.signer.address.toString())),
        relayerPublishers: relayerSigners && new Set(relayer.map(p => p.signer.address.toString())),
        fundingAssignments: [
          ...assignments('validators', validators),
          ...assignments('prover', prover),
          ...assignments('relayer', relayer),
        ],
      },
    };
  }

  /**
   * Create signers for slasher accounts, resolving each file's slasher accounts with its own file remote signer.
   */
  createSlasherSigners(): EthSigner[] {
    const signers: EthSigner[] = [];
    for (const { accounts, remoteSigner } of this.slasherEntries) {
      signers.push(...this.createSignersFromEthAccounts(accounts, remoteSigner));
    }
    return signers;
  }

  /**
   * Create signers for prover accounts using the prover file's own remote signer.
   */
  createProverSigners(): { id: EthAddress | undefined; signers: EthSigner[] } | undefined {
    if (!this.proverEntry) {
      return undefined;
    }

    const { prover, file } = this.proverEntry;

    // Handle prover being a private key, JSON key store or remote signer with nested address
    if (typeof prover === 'string' || 'path' in prover || 'address' in prover) {
      const signers = this.createSignersFromEthAccounts(prover as EthAccount, file.remoteSigner);
      return {
        id: undefined,
        signers,
      };
    }

    // Handle prover as Id and specified publishers
    if ('id' in prover) {
      const id = prover.id;
      const signers = this.createSignersFromEthAccounts(prover.publisher, file.remoteSigner);
      return { id, signers };
    }

    // Here, prover is just an EthAddress for a remote signer
    const signers = this.createSignersFromEthAccounts(prover, file.remoteSigner);
    return {
      id: undefined,
      signers,
    };
  }

  /** Returns whether there are accounts for a relayer, and for no other role. An account to fund it is not a role. */
  hasOnlyRelayer(): boolean {
    return (
      this.relayerEntry !== undefined &&
      this.getValidatorCount() === 0 &&
      this.proverEntry === undefined &&
      this.slasherEntries.length === 0
    );
  }

  /** Create the signers of the relayer's publisher accounts and return them with its payee, if they are configured. */
  createRelayerSigners(): { payee?: EthAddress; signers: EthSigner[] } | undefined {
    if (!this.relayerEntry) {
      return undefined;
    }
    const { relayer, file } = this.relayerEntry;
    return {
      payee: relayer.payee,
      signers: this.createSignersFromEthAccounts(relayer.publisher, file.remoteSigner),
    };
  }

  /** Returns the addresses of the accounts of every role. An account that several roles use is more than once in it. */
  getAllAddresses(): EthAddress[] {
    const signers = [
      ...times(this.getValidatorCount(), i => this.createAttesterSigners(i)).flat(),
      ...this.createAllValidatorPublisherSigners(),
      ...(this.createProverSigners()?.signers ?? []),
      ...(this.createRelayerSigners()?.signers ?? []),
      ...this.createSlasherSigners(),
      ...this.createFundingSigners(),
    ];
    return signers.map(({ address }) => address);
  }

  /**
   * Get validator configuration by index
   */
  getValidator(index: number): ValidatorKeyStore {
    return this.getScopedValidator(index).validator;
  }

  /**
   * Get validator count
   */
  getValidatorCount(): number {
    return this.validatorBlocks.length;
  }

  /**
   * Get coinbase address for validator (falls back to its own v2 file's coinbase, then to the specific attester address)
   */
  getCoinbaseAddress(validatorIndex: number, attesterAddress: EthAddress): EthAddress {
    return this.getConfiguredCoinbase(validatorIndex) ?? attesterAddress;
  }

  /** Coinbase declared in the block or its file, before falling back to the attester. */
  public getConfiguredCoinbase(index: number): EthAddress | undefined {
    const { validator, file } = this.getScopedValidator(index);
    return validator.coinbase ?? (file.schemaVersion === 2 ? file.coinbase : undefined);
  }

  /**
   * Get fee recipient for validator (falls back to its own v2 file's feeRecipient)
   */
  getFeeRecipient(validatorIndex: number): AztecAddress {
    const { validator, file } = this.getScopedValidator(validatorIndex);

    if (validator.feeRecipient) {
      return validator.feeRecipient;
    }

    if (file.schemaVersion === 2 && file.feeRecipient) {
      return file.feeRecipient;
    }

    throw new KeystoreError(
      `No feeRecipient configured for validator ${validatorIndex}. You can set it at validator or keystore level.`,
    );
  }

  /**
   * Get the raw slasher configuration aggregated across keystore files.
   * @returns The slasher accounts configuration or undefined if not set
   */
  getSlasherAccounts(): SlasherAccounts | undefined {
    if (this.slasherEntries.length === 0) {
      return undefined;
    }
    if (this.slasherEntries.length === 1) {
      return this.slasherEntries[0].accounts;
    }
    const toArray = (accounts: SlasherAccounts) => (Array.isArray(accounts) ? accounts : [accounts]);
    return this.slasherEntries.flatMap(entry => toArray(entry.accounts));
  }

  /**
   * Get the raw prover configuration as provided in the keystore file.
   * @returns The prover configuration or undefined if not set
   */
  getProverConfig(): ProverKeyStore | undefined {
    return this.proverEntry?.prover;
  }

  /**
   * Resolves attester accounts (including JSON V3 and mnemonic) and checks for duplicate addresses across validators.
   * Throws if the same resolved address appears in more than one validator configuration.
   */
  validateResolvedUniqueAttesterAddresses(): void {
    const seenAddresses = new Set<string>();
    for (let validatorIndex = 0; validatorIndex < this.validatorBlocks.length; validatorIndex++) {
      const signers = this.createAttesterSigners(validatorIndex);
      for (const signer of signers) {
        const address = signer.address.toString().toLowerCase();
        if (seenAddresses.has(address)) {
          throw new KeystoreConflictError(
            `Duplicate attester address found after resolving accounts: ${address}. An attester address may only appear once across all configuration blocks.`,
          );
        }
        seenAddresses.add(address);
      }
    }
  }

  /**
   * Create signers from EthAccounts configuration
   */
  private createSignersFromEthAccounts(
    accounts: SlasherAccounts,
    defaultRemoteSigner?: EthRemoteSignerConfig,
  ): EthSigner[] {
    if (typeof accounts === 'string') {
      return [this.createSignerFromEthAccount(accounts, defaultRemoteSigner)];
    }

    if (Array.isArray(accounts)) {
      const signers: EthSigner[] = [];
      for (const account of accounts) {
        const accountSigners = this.createSignersFromEthAccounts(account, defaultRemoteSigner);
        signers.push(...accountSigners);
      }
      return signers;
    }

    // Mnemonic configuration
    if ('mnemonic' in accounts) {
      return this.createSignersFromMnemonic(accounts);
    }

    // Single account object - handle JSON V3 directory case
    if ('path' in accounts) {
      const result = this.createSignerFromJsonV3(accounts);
      return result;
    }

    return [this.createSignerFromEthAccount(accounts, defaultRemoteSigner)];
  }

  /**
   * Create a signer from a single EthAccount configuration
   */
  private createSignerFromEthAccount(account: EthAccount, defaultRemoteSigner?: EthRemoteSignerConfig): EthSigner {
    // Private key (hex string)
    if (typeof account === 'string') {
      if (account.startsWith('0x') && account.length === 66) {
        // Private key
        return new LocalSigner(Buffer32.fromString(ethPrivateKeySchema.parse(account)));
      } else {
        throw new Error(`Invalid private key`);
      }
    }

    // JSON V3 keystore
    if ('path' in account) {
      const result = this.createSignerFromJsonV3(account);
      return result[0];
    }

    // Remote signer account
    const remoteSigner: EthRemoteSignerAccount = account;

    if ('address' in remoteSigner) {
      // Remote signer with config
      const config = remoteSigner.remoteSignerUrl
        ? {
            remoteSignerUrl: remoteSigner.remoteSignerUrl,
            certPath: remoteSigner.certPath,
            certPass: remoteSigner.certPass,
          }
        : defaultRemoteSigner;
      if (!config) {
        throw new KeystoreError(`No remote signer configuration found for address ${remoteSigner.address}`);
      }
      const address = KeystoreManager.toEthAddress(remoteSigner.address);
      return new RemoteSigner(address, config);
    }

    // Just an address - use default config
    if (!defaultRemoteSigner) {
      throw new KeystoreError(`No remote signer configuration found for address ${remoteSigner}`);
    }
    return new RemoteSigner(KeystoreManager.toEthAddress(remoteSigner), defaultRemoteSigner);
  }

  /**
   * Create signer from JSON V3 keystore file or directory
   */
  private createSignerFromJsonV3(config: EncryptedKeyFileConfig): EthSigner[] {
    try {
      const stats = statSync(config.path);

      if (stats.isDirectory()) {
        // Handle directory - load all JSON files
        const files = readdirSync(config.path);
        const signers: EthSigner[] = [];
        const seenAddresses = new Map<string, string>(); // address -> file name

        for (const file of files) {
          // Only process .json files
          if (extname(file).toLowerCase() !== '.json') {
            continue;
          }

          const filePath = join(config.path, file);
          try {
            const signer = this.createSignerFromSingleJsonV3File(filePath, config.password);
            const addressString = signer.address.toString().toLowerCase();
            const existingFile = seenAddresses.get(addressString);
            if (existingFile) {
              throw new KeystoreError(
                `Duplicate JSON V3 keystore address ${addressString} found in directory ${config.path} (files: ${existingFile} and ${file}). Each keystore must have a unique address.`,
              );
            }
            seenAddresses.set(addressString, file);
            signers.push(signer);
          } catch (error) {
            // Re-throw with file context
            throw new KeystoreError(
              `Failed to load keystore file ${file}: ${error}`,
              error as Error,
              join(config.path, file),
            );
          }
        }

        if (signers.length === 0) {
          throw new KeystoreError(`No JSON keystore files found in directory ${config.path}`);
        }
        return signers;
      } else {
        // Single file
        return [this.createSignerFromSingleJsonV3File(config.path, config.password)];
      }
    } catch (error) {
      if (error instanceof KeystoreError) {
        throw error;
      }
      throw new KeystoreError(
        `Failed to access JSON V3 keystore ${config.path}: ${error}`,
        error as Error,
        config.path,
      );
    }
  }

  /**
   * Create signer from a single JSON V3 keystore file
   */
  private createSignerFromSingleJsonV3File(filePath: string, password?: string): EthSigner {
    try {
      // Read the keystore file
      const keystoreJson = readFileSync(filePath, 'utf8');

      // Get password - prompt for it if not provided
      const resolvedPassword = password;
      if (!resolvedPassword) {
        throw new KeystoreError(`No password provided for keystore ${filePath}. Provide password in config.`);
      }

      // Use @ethersproject/wallet to decrypt the JSON V3 keystore synchronously
      const ethersWallet = Wallet.fromEncryptedJsonSync(keystoreJson, resolvedPassword);

      // Convert the private key to our format
      const privateKey = Buffer32.fromString(ethersWallet.privateKey);

      return new LocalSigner(privateKey);
    } catch (error) {
      const err = error as Error;
      throw new KeystoreError(`Failed to decrypt JSON V3 keystore ${filePath}: ${err.message}`, err, filePath);
    }
  }

  /**
   * Create signers from mnemonic configuration using BIP44 derivation
   */
  private createSignersFromMnemonic(config: MnemonicConfig): EthSigner[] {
    const { mnemonic, addressIndex = 0, accountIndex = 0, addressCount = 1, accountCount = 1 } = config;
    const signers: EthSigner[] = [];

    try {
      // Use viem's mnemonic derivation (imported at top of file)

      // Normalize mnemonic by trimming whitespace
      const normalizedMnemonic = mnemonic.trim();

      for (let accIdx = accountIndex; accIdx < accountIndex + accountCount; accIdx++) {
        for (let addrIdx = addressIndex; addrIdx < addressIndex + addressCount; addrIdx++) {
          const viemAccount = mnemonicToAccount(normalizedMnemonic, {
            accountIndex: accIdx,
            addressIndex: addrIdx,
          });

          // Extract the private key from the viem account
          const privateKeyBytes = viemAccount.getHdKey().privateKey!;
          const privateKey = Buffer32.fromBuffer(Buffer.from(privateKeyBytes));
          signers.push(new LocalSigner(privateKey));
        }
      }

      return signers;
    } catch (error) {
      throw new KeystoreError(`Failed to derive accounts from mnemonic: ${error}`, error as Error);
    }
  }

  /**
   * Sign message with a specific signer
   */
  async signMessage(signer: EthSigner, message: Buffer32): Promise<Signature> {
    return await signer.signMessage(message);
  }

  /**
   * Sign typed data with a specific signer
   */
  async signTypedData(signer: EthSigner, typedData: TypedDataDefinition): Promise<Signature> {
    return await signer.signTypedData(typedData);
  }

  /**
   * Get the effective remote signer configuration for a specific attester address
   * Precedence: account-level override > validator-level config > file-level default
   */
  getEffectiveRemoteSignerConfig(
    validatorIndex: number,
    attesterAddress: EthAddress,
  ): EthRemoteSignerConfig | undefined {
    const { validator, file } = this.getScopedValidator(validatorIndex);
    const accounts = this.extractEthAccountsFromAttester(validator.attester);
    for (const account of Array.isArray(accounts) ? accounts : [accounts]) {
      if (typeof account === 'string' || 'path' in account || 'mnemonic' in account) {
        continue;
      }
      const address = 'address' in account ? account.address : account;
      if (!KeystoreManager.toEthAddress(address).equals(attesterAddress)) {
        continue;
      }
      if ('remoteSignerUrl' in account && account.remoteSignerUrl) {
        const { remoteSignerUrl, certPath, certPass } = account;
        return { remoteSignerUrl, certPath, certPass };
      }
      return validator.remoteSigner ?? file.remoteSigner;
    }
    return undefined;
  }

  private static toEthAddress(address: EthAddress | string): EthAddress {
    return typeof address === 'string' ? EthAddress.fromString(address) : address;
  }

  /** Extract ETH accounts from AttesterAccounts */
  private extractEthAccountsFromAttester(attester: AttesterAccounts): EthAccounts {
    if (typeof attester === 'string') {
      return attester;
    }
    if (Array.isArray(attester)) {
      const out: EthAccount[] = [];
      for (const item of attester) {
        if (typeof item === 'string') {
          out.push(item);
        } else if ('eth' in item) {
          out.push(item.eth);
        } else if (!('mnemonic' in item)) {
          out.push(item);
        }
      }
      return out;
    }
    if ('mnemonic' in attester) {
      return attester;
    }
    if ('eth' in attester) {
      return attester.eth;
    }
    return attester;
  }
}
