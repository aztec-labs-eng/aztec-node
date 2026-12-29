import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Hex, getAbiItem } from 'viem';

import { RELAY_VAULT_ABI } from '../abi.js';
import { type RelayDeployment, computeWithdrawalId } from '../commitments.js';
import { computeWithdrawalMessage } from '../withdrawal.js';
import {
  type RelayWithdrawalRecord,
  type UnsignedL1Call,
  buildFinalizationCall,
  createRelayWithdrawalRecord,
} from '../withdrawal_record.js';
import { toOutboxWitness } from '../witness.js';
import {
  type ClientFailure,
  type L1View,
  type RelayL1Client,
  type StatusL1Block,
  UnknownStatusError,
  ask,
  assertNode,
  findDeploymentBlock,
  readL1View,
} from './l1_view.js';
import { type MessageNode, isProven, readMessageInclusion, readMessageProof } from './message_status.js';

/** What reads L1. A public client of viem has it. */
export type WithdrawalL1Client = RelayL1Client;

/** What reads L2, which any Aztec node answers. */
export type WithdrawalNode = MessageNode;

/** Where to read the status of a withdrawal from. */
export type WithdrawalClients = { l1: WithdrawalL1Client; node: WithdrawalNode };

/** Options to read the status of a withdrawal. */
export type WithdrawalStatusOptions = {
  /** Reads this L1 block, and not the last one. */
  blockHash?: Hex;
  /**
   * An L1 block from before the deployment of the vault, or its own. It is only used to look for the payment in the events
   * of the vault if the node cannot tell where the message is. By default, the one of the known deployment.
   */
  fromBlock?: bigint;
};

/** Why a withdrawal has to wait. */
export type WithdrawalWaitReason =
  /** Its transaction is in the mempool. */
  | 'not-included'
  /** Its transaction is in a block that has no proof on L1 yet. */
  | 'not-proven';

/** Why a transaction does not have the message of a withdrawal. */
export type WithdrawalMismatchReason =
  /** It reverted, so it withdrew nothing. */
  | 'reverted'
  /** It worked, so some value of the record is not the one of the withdrawal. */
  | 'wrong-data';

/** Why nobody can tell how a withdrawal is. */
export type WithdrawalUnknownReason = ClientFailure;

/** How a withdrawal is on an L1 block. */
export type WithdrawalStatus =
  | {
      /** The vault paid it, as of the L1 block. A reorg can undo it until that block is final. */
      status: 'finalized';
      l1Block: StatusL1Block;
      /** The L1 transaction that paid it. Only known if it was found in the events of the vault. */
      transactionHash?: Hex;
    }
  | {
      status: 'ready';
      l1Block: StatusL1Block;
      /** The call that pays it, which anyone can send. */
      call: UnsignedL1Call;
    }
  | { status: 'waiting'; l1Block: StatusL1Block; reason: WithdrawalWaitReason }
  | {
      status: 'mismatch';
      l1Block: StatusL1Block;
      reason: WithdrawalMismatchReason;
      /** Whether the block of the transaction is proven. If not, another block can still have it with other effects. */
      isProven: boolean;
    }
  | {
      status: 'unknown';
      /** Undefined if L1 could not be read. */
      l1Block?: StatusL1Block;
      reason: WithdrawalUnknownReason;
      /**
       * Whether the events of the vault were read, up to the L1 block, and have no payment of the withdrawal. If they were
       * not, it may be paid already.
       */
      hasNoPayment: boolean;
      /** What failed. Errors of clients can have the URLs of the RPCs, with their keys: do not show them as they are. */
      cause?: unknown;
    };

type UnknownStatus = Extract<WithdrawalStatus, { status: 'unknown' }>;

/**
 * Tells how a withdrawal from the ledger is. It only reads, and takes everything from L1 on the same block. Nothing is
 * `ready` unless its witness leads to a root that the Outbox has on that block and its message was not consumed there.
 * @throws RelayCodecError if the record is not valid, or if the vault or the node are not of its deployment. If a client
 * fails, the status is `unknown` instead.
 */
export async function getWithdrawalStatus(
  record: RelayWithdrawalRecord,
  { l1, node }: WithdrawalClients,
  { blockHash, fromBlock = findDeploymentBlock(record.deployment) }: WithdrawalStatusOptions = {},
): Promise<WithdrawalStatus> {
  createRelayWithdrawalRecord(record.deployment, record.withdrawal, record.txHash);
  const message = computeWithdrawalMessage(record.withdrawal, record.deployment);
  let block: StatusL1Block | undefined;
  let status: WithdrawalStatus;
  try {
    const view = await readL1View(l1, record.deployment, blockHash);
    block = view.block;
    await ask('node-failed', () => assertNode(node, record.deployment, view.rollup));
    status = await readStatus(record, message, node, view);
  } catch (err) {
    if (!(err instanceof UnknownStatusError)) {
      throw err;
    }
    const { reason, cause } = err;
    status = { status: 'unknown', l1Block: block, reason, hasNoPayment: false, cause };
  }
  // The transaction hash can be the only wrong value, so a withdrawal that is not in it may be paid too.
  if (block && fromBlock !== undefined && (status.status === 'unknown' || status.status === 'mismatch')) {
    return findPayment(record, l1, block, fromBlock, status);
  }
  return status;
}

