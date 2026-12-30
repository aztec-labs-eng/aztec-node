import type { BlobKzgInstance } from '@aztec-labs/blob-lib/types';
import { TimeoutError } from '@aztec-labs/foundation/error';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ViemTransactionSignature } from '@aztec-labs/foundation/eth-signature';
import type { Abi, Address, Hex, TransactionReceipt, TransactionSerializable } from 'viem';

import type { L1TxUtilsConfig } from './config.js';

export interface L1TxRequest {
  to: Address | null;
  data?: Hex;
  value?: bigint;
  abi?: Abi;
}

export type L1TxConfig = Partial<L1TxUtilsConfig> & {
  gasLimit?: bigint;
  txTimeoutAt?: Date;
  /**
   * Whether speed-ups of this transaction bid the fee strategy's market tip without its sanity cap. The configured
   * `maxGwei` still bounds the price, and speed-ups stop once the minimum replacement bump no longer fits under it.
   */
  skipTipSanityCapOnSpeedUps?: boolean;
};

/** Options for sending a tx and monitoring it until it is mined. */
export type SendAndMonitorOpts = {
  /**
   * Awaited once the tx has been sent and before monitoring for its receipt starts, for a caller that has to act on
   * the chain to get the tx mined (such as turning mining back on for a dev chain). An error it throws is logged and
   * ignored: the tx is already sent, so its fate is still decided by the monitor.
   */
  onTxSent?: (txHash: Hex) => Promise<void>;
  /** Decides on what the tx may spend. Without one, it is sent and replaced as the config says. */
  spendingControl?: L1TxSpendingControl;
  /**
   * Whether to monitor the tx as sent if an L1 node gave no definitive answer to it, also if another one rejected it. That
   * node can still have it, so its nonce is used again only to replace it. Without this, such a send fails.
   */
  followUnansweredSend?: boolean;
  /** What the tx is for. Only the observer of the transactions, if any, reads it. */
  purpose?: string;
  /**
   * Nonce to use, whatever L1 says is the next one. The send fails if L1 has a transaction with it already. If this
   * account sent others with it, this one pays enough to replace them, so that only one of them can be mined.
   */
  nonce?: number;
};

/** What a signed transaction can cost at most. */
export type L1TxCost = { gasLimit: bigint; feesPerGas: FeesPerGas };

/** Context for a spending-control check on a specific transaction attempt. */
export type L1TxApprovalContext = {
  readonly phase: 'commit' | 'revalidate';
  /** Stable identifier of this signed transaction attempt (distinct for each replacement). */
  readonly attemptId: string;
  readonly nonce: number;
};

/** Decides whether a transaction that is only worth sending at some prices is signed, replaced and kept. */
export interface L1TxSpendingControl {
  /**
   * Awaited right before signing (`commit`) and again right before broadcast (`revalidate`) for each transaction
   * attempt. If a replacement is not approved, it is asked again for the cost of the pending transaction, which is
   * cancelled if that is not approved either. It must answer in a short time. Cancellations, which cost 21,000 gas, do
   * not need approval.
   */
  approve(cost: L1TxCost, context: L1TxApprovalContext): Promise<boolean>;
  /** Records the nonce's spending bound after approval and before signing. Cancellations do not need it. */
  reserve?(cost: L1TxCost & { nonce: number }): Promise<boolean>;
  /**
   * Called if a committed attempt is not broadcast (e.g., signing failed, revalidation failed, or the RPC definitively
   * rejected it). Never called for an earlier attempt that may still land, or for an ambiguous send.
   */
  onNotSent?(attemptId: string): void;
  /** Read while the transaction is pending. Once it returns true, the transaction is cancelled. */
  isAbandoned(): boolean;
}

export interface L1BlobInputs {
  blobs: Uint8Array[];
  kzg: BlobKzgInstance;
  maxFeePerBlobGas?: bigint;
}

export interface FeesPerGas {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerBlobGas?: bigint;
}

/** The nonce and fees of a transaction that was signed for a private channel, which can be mined at any time. */
export type L1PrivateTransaction = { nonce: number; feesPerGas: FeesPerGas };

