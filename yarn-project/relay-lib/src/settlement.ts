import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type Hex, type Log, encodeFunctionData, isAddressEqual, parseEventLogs } from 'viem';

import { RELAY_EXECUTOR_ABI, RELAY_VAULT_ABI } from './abi.js';
import type { RelayDeployment } from './commitments.js';
import { type RelayCore, relayCoreToAbi } from './core.js';
import type { RelayOutcome } from './quotes.js';
import type { OutboxWitness } from './witness.js';

/** What the vault takes to settle a request. All of it is public, and none of it is the payload. */
export type SettlementItem = {
  readonly id: Fr;
  readonly core: RelayCore;
  /** Of the message by which the ledger sent the ID to the vault. */
  readonly witness: OutboxWitness;
};

/** How the vault split what the ledger took for a request. */
export type SettledRequest = RelayOutcome & {
  /** What goes back to the app, in AZTEC base units. */
  credit: bigint;
};

/**
 * Encodes the call to the vault that settles requests, which anyone can send. It fails if one of them was settled before or
 * cannot be settled yet.
 */
export function encodeSettle(items: Pick<SettlementItem, 'core' | 'witness'>[]): Hex {
  return encodeFunctionData({
    abi: RELAY_VAULT_ABI,
    functionName: 'settle',
    args: [items.map(({ core, witness }) => ({ request: relayCoreToAbi(core), paymentWitness: witness }))],
  });
}

/** Events that the vault emitted when it settled a request. */
export type DecodedSettlement = {
  /** Payee from `RequestSettled`, or zero if nobody executed the request. */
  readonly payee: EthAddress;
  readonly gasPayment: bigint;
  readonly netRelayTip: bigint;
  /** What goes back to the app, in AZTEC base units. */
  readonly credit: bigint;
  /** Set if the vault emitted `LatencyTipAccrued`, even when net proceeds are zero. */
  readonly latencyTip?: {
    readonly prover: EthAddress;
    readonly netTip: bigint;
  };
};

/** Decodes `RequestSettled` and `LatencyTipAccrued` events of one vault from L1 logs, indexed by request ID. */
export function decodeSettlementLogs(
  logs: Log[],
  { vault }: Pick<RelayDeployment, 'vault'>,
): Map<string, DecodedSettlement> {
  const events = parseEventLogs({
    abi: RELAY_VAULT_ABI,
    eventName: ['RequestSettled', 'LatencyTipAccrued'],
    logs: logs.filter(log => isAddressEqual(log.address, vault.toString())),
  });
  const settled = new Map<string, DecodedSettlement>();
  for (const event of events) {
    if (event.eventName !== 'RequestSettled') {
      continue;
    }
    const { requestId, payee, gasPayment, netRelayTip, sponsorCredit } = event.args;
    const id = requestId.toLowerCase();
    if (!settled.has(id)) {
      settled.set(id, { payee: EthAddress.fromString(payee), gasPayment, netRelayTip, credit: sponsorCredit });
    }
  }
  for (const event of events) {
    if (event.eventName !== 'LatencyTipAccrued') {
      continue;
    }
    const { requestId, prover, netTip } = event.args;
    const id = requestId.toLowerCase();
    const settlement = settled.get(id);
    if (settlement && !settlement.latencyTip) {
      settled.set(id, { ...settlement, latencyTip: { prover: EthAddress.fromString(prover), netTip } });
    }
  }
  return settled;
}

/** Derives the app's settlement outcome from the decoded vault events of a request. */
export function toSettledRequest({ payee, gasPayment, credit, latencyTip }: DecodedSettlement): SettledRequest {
  return {
    gasPayment: payee.isZero() ? undefined : gasPayment,
    isLatencyTipEarned: latencyTip !== undefined,
    credit,
  };
}

/** Finds how a request was settled in some L1 logs, such as the ones of a call to `settle`. */
export function findSettledRequest(logs: Log[], id: Fr, deployment: RelayDeployment): SettledRequest | undefined {
  const decoded = decodeSettlementLogs(logs, deployment).get(id.toString());
  return decoded && toSettledRequest(decoded);
}