/** Explains a status in a few sentences, with what to do about it. It has no URLs. */
export function describeWithdrawalStatus(record: RelayWithdrawalRecord, status: WithdrawalStatus): string {
  const { deployment, withdrawal, txHash } = record;
  const { amount, recipient } = withdrawal;
  switch (status.status) {
    case 'finalized': {
      const transaction = status.transactionHash ? ` L1 transaction ${status.transactionHash} did it.` : '';
      return (
        `The withdrawal is finalized: the vault paid ${amount} to ${recipient}.${transaction} A reorg can undo it, so ` +
        `keep the record until L1 block ${status.l1Block.number} is final.`
      );
    }
    case 'ready':
      return `The withdrawal can be finalized. Anyone can send the call, and pays its gas. The vault pays ${amount} to ${recipient}.`;
    case 'waiting':
      return status.reason === 'not-included'
        ? `Transaction ${txHash} is in the mempool of the node, and not in a block yet. Try again later.`
        : `Transaction ${txHash} is in a block that is not proven on L1 yet. Try again later.`;
    case 'mismatch': {
      const explanation =
        status.reason === 'reverted'
          ? `Transaction ${txHash} reverted, and does not have the message of the withdrawal, so it withdrew nothing. The ` +
            `balance of the app in the ledger tells if it is still there.`
          : `Transaction ${txHash} worked, but does not have the message of the withdrawal, so some value is not the one ` +
            `of the withdrawal. The message depends on the app, the salt, the amount and the recipient, and on the L1 ` +
            `chain, the rollup version, the ledger and the vault of the deployment. The transaction hash can also be of ` +
            `another transaction.`;
      return status.isProven ? explanation : `${explanation} Its block is not proven yet, so this can still change.`;
    }
    case 'unknown':
      return `${describeUnknownReason(record, status)} ${describePayment(deployment, withdrawal, status)}`;
  }
}

function describeUnknownReason({ txHash }: RelayWithdrawalRecord, { reason, l1Block }: UnknownStatus): string {
  switch (reason) {
    case 'transaction-not-found':
      return (
        `The node does not have transaction ${txHash}. It was dropped, or replaced by another one, or the node does not ` +
        `keep its block. Finalizing the withdrawal needs the hash of the transaction that was included, and a node that ` +
        `has its effects.`
      );
    case 'node-behind':
      return `The node is behind L1 block ${l1Block?.number}. Try again once it has caught up, or use another node.`;
    case 'rpcs-disagree':
      return (
        `The node and the L1 RPC do not have the same proofs for the epoch of transaction ${txHash}. One of them can be ` +
        `behind, or on another fork. Try again later, or use others.`
      );
    case 'node-failed':
      return `The node did not answer as expected, so the message of transaction ${txHash} could not be proven.`;
    case 'l1-failed':
      return 'The L1 RPC did not answer as expected.';
  }
}

function describePayment(
  deployment: RelayDeployment,
  withdrawal: RelayWithdrawalRecord['withdrawal'],
  { hasNoPayment, l1Block }: UnknownStatus,
): string {
  return hasNoPayment
    ? `The vault has no event of its payment up to L1 block ${l1Block?.number}.`
    : `It may be paid already. To check by hand, look for an event WithdrawalFinalized of the vault ${deployment.vault} ` +
        `with withdrawalId ${computeWithdrawalId(withdrawal, deployment)}, from the block that deployed the vault on.`;
}

async function readStatus(
  { deployment, withdrawal, txHash }: RelayWithdrawalRecord,
  message: Fr,
  node: WithdrawalNode,
  view: L1View,
): Promise<WithdrawalStatus> {
  const l1Block = view.block;
  const inclusion = await readMessageInclusion(node, view, txHash, message);
  if (inclusion.status === 'not-included') {
    return { status: 'waiting', l1Block, reason: 'not-included' };
  }
  const { receipt } = inclusion;
  if (inclusion.status === 'not-sent') {
    const reason = receipt.hasExecutionReverted() ? 'reverted' : 'wrong-data';
    return { status: 'mismatch', l1Block, reason, isProven: isProven(receipt) };
  }
  const proof = await readMessageProof(node, view, receipt, message);
  if (proof.status === 'not-proven') {
    return { status: 'waiting', l1Block, reason: 'not-proven' };
  }
  // The vault only consumes the message of a withdrawal to pay it.
  return proof.isConsumed
    ? { status: 'finalized', l1Block }
    : {
        status: 'ready',
        l1Block,
        call: buildFinalizationCall({ deployment, withdrawal }, toOutboxWitness(proof.witness)),
      };
}

/** Looks for the event with which the vault paid a withdrawal, and returns the same status if there is none. */
async function findPayment(
  { deployment, withdrawal }: RelayWithdrawalRecord,
  l1: WithdrawalL1Client,
  l1Block: StatusL1Block,
  fromBlock: bigint,
  status: Extract<WithdrawalStatus, { status: 'unknown' | 'mismatch' }>,
): Promise<WithdrawalStatus> {
  if (fromBlock > l1Block.number) {
    return status;
  }
  try {
    const [payment] = await l1.getLogs({
      address: deployment.vault.toString(),
      event: getAbiItem({ abi: RELAY_VAULT_ABI, name: 'WithdrawalFinalized' }),
      args: { withdrawalId: computeWithdrawalId(withdrawal, deployment).toString() },
      fromBlock,
      toBlock: l1Block.number,
    });
    // Events are read by block number, so the block has to be still there.
    const { hash } = await l1.getBlock({ blockNumber: l1Block.number });
    if (hash !== l1Block.hash) {
      return status;
    }
    if (payment) {
      return { status: 'finalized', l1Block, transactionHash: payment.transactionHash };
    }
    return status.status === 'unknown' ? { ...status, hasNoPayment: true } : status;
  } catch {
    // RPCs can limit the events that they return. The status says that nobody looked.
    return status;
  }
}
