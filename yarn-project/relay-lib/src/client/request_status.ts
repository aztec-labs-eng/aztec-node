import type { BlockNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';
import { type Hex, getAbiItem, isAddressEqual, zeroAddress } from 'viem';

import { RELAY_EXECUTOR_ABI, RELAY_VAULT_ABI } from '../abi.js';
import { type RelayTerms, unpackRelayTerms } from '../core.js';
import { RelayFlag, hasFlag } from '../flags.js';
import { type RelayRequestRecord, getRecordId, getRecordPayload, getSettlementMessage } from '../record.js';
import {
  type CanonicalEventMatch,
  type CanonicalExecutionEvent,
  type CanonicalSettlementEvent,
  type StoredExecutionReceipt,
  decodeCanonicalExecution,
  decodeCanonicalSettlement,
  toSettledRequest,
} from '../settlement.js';
import { type RelayRequestState, getLatencyState } from '../state.js';
import { MIN_WITNESS_PATH_LENGTH, type OutboxWitness, toOutboxWitness } from '../witness.js';
import {
  type ClientFailure,
  type L1View,
  type RelayL1Client,
  type StatusL1Block,
  UnknownStatusError,
  ask,
  assertNode,
  findDeploymentBlock,
  readAnchoredEvents,
  readL1View,
} from './l1_view.js';
import { type MessageNode, isProven, readMessageInclusion, readMessageProof } from './message_status.js';

/** Part of a request that nobody can tell from what the clients answered. The other parts can still be known. */
export type UnknownRequestPart = {
  status: 'unknown';
  reason: ClientFailure;
  /** What failed. Errors of clients can have the URLs of the RPCs, with their keys: do not show them as they are. */
  cause?: unknown;
};

/** Whether the L2 chain has the request. */
export type RequestInclusion =
  /** Its transaction is in the mempool of the node. */
  | { status: 'pending' }
  | { status: 'included'; blockNumber: BlockNumber }
  | {
      /** Its transaction is in a block, but did not issue it, so the ledger took nothing for it. */
      status: 'not-issued';
      /** Whether the transaction reverted. If not, the record is not the one of a request in it. */
      isReverted: boolean;
      /** Whether the block of the transaction is proven. If not, another block can still have it with other effects. */
      isProven: boolean;
    };

/** Whether L1 has a proof of the request, without which nobody can settle it. */
export type RequestProof = { status: 'pending' } | { status: 'proven'; epoch: EpochNumber };

/** Whether somebody executed the call of the request. The other states are the ones of `getRelayRequestState`. */
export type RequestExecution =
  | { status: Exclude<RelayRequestState['execution'], 'executed'> }
  | {
      status: 'executed';
      /** Who gets the payment, chosen by the relayer. */
      payee: EthAddress;
      /** What the executor charged for the gas, in AZTEC base units. */
      gasPayment: bigint;
      /** Only known if the RPC has the event. */
      transactionHash?: Hex;
    };

/** Whether a proof earned the latency tip, as in `getRelayRequestState`. */
export type RequestLatency = { status: RelayRequestState['latency'] };

/** Whether the vault split what the ledger took for the request. */
export type RequestSettlement =
  | { status: 'open' }
  | {
      status: 'settled';
      /**
       * What the vault gave back to the app, in AZTEC base units. It goes to the ledger with the credits of its other
       * requests, so only the balance of the app tells whether it is there. Only known if the RPC has the event.
       */
      credit?: bigint;
      /** Only known if the RPC has the event. */
      transactionHash?: Hex;
    };

/**
 * How each part of a request is. All that comes from L1 is from the same block. The parts do not wait for each other: a
 * request can be executed before L2 has it, or expire and still pay for a fast proof.
 */
export type RelayRequestStatus = {
  requestId: Fr;
  /** The L1 block that this is for, with its time in seconds. A reorg can undo it. Undefined if L1 could not be read. */
  l1Block?: StatusL1Block & { timestamp: bigint };
  /** Time of the last L1 block that the node read, in seconds. Undefined if it does not say. */
  nodeL1Timestamp?: bigint;
  inclusion: RequestInclusion | UnknownRequestPart;
  proof: RequestProof | UnknownRequestPart;
  execution: RequestExecution | UnknownRequestPart;
  latency: RequestLatency | UnknownRequestPart;
  settlement: RequestSettlement | UnknownRequestPart;
};

/** Options to read the status of a request. */
export type RequestStatusOptions = {
  /** Reads this L1 block, and not the last one. */
  blockHash?: Hex;
  /**
   * An L1 block from before the request, to look for its events. By default the one of the record, or the one of the known
   * deployment. Without either, the status can lack transaction hashes, credit and atomic execution details.
   */
  fromBlock?: bigint;
};

/** Status of a request paired with its checked Outbox witness, when proven on the read L1 block. */
export type CheckedRequestStatus = {
  status: RelayRequestStatus;
  /** Validated against the Outbox root on `status.l1Block`, when `status.proof.status === 'proven'`. */
  witness?: OutboxWitness;
};

/**
 * Reads the status of a request. A consumed Outbox payment establishes settlement. When there is no stored receipt,
 * the vault event distinguishes an atomic execution from a refund. Without that history execution may be unknown.
 * @throws RelayCodecError if the vault or the node are not of the deployment of the request. If a client fails, the parts
 * that depend on it are `unknown` instead.
 */
export async function getRequestStatus(
  record: RelayRequestRecord,
  clients: { l1: RelayL1Client; node: MessageNode },
  options?: RequestStatusOptions,
): Promise<RelayRequestStatus> {
  return (await readRequestStatusWithWitness(record, clients, options)).status;
}

/**
 * Reads the status of a request along with the Outbox witness validated against the pinned L1 view, if proven.
 * @throws RelayCodecError if the vault or the node are not of the deployment of the request. If a client fails, the parts
 * that depend on it are `unknown` instead.
 */
export async function readRequestStatusWithWitness(
  record: RelayRequestRecord,
  { l1, node }: { l1: RelayL1Client; node: MessageNode },
  { blockHash, fromBlock = record.fromBlock ?? findDeploymentBlock(record.deployment) }: RequestStatusOptions = {},
): Promise<CheckedRequestStatus> {
  const requestId = getRecordId(record);
  const terms = unpackRelayTerms(record.core);
  const view = await tryRead(() => readL1View(l1, record.deployment, blockHash));
  if (isUnknown(view)) {
    return {
      status: { requestId, inclusion: view, proof: view, execution: view, latency: view, settlement: view },
    };
  }

  const { txHash, messageHash } = getSettlementMessage(record);
  const nodeL1Timestamp = await tryRead(async () => {
    await ask('node-failed', () => assertNode(node, record.deployment, view.rollup));
    return await ask('node-failed', () => node.getSyncedL1Timestamp());
  });
  const inclusion = isUnknown(nodeL1Timestamp)
    ? nodeL1Timestamp
    : await tryRead(() => readMessageInclusion(node, view, txHash, messageHash));
  const proof =
    inclusion.status === 'sent'
      ? await tryRead(() => readMessageProof(node, view, inclusion.receipt, messageHash))
      : inclusion.status === 'unknown'
        ? inclusion
        : ({ status: 'not-proven' } as const);

  const receiptRead = await tryRead(() => readReceipt(view, requestId, terms));
  const hasExecutionTerms = terms.deadline !== 0n;
  const executor = isUnknown(receiptRead) ? undefined : receiptRead.executor;
  const storageReceipt = isUnknown(receiptRead) ? undefined : receiptRead.receipt;
  const mayBeAtomic = canRequestBeAtomic(record, hasExecutionTerms, receiptRead);
  const isConsumed = proof.status === 'proven' ? proof.isConsumed : undefined;
  const shouldReadSettlement =
    isConsumed === true || proof.status === 'unknown' || (!storageReceipt && mayBeAtomic && proof.status !== 'proven');

  const settlementRead = shouldReadSettlement
    ? await readCanonicalSettlement(record, requestId, view, fromBlock, terms.latencyTip > 0n)
    : undefined;
  const settlementEvent = settlementRead?.match.status === 'found' ? settlementRead.match.event : undefined;
  const settlementConflict = settlementRead?.match.status === 'conflict';
  const execution =
    storageReceipt && executor ? await readExecutionEvent(record, requestId, view, executor, fromBlock) : undefined;
  const isSettled = isConsumed === true || settlementEvent !== undefined;
  const conflictCause =
    settlementRead?.match.status === 'conflict' ? new Error(settlementRead.match.reason) : undefined;

  const { block, timestamp } = view;
  return {
    status: {
      requestId,
      l1Block: { ...block, timestamp },
      nodeL1Timestamp: isUnknown(nodeL1Timestamp) ? undefined : nodeL1Timestamp,
      inclusion: describeInclusion(inclusion),
      proof:
        proof.status === 'proven'
          ? { status: 'proven', epoch: proof.witness.epochNumber }
          : proof.status === 'unknown'
            ? proof
            : { status: 'pending' },
      execution: describeExecution(
        terms,
        view,
        receiptRead,
        proof,
        mayBeAtomic,
        settlementEvent,
        execution,
        settlementRead?.historyUnavailable || settlementConflict,
      ),
      latency: await readLatency(
        terms,
        view,
        proof,
        isSettled,
        settlementRead?.tipUnavailable ? undefined : settlementEvent,
        settlementConflict,
        conflictCause,
      ),
      settlement: describeSettlement(isSettled, settlementEvent, proof, settlementConflict, conflictCause),
    },
    witness: proof.status === 'proven' ? toOutboxWitness(proof.witness) : undefined,
  };
}

type ReceiptRead = { executor?: Hex; receipt?: StoredExecutionReceipt };

/** Reads the receipt of an execution in the executor that the vault has for the request. */
async function readReceipt(
  { l1, vault, block }: L1View,
  requestId: Fr,
  { deadline, executionAuthorityId }: RelayTerms,
): Promise<ReceiptRead> {
  if (deadline === 0n) {
    return {};
  }
  return await ask('l1-failed', async () => {
    const blockHash = block.hash;
    const executor = await l1.readContract({
      address: vault,
      abi: RELAY_VAULT_ABI,
      functionName: 'getExecutionAuthority',
      args: [executionAuthorityId],
      blockHash,
    });
    if (isAddressEqual(executor, zeroAddress)) {
      return {};
    }
    const [payee, gasPayment] = await l1.readContract({
      address: executor,
      abi: RELAY_EXECUTOR_ABI,
      functionName: 'getReceipt',
      args: [requestId.toString()],
      blockHash,
    });
    return isAddressEqual(payee, zeroAddress)
      ? { executor }
      : { executor, receipt: { payee: EthAddress.fromString(payee), gasPayment } };
  });
}

/** Returns whether atomic execution cannot be excluded from known payload flags and authority state. */
function canRequestBeAtomic(
  record: RelayRequestRecord,
  hasExecutionTerms: boolean,
  receiptRead: ReceiptRead | UnknownRequestPart,
): boolean {
  if (!hasExecutionTerms) {
    return false;
  }
  if (!isUnknown(receiptRead) && receiptRead.executor === undefined) {
    return false;
  }
  if (record.payloadFields === undefined) {
    return true;
  }
  const payload = getRecordPayload(record);
  return payload !== undefined && hasFlag(payload.flags, RelayFlag.REQUIRE_PROVEN);
}

function describeInclusion(
  inclusion: Awaited<ReturnType<typeof readMessageInclusion>> | UnknownRequestPart,
): RelayRequestStatus['inclusion'] {
  switch (inclusion.status) {
    case 'unknown':
      return inclusion;
    case 'not-included':
      return { status: 'pending' };
    case 'sent':
      return { status: 'included', blockNumber: inclusion.receipt.blockNumber };
    case 'not-sent': {
      const { receipt } = inclusion;
      return { status: 'not-issued', isReverted: receipt.hasExecutionReverted(), isProven: isProven(receipt) };
    }
  }
}

function describeExecution(
  terms: RelayTerms,
  view: L1View,
  receiptRead: ReceiptRead | UnknownRequestPart,
  proof: Awaited<ReturnType<typeof readMessageProof>> | UnknownRequestPart,
  mayBeAtomic: boolean,
  settlement: CanonicalSettlementEvent | undefined,
  execution: CanonicalExecutionEvent | undefined,
  historyUnavailable: boolean,
): RelayRequestStatus['execution'] {
  if (terms.deadline === 0n) {
    return { status: 'none' };
  }
  if (!isUnknown(receiptRead) && receiptRead.receipt) {
    const { payee, gasPayment } = receiptRead.receipt;
    const matches = execution?.payee.equals(payee) && execution.gasPayment === gasPayment;
    return { status: 'executed', payee, gasPayment, transactionHash: matches ? execution?.transactionHash : undefined };
  }
  if (settlement) {
    const { payee, gasPayment } = settlement;
    if (payee.isZero()) {
      return { status: 'expired' };
    }
    // Only an empty receipt distinguishes atomic execution from an earlier, separately settled call.
    const transactionHash = isUnknown(receiptRead) ? undefined : settlement.transactionHash;
    return { status: 'executed', payee, gasPayment, transactionHash };
  }
  if (isUnknown(receiptRead)) {
    return receiptRead;
  }
  if (mayBeAtomic && (proof.status === 'proven' ? proof.isConsumed : historyUnavailable)) {
    return proof.status === 'unknown' ? proof : { status: 'unknown', reason: 'l1-failed' };
  }
  return { status: view.timestamp > terms.deadline ? 'expired' : 'pending' };
}

function describeSettlement(
  isSettled: boolean,
  settlement: CanonicalSettlementEvent | undefined,
  proof: Awaited<ReturnType<typeof readMessageProof>> | UnknownRequestPart,
  settlementConflict: boolean,
  conflictCause: Error | undefined,
): RelayRequestStatus['settlement'] {
  if (isSettled) {
    return { status: 'settled', credit: settlement?.credit, transactionHash: settlement?.transactionHash };
  }
  if (settlementConflict) {
    return { status: 'unknown', reason: 'l1-failed', cause: conflictCause };
  }
  return proof.status === 'unknown' ? proof : { status: 'open' };
}

async function readLatency(
  terms: RelayTerms,
  { l1, vault, block, timestamp }: L1View,
  proof: Awaited<ReturnType<typeof readMessageProof>> | UnknownRequestPart,
  isSettled: boolean,
  settlement: CanonicalSettlementEvent | undefined,
  settlementConflict: boolean,
  conflictCause: Error | undefined,
): Promise<RelayRequestStatus['latency']> {
  if (terms.latencyTip === 0n) {
    return { status: 'none' };
  }
  if (settlementConflict) {
    return { status: 'unknown', reason: 'l1-failed', cause: conflictCause };
  }
  const settled = settlement && toSettledRequest(settlement);
  if (!settled && proof.status === 'unknown') {
    return proof;
  }
  const proofObservedAt =
    !settled && proof.status === 'proven'
      ? await tryRead(() =>
          ask('l1-failed', async () => {
            const [, observedAt] = await l1.readContract({
              address: vault,
              abi: RELAY_VAULT_ABI,
              functionName: 'getProofObservation',
              args: [BigInt(proof.witness.epochNumber), getCheckpointIndex(proof.witness)],
              blockHash: block.hash,
            });
            return BigInt(observedAt);
          }),
        )
      : undefined;
  if (isUnknown(proofObservedAt)) {
    return proofObservedAt;
  }
  const isObservedInTime = !!proofObservedAt && proofObservedAt <= terms.latencyDeadline;
  const latency = getLatencyState(terms, {
    timestamp,
    proofObservedAt,
    // Once it is settled, nobody can earn a tip that was not earned.
    settlement: isSettled ? { isLatencyTipEarned: settled?.isLatencyTipEarned ?? isObservedInTime } : undefined,
  });
  return { status: latency };
}

/** Returns the position of the checkpoint of a message in its epoch. The top of the tree of an epoch has its checkpoints. */
function getCheckpointIndex({ leafIndex, siblingPath }: L2ToL1MembershipWitness): bigint {
  return leafIndex >> BigInt(siblingPath.pathSize - MIN_WITNESS_PATH_LENGTH);
}

async function readCanonicalSettlement(
  record: RelayRequestRecord,
  requestId: Fr,
  view: L1View,
  fromBlock: bigint | undefined,
  hasTip: boolean,
): Promise<{
  match: CanonicalEventMatch<CanonicalSettlementEvent>;
  historyUnavailable: boolean;
  tipUnavailable?: boolean;
}> {
  const filter = { address: record.deployment.vault.toString(), args: { requestId: requestId.toString() } };
  const settledLogs = await readAnchoredEvents(view.l1, view.block, fromBlock, range =>
    view.l1.getLogs({
      ...filter,
      event: getAbiItem({ abi: RELAY_VAULT_ABI, name: 'RequestSettled' }),
      ...range,
    }),
  );
  if (settledLogs === undefined) {
    return { match: { status: 'missing' }, historyUnavailable: true };
  }
  const identity = { id: requestId, app: record.core.app, vault: record.deployment.vault };
  const match = decodeCanonicalSettlement(settledLogs, identity);
  if (match.status !== 'found' || !hasTip || !match.event.blockHash) {
    return { match, historyUnavailable: false };
  }
  // A pruned tip log must not erase a known settlement. Query only its block, even on long histories.
  try {
    const { blockHash } = match.event;
    const tips = await view.l1.getLogs({
      ...filter,
      event: getAbiItem({ abi: RELAY_VAULT_ABI, name: 'LatencyTipAccrued' }),
      blockHash,
    });
    const withTip = decodeCanonicalSettlement([...settledLogs, ...tips], identity);
    if (withTip.status === 'found') {
      return { match: withTip, historyUnavailable: false };
    }
  } catch {
    // Fall back to the proof observation.
  }
  return { match, historyUnavailable: false, tipUnavailable: true };
}

async function readExecutionEvent(
  record: RelayRequestRecord,
  requestId: Fr,
  view: L1View,
  executor: Hex,
  fromBlock: bigint | undefined,
): Promise<CanonicalExecutionEvent | undefined> {
  const logs = await readAnchoredEvents(view.l1, view.block, fromBlock, range =>
    view.l1.getLogs({
      address: executor,
      args: { requestId: requestId.toString() },
      event: getAbiItem({ abi: RELAY_EXECUTOR_ABI, name: 'CallExecuted' }),
      ...range,
    }),
  );
  const match =
    logs &&
    decodeCanonicalExecution(logs, { id: requestId, app: record.core.app, executor: EthAddress.fromString(executor) });
  return match?.status === 'found' ? match.event : undefined;
}

async function tryRead<T>(read: () => Promise<T>): Promise<T | UnknownRequestPart> {
  try {
    return await read();
  } catch (err) {
    if (!(err instanceof UnknownStatusError)) {
      throw err;
    }
    return { status: 'unknown', reason: err.reason, cause: err.cause };
  }
}

function isUnknown(value: unknown): value is UnknownRequestPart {
  return typeof value === 'object' && value !== null && 'status' in value && value.status === 'unknown';
}