/** Strict storage receipt returned by `RelayExecutor.getReceipt` when payee is nonzero. */
export type StoredExecutionReceipt = {
  readonly payee: EthAddress;
  readonly gasPayment: bigint;
};

/** Canonical vault settlement event with optional block and transaction metadata. */
export type CanonicalSettlementEvent = DecodedSettlement & {
  readonly transactionHash?: Hex;
  readonly blockHash?: Hex;
  readonly blockNumber?: bigint;
};

/** Canonical executor `CallExecuted` event with optional block and transaction metadata. */
export type CanonicalExecutionEvent = {
  readonly submitter: EthAddress;
  readonly payee: EthAddress;
  readonly reimbursableGas: number;
  readonly gasPayment: bigint;
  readonly transactionHash?: Hex;
  readonly blockHash?: Hex;
  readonly blockNumber?: bigint;
};

/** Strict event decoding result distinguishing absence from conflicting evidence. */
export type CanonicalEventMatch<T> =
  | { readonly status: 'found'; readonly event: T }
  | { readonly status: 'missing' }
  | { readonly status: 'conflict'; readonly reason: string };

/** Paired `CallExecuted` and `RequestSettled` events from one atomic `executeAndSettle` transaction. */
export type AtomicExecutionEvents = {
  readonly execution: CanonicalExecutionEvent;
  readonly settlement: CanonicalSettlementEvent;
};

/**
 * Strictly decodes `RequestSettled` and same-transaction `LatencyTipAccrued` for one request and app from the pinned
 * vault. Rejects mismatched app logs, duplicate distinct settlements, and duplicate distinct latency tips.
 */
export function decodeCanonicalSettlement(
  logs: Log[],
  { id, app, vault }: { id: Fr; app: AztecAddress; vault: EthAddress },
): CanonicalEventMatch<CanonicalSettlementEvent> {
  const idHex = id.toString().toLowerCase();
  const appHex = app.toString().toLowerCase();
  const vaultLogs = logs.filter(log => !log.removed && isAddressEqual(log.address, vault.toString()));
  const events = parseEventLogs({
    abi: RELAY_VAULT_ABI,
    eventName: ['RequestSettled', 'LatencyTipAccrued'],
    logs: vaultLogs,
    strict: true,
  });

  const settlements = events
    .filter(event => event.eventName === 'RequestSettled')
    .filter(event => event.args.requestId.toLowerCase() === idHex);
  if (settlements.some(event => event.args.app.toLowerCase() !== appHex)) {
    return { status: 'conflict', reason: `RequestSettled for ${id} has a mismatched app` };
  }
  if (settlements.length > 1) {
    return { status: 'conflict', reason: `Multiple RequestSettled events found for ${id}` };
  }
  if (settlements.length === 0) {
    return { status: 'missing' };
  }
  const [settled] = settlements;
  const settledMeta = getLogMetadata(settled);

  const tips = events
    .filter(event => event.eventName === 'LatencyTipAccrued')
    .filter(
      event => event.args.requestId.toLowerCase() === idHex && isSameLogTransaction(getLogMetadata(event), settledMeta),
    );
  if (tips.length > 1) {
    return { status: 'conflict', reason: `Multiple LatencyTipAccrued events found in settlement tx for ${id}` };
  }
  const [tip] = tips;
  return {
    status: 'found',
    event: {
      payee: EthAddress.fromString(settled.args.payee),
      gasPayment: settled.args.gasPayment,
      netRelayTip: settled.args.netRelayTip,
      credit: settled.args.sponsorCredit,
      ...(tip ? { latencyTip: { prover: EthAddress.fromString(tip.args.prover), netTip: tip.args.netTip } } : {}),
      ...settledMeta,
    },
  };
}

/**
 * Strictly decodes `CallExecuted` for one request and app from the vault-registered executor. Rejects mismatched app
 * logs and duplicate distinct executions.
 */
