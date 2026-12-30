/**
 * Keys and Addresses Configuration Types
 *
 * TypeScript definitions based on the specification for validator keystore files.
 * These types define the JSON structure for configuring validators, provers, relayers,
 * and their associated keys and addresses.
 */
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from '@aztec-labs/foundation/string';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

/**
 * An encrypted keystore file config points to a local file with an encrypted private key.
 * The file may be in different formats:
 * - JSON V3 format for ETH keys (Ethereum wallet standard)
 * - EIP-2335 format for BLS keys (Ethereum 2.0 validator standard)
 */
export type EncryptedKeyFileConfig = { path: string; password?: string };

/** A private key is a 32-byte 0x-prefixed hex */
export type EthPrivateKey = Hex<32>;

/** A BLS private key is a 32-byte 0x-prefixed hex */
export type BLSPrivateKey = Hex<32>;

/** URL type for remote signers */
export type Url = string;

/**
 * A remote signer is configured as an URL to connect to, and optionally a client certificate to use for auth
 */
export type EthRemoteSignerConfig =
  | Url
  | {
      remoteSignerUrl: Url;
      certPath?: string;
      certPass?: string;
    };

/**
 * A remote signer account config is equal to the remote signer config, but requires an address to be specified.
 * If only the address is set, then the default remote signer config from the parent config is used.
 */
export type EthRemoteSignerAccount =
  | EthAddress
  | {
      address: EthAddress;
      remoteSignerUrl: Url;
      certPath?: string;
      certPass?: string;
    };

/** An L1 account is a private key, a remote signer configuration, or an encrypted keystore file (JSON V3 format) */
export type EthAccount = EthPrivateKey | EthRemoteSignerAccount | EncryptedKeyFileConfig;

/** A mnemonic can be used to define a set of accounts */
export type MnemonicConfig = {
  mnemonic: string;
  addressIndex?: number;
  accountIndex?: number;
  addressCount?: number;
  accountCount?: number;
};

/** One or more L1 accounts */
export type EthAccounts = EthAccount | EthAccount[] | MnemonicConfig;

/**
 * Accounts of the slasher. A single keystore file holds plain `EthAccounts`, but merging several files collects the
 * accounts of all of them in one list, which can then contain mnemonics too.
 */
export type SlasherAccounts = EthAccounts | (EthAccount | MnemonicConfig)[];

export type ProverKeyStoreWithId = {
  /** Address that identifies the prover. This address will receive the rewards. */
  id: EthAddress;
  /** One or more EOAs used for sending proof L1 txs. */
  publisher: EthAccounts;
};

export type ProverKeyStore = ProverKeyStoreWithId | EthAccount;

export type RelayerKeyStore = {
  /**
   * L1 address that receives what the relayer earns. It does not have to be one of the publishers. A relayer that does not
   * execute requests can use the ID of the prover instead.
   */
  payee?: EthAddress;
  /** One or more EOAs used only for sending the L1 txs of the relayer. No other role may send from them. */
  publisher: EthAccounts;
};

/** A BLS account is either a private key, or an EIP-2335 encrypted keystore file */
export type BLSAccount = BLSPrivateKey | EncryptedKeyFileConfig;

/** An AttesterAccount is a combined EthAccount and optional BLSAccount */
export type AttesterAccount = { eth: EthAccount; bls?: BLSAccount } | EthAccount;

/** One or more attester accounts combining ETH and BLS keys */
export type AttesterAccounts = AttesterAccount | AttesterAccount[] | MnemonicConfig;

export type ValidatorKeyStore = {
  /**
   * One or more validator attester keys to handle in this configuration block.
   * An attester address may only appear once across all configuration blocks across all keystore files.
   */
  attester: AttesterAccounts;
  /**
   * Coinbase address to use when proposing an L2 block as any of the validators in this configuration block.
   * Falls back to the keystore-level coinbase, then to the attester address if not set.
   */
  coinbase?: EthAddress;
  /**
   * One or more EOAs used for sending block proposal L1 txs for all validators in this configuration block.
   * Falls back to the keystore-level publisher, then to the attester account if not set.
   */
  publisher?: EthAccounts;
  /**
   * Fee recipient address to use when proposing an L2 block as any of the validators in this configuration block.
   * Falls back to the keystore-level feeRecipient if not set.
   */
  feeRecipient?: AztecAddress;
  /**
   * Default remote signer for all accounts in this block.
   */
  remoteSigner?: EthRemoteSignerConfig;
  /**
   * Used for automatically funding publisher accounts in this block.
   */
  fundingAccount?: EthAccount;
};

export type KeyStore = {
  /** Schema version of this keystore file (1 or 2). */
  schemaVersion: 1 | 2;
  /** Validator configurations. */
  validators?: ValidatorKeyStore[];
  /** One or more accounts used for creating slash payloads on L1. Does not create slash payloads if not set. */
  slasher?: SlasherAccounts;
  /** Default config for the remote signer for all accounts in this file. */
  remoteSigner?: EthRemoteSignerConfig;
  /** Prover configuration. Only one prover configuration is allowed. */
  prover?: ProverKeyStore;
  /** Relayer configuration. Only one relayer configuration is allowed. */
  relayer?: RelayerKeyStore;
  /** Used for automatically funding publisher accounts if there is none defined in the corresponding  ValidatorKeyStore*/
  fundingAccount?: EthAccount;
  /** Default publisher accounts for all validators in this keystore. Can be overridden by individual validator configs. */
  publisher?: EthAccounts;
  /** Default coinbase address for all validators in this keystore. Can be overridden by individual validator configs. */
  coinbase?: EthAddress;
  /** Default fee recipient address for all validators in this keystore. Can be overridden by individual validator configs. */
  feeRecipient?: AztecAddress;
};