export type TransactionStats = {
  /** Address of the sender. */
  sender: string;
  /** Hash of the transaction. */
  transactionHash: string;
  /** Size in bytes of the tx calldata */
  calldataSize: number;
  /** Gas required to pay for the calldata inclusion (depends on size and number of zeros)  */
  calldataGas: number;
};

export enum TxUtilsState {
  IDLE,
  SENT,
  SPEED_UP,
  CANCELLED,
  NOT_MINED,
  MINED,
}

export const TerminalTxUtilsState = [TxUtilsState.IDLE, TxUtilsState.MINED, TxUtilsState.NOT_MINED];

export type L1TxState = {
  id: number;
  txHashes: Hex[];
  cancelTxHashes: Hex[];
  gasLimit: bigint;
  feesPerGas: FeesPerGas;
  /**
   * Fees per gas used for each attempt (initial send followed by each speed-up), in order. Always set on
   * newly sent txs; optional because states restored from the state store predate the field.
   * In-memory only — not persisted by the state store.
   */
  feesPerGasHistory?: FeesPerGas[];
  txConfigOverrides: L1TxConfig;
  request: L1TxRequest;
  status: TxUtilsState;
  nonce: number;
  sentAtL1Ts: Date;
  lastSentAtL1Ts: Date;
  receipt?: TransactionReceipt;
  blobInputs: L1BlobInputs | undefined;
  /** Whether it was sent under a spending control, which does not survive a restart. Nothing approves it then. */
  hasSpendingControl?: boolean;
};

export type SigningCallback = (
  transaction: TransactionSerializable,
  signingAddress: EthAddress,
) => Promise<ViemTransactionSignature>;

export class UnknownMinedTxError extends Error {
  constructor(nonce: number, account: string) {
    super(`Nonce ${nonce} from account ${account} is MINED but not by one of our expected transactions`);
    this.name = 'UnknownMinedTxError';
  }
}

/** Another transaction of the same account, known to the owner of its nonces, used the nonce of this one. */
export class DisplacedTransactionError extends Error {
  constructor(
    public readonly nonce: number,
    public readonly account: string,
    public readonly winner: Hex,
  ) {
    super(`Transaction with nonce ${nonce} from account ${account} was displaced by ${winner}`);
    this.name = 'DisplacedTransactionError';
  }
}

/** The configured fee ceiling cannot accommodate the minimum replacement bump. */
export class L1ReplacementFeeCapError extends Error {
  constructor(
    public readonly fee: 'maxFeePerGas' | 'maxFeePerBlobGas',
    public readonly minimum: bigint,
    public readonly limit: bigint,
  ) {
    super(`Cannot replace L1 transaction: minimum ${fee} ${minimum} wei exceeds configured limit ${limit} wei`);
    this.name = 'L1ReplacementFeeCapError';
  }
}

/** The spending control of a transaction did not approve its cost, or gave it up. If it was sent, it is being cancelled. */
export class L1TxNotApprovedError extends Error {
  constructor(public readonly wasSent: boolean) {
    super(wasSent ? 'L1 transaction was given up after sending it' : 'The cost of the L1 transaction was not approved');
    this.name = 'L1TxNotApprovedError';
  }
}

export class DroppedTransactionError extends Error {
  constructor(nonce: number, account: string) {
    super(`Transaction with nonce ${nonce} from account ${account} was dropped from the mempool`);
    this.name = 'DroppedTransactionError';
  }
}

/** Snapshot of what a timed-out L1 tx tried to pay, taken when the timeout is raised. */
export type TimedOutTxState = {
  /** Fees per gas used across the initial send and each speed-up, in order (undefined only for restored states). */
  feesPerGasHistory?: FeesPerGas[];
  /** The last fees per gas the tx was sent with before timing out. */
  finalFeesPerGas: FeesPerGas;
  /** Number of send attempts (initial + speed-ups). */
  attempts: number;
  nonce: number;
  gasLimit: bigint;
};

/**
 * Thrown by sendAndMonitorTransaction when a tx times out. Subclasses TimeoutError so existing
 * `instanceof TimeoutError` checks keep working, while carrying the fees-per-gas ladder for diagnostics.
 */
export class L1TxTimeoutError extends TimeoutError {
  constructor(
    message: string,
    public readonly txState: TimedOutTxState,
  ) {
    super(message);
  }
}