export function decodeCanonicalExecution(
  logs: Log[],
  { id, app, executor }: { id: Fr; app: AztecAddress; executor: EthAddress },
): CanonicalEventMatch<CanonicalExecutionEvent> {
  const idHex = id.toString().toLowerCase();
  const appHex = app.toString().toLowerCase();
  const executorLogs = logs.filter(log => !log.removed && isAddressEqual(log.address, executor.toString()));
  const events = parseEventLogs({
    abi: RELAY_EXECUTOR_ABI,
    eventName: 'CallExecuted',
    logs: executorLogs,
    strict: true,
  });

  const matches = events.filter(event => event.args.requestId.toLowerCase() === idHex);
  if (matches.some(event => event.args.app.toLowerCase() !== appHex)) {
    return { status: 'conflict', reason: `CallExecuted for ${id} has a mismatched app` };
  }
  if (matches.length > 1) {
    return { status: 'conflict', reason: `Multiple CallExecuted events found for ${id}` };
  }
  if (matches.length === 0) {
    return { status: 'missing' };
  }
  const [executed] = matches;
  return {
    status: 'found',
    event: {
      submitter: EthAddress.fromString(executed.args.submitter),
      payee: EthAddress.fromString(executed.args.payee),
      reimbursableGas: executed.args.reimbursableGas,
      gasPayment: executed.args.gasPayment,
      ...getLogMetadata(executed),
    },
  };
}

/**
 * Strictly validates paired `CallExecuted` (from the vault-registered executor) and `RequestSettled` (from the pinned
 * vault) for an atomic execution, verifying request ID, app, nonzero payee, gas payment, transaction hash and block hash.
 */
export function decodeAtomicExecution(
  logs: Log[],
  filter: { id: Fr; app: AztecAddress; executor: EthAddress; vault: EthAddress },
): CanonicalEventMatch<AtomicExecutionEvents> {
  const execution = decodeCanonicalExecution(logs, filter);
  if (execution.status !== 'found') {
    return execution;
  }
  const settlement = decodeCanonicalSettlement(logs, filter);
  if (settlement.status !== 'found') {
    return settlement;
  }
  if (settlement.event.payee.isZero()) {
    return { status: 'conflict', reason: `Atomic RequestSettled for ${filter.id} has zero payee` };
  }
  if (!settlement.event.payee.equals(execution.event.payee)) {
    return { status: 'conflict', reason: `Atomic CallExecuted and RequestSettled payees differ for ${filter.id}` };
  }
  if (settlement.event.gasPayment !== execution.event.gasPayment) {
    return {
      status: 'conflict',
      reason: `Atomic CallExecuted and RequestSettled gas payments differ for ${filter.id}`,
    };
  }
  if (!isSameLogTransaction(execution.event, settlement.event)) {
    return {
      status: 'conflict',
      reason: `Atomic CallExecuted and RequestSettled are not in the same transaction for ${filter.id}`,
    };
  }
  return { status: 'found', event: { execution: execution.event, settlement: settlement.event } };
}

type LogMeta = { transactionHash?: Hex; blockHash?: Hex; blockNumber?: bigint };

function getLogMetadata(log: Pick<Log, 'transactionHash' | 'blockHash' | 'blockNumber'>): LogMeta {
  return {
    ...(log.transactionHash ? { transactionHash: log.transactionHash } : {}),
    ...(log.blockHash ? { blockHash: log.blockHash } : {}),
    ...(log.blockNumber !== null && log.blockNumber !== undefined ? { blockNumber: log.blockNumber } : {}),
  };
}

function isSameLogTransaction(a: LogMeta, b: LogMeta): boolean {
  if (a.blockNumber !== b.blockNumber) {
    return false;
  }
  if (a.blockHash !== undefined || b.blockHash !== undefined) {
    if (!a.blockHash || !b.blockHash || a.blockHash.toLowerCase() !== b.blockHash.toLowerCase()) {
      return false;
    }
  }
  if (a.transactionHash !== undefined || b.transactionHash !== undefined) {
    if (
      !a.transactionHash ||
      !b.transactionHash ||
      a.transactionHash.toLowerCase() !== b.transactionHash.toLowerCase()
    ) {
      return false;
    }
  }
  return true;
}
