import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Hex } from 'viem';

import type { L1BlobInputs, L1TxState } from './types.js';

/**
 * Interface for L1 transaction state storage.
 * Implementations handle persistence of transaction states across restarts.
 */
export interface IL1TxStore {
  /**
   * Gets the next available state ID for an account.
   */
  consumeNextStateId(account: string): Promise<number>;

  /**
   * Saves a single transaction state for a specific account.
   * Does not save blob data (see saveBlobs).
   * @param account - The sender account address
   * @param state - Transaction state to save
   */
  saveState(account: string, state: L1TxState): Promise<L1TxState>;

  /**
   * Saves blobs for a given state.
   * @param account - The sender account address
   * @param stateId - The state ID
   * @param blobInputs - Blob inputs to save
   */
  saveBlobs(account: string, stateId: number, blobInputs: L1BlobInputs | undefined): Promise<void>;

  /**
   * Loads all transaction states for a specific account.
   * @param account - The sender account address
   * @returns Array of transaction states with their IDs
   */
  loadStates(account: string): Promise<L1TxState[]>;

  /**
   * Loads a single state by ID.
   * @param account - The sender account address
   * @param stateId - The state ID
   * @returns The transaction state or undefined if not found
   */
  loadState(account: string, stateId: number): Promise<L1TxState | undefined>;

  /**
   * Deletes a specific state and its associated blobs.
   * @param account - The sender account address
   * @param stateId - The state ID to delete
   */
  deleteState(account: string, ...stateId: number[]): Promise<void>;

  /**
   * Clears all transaction states for a specific account.
   * @param account - The sender account address
   */
  clearStates(account: string): Promise<void>;

  /**
   * Gets all accounts that have stored states.
   * @returns Array of account addresses
   */
  getAllAccounts(): Promise<string[]>;

  /**
   * Closes the store.
   */
  close(): Promise<void>;
}

/**
 * Interface for L1 transaction metrics recording.
 * Implementations handle tracking of transaction lifecycle and gas costs.
 */
export interface IL1TxMetrics {
  /**
   * Records metrics when a transaction is mined
   * @param state - The L1 transaction state
   * @param l1Timestamp - The current L1 timestamp
   */
  recordMinedTx(state: L1TxState, l1Timestamp: Date): void;

  /**
   * Records metrics when a transaction is dropped
   * @param state - The L1 transaction state
   */
  recordDroppedTx(state: L1TxState): void;
}

/** A signed transaction that is about to be broadcast. */
export type L1Broadcast = {
  hash: Hex;
  nonce: number;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** Wei that the transaction sends. */
  value: bigint;
  /** L1 time in ms for which it will still be monitored, and maybe replaced. Unset if there is no limit. */
  timeoutMs: number | undefined;
} & ({ kind: 'initial' } | { kind: 'speed-up' | 'cancellation'; replaces: Hex });

/**
 * Owner of the nonces of an account, which can have transactions that L1TxUtils does not know of, such as those sent
 * through a private endpoint. L1TxUtils then takes its nonces from it, and does not broadcast without its consent.
 */
export interface IL1TxGuard {
  /** Returns the nonce for a new transaction. Throws if the account cannot send one now. */
  getNextNonce(): number;

  /**
   * Awaited before each broadcast, including those of replacements. The transaction is not sent if it throws. May be
   * called again with the same transaction, if it is unknown whether an earlier broadcast arrived.
   */
  beforeBroadcast(tx: L1Broadcast): Promise<void>;

  /**
   * Finds which transaction used a nonce, when it was none of those that L1TxUtils sent for it. Returns undefined if the
   * owner does not know that transaction either, and throws if it cannot tell yet.
   */
  findWinner(nonce: number): Promise<Hex | undefined>;
}

/**
 * Where a transaction goes: to the L1 RPC and so to everyone, to private endpoints alone, or to them in a bundle, with
 * others for the same block.
 */
export type L1TxChannel = 'public' | 'private' | 'bundle';

/** A transaction that was signed, and that is about to be sent. */
export type L1SignedTransaction = {
  sender: EthAddress;
  nonce: number;
  hash: Hex;
  channel: L1TxChannel;
} & (
  | { /** What it is for, if whoever sends it said so. */ purpose: string | undefined }
  | { /** The transaction with the same nonce that it speeds up or cancels. */ replaces: Hex }
);

/** Is told of the transactions that L1TxUtils signs, for example to know later what each one cost. */
export interface IL1TxObserver {
  /**
   * Called before a transaction is sent, and does not hold it back, so whatever takes time has to go on later. If it
   * throws, the transaction is sent anyway.
   */
  onSigned(tx: L1SignedTransaction): void;
}
