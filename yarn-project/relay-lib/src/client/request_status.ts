import type { BlockNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';
import { type Hex, getAbiItem, isAddressEqual, zeroAddress } from 'viem';

import { RELAY_EXECUTOR_ABI, RELAY_VAULT_ABI } from '../abi.js';
import { type RelayTerms, unpackRelayTerms } from '../core.js';
import { type RelayRequestRecord, getRecordId, getSettlementMessage } from '../record.js';
import { type SettledRequest, findSettledRequest } from '../settlement.js';
import { type RelayRequestState, getExecutionState, getLatencyState } from '../state.js';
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
   * deployment. Without any, the status has no transactions and no credit.
   */
  fromBlock?: bigint;
};

type SettlementEvents = SettledRequest & { transactionHash: Hex };

/** Status of a request paired with its checked Outbox witness, when proven on the read L1 block. */
export type CheckedRequestStatus = {
  status: RelayRequestStatus;
  /** Validated against the Outbox root on `status.l1Block`, when `status.proof.status === 'proven'`. */
  witness?: OutboxWitness;
};

/**
 * Tells how a request is. It only reads. The contracts decide the state of each part, and their events only add the
 * transactions and the credit, so an RPC that does not have old events does not change what is known.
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

  const receipt = await tryRead(() => readReceipt(view, requestId, terms));
  const isConsumed = proof.status === 'proven' && proof.isConsumed;
  const settledEvents =
    isConsumed || proof.status === 'unknown'
      ? await readAnchoredEvents(l1, view.block, fromBlock, async range => {
          const found = await findSettlement(record, l1, range);
          return found ? [found] : [];
        })
      : undefined;
  const settled = settledEvents?.[0];
  const isSettled = isConsumed || settled !== undefined;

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
      execution: await describeExecution(terms, view, requestId, receipt, fromBlock),
      latency: await readLatency(terms, view, proof, isSettled, settled),
      settlement: isSettled
        ? { status: 'settled', credit: settled?.credit, transactionHash: settled?.transactionHash }
        : proof.status === 'unknown'
          ? proof
          : { status: 'open' },
    },
    witness: proof.status === 'proven' ? toOutboxWitness(proof.witness) : undefined,
  };
}

type ExecutionReceipt = { executor: Hex; payee: EthAddress; gasPayment: bigint };

/** Reads the receipt of an execution in the executor that the vault has for the request. */
async function readReceipt(
  { l1, vault, block }: L1View,
  requestId: Fr,
  { deadline, executionAuthorityId }: RelayTerms,
): Promise<ExecutionReceipt | undefined> {
  if (deadline === 0n) {
    return undefined;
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
      return undefined;
    }
    const [payee, gasPayment] = await l1.readContract({
      address: executor,
      abi: RELAY_EXECUTOR_ABI,
      functionName: 'getReceipt',
      args: [requestId.toString()],
      blockHash,
    });
    return isAddressEqual(payee, zeroAddress)
      ? undefined
      : { executor, payee: EthAddress.fromString(payee), gasPayment };
  });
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

async function describeExecution(
  terms: RelayTerms,
  view: L1View,
  requestId: Fr,
  receipt: ExecutionReceipt | undefined | UnknownRequestPart,
  fromBlock: bigint | undefined,
): Promise<RelayRequestStatus['execution']> {
  if (isUnknown(receipt)) {
    return receipt;
  }
  if (receipt) {
    const { executor, payee, gasPayment } = receipt;
    const events = await readAnchoredEvents(view.l1, view.block, fromBlock, range =>
      view.l1.getLogs({
        address: executor,
        event: getAbiItem({ abi: RELAY_EXECUTOR_ABI, name: 'CallExecuted' }),
        args: { requestId: requestId.toString() },
        ...range,
      }),
    );
    return { status: 'executed', payee, gasPayment, transactionHash: events?.[0]?.transactionHash };
  }
  const execution = getExecutionState(terms, { timestamp: view.timestamp, isExecuted: false });
  return { status: execution as Exclude<typeof execution, 'executed'> };
}

async function readLatency(
  terms: RelayTerms,
  { l1, vault, block, timestamp }: L1View,
  proof: Awaited<ReturnType<typeof readMessageProof>> | UnknownRequestPart,
  isSettled: boolean,
  settled: SettlementEvents | undefined,
): Promise<RelayRequestStatus['latency']> {
  if (terms.latencyTip > 0n && !settled && proof.status === 'unknown') {
    return proof;
  }
  const proofObservedAt =
    terms.latencyTip > 0n && !settled && proof.status === 'proven'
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

async function findSettlement(
  record: RelayRequestRecord,
  l1: RelayL1Client,
  range: { fromBlock: bigint; toBlock: bigint },
): Promise<SettlementEvents | undefined> {
  const requestId = getRecordId(record);
  const filter = { address: record.deployment.vault.toString(), args: { requestId: requestId.toString() } };
  const [settled] = await l1.getLogs({
    ...filter,
    event: getAbiItem({ abi: RELAY_VAULT_ABI, name: 'RequestSettled' }),
    ...range,
  });
  if (!settled) {
    return undefined;
  }
  // The vault emits it in the same transaction.
  const tips = await l1.getLogs({
    ...filter,
    event: getAbiItem({ abi: RELAY_VAULT_ABI, name: 'LatencyTipAccrued' }),
    fromBlock: settled.blockNumber,
    toBlock: settled.blockNumber,
  });
  const found = findSettledRequest([settled, ...tips], requestId, record.deployment);
  return found && { ...found, transactionHash: settled.transactionHash };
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
