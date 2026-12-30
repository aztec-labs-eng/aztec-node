import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { type L2ToL1MembershipWitness, getL2ToL1MessageLeafId } from '@aztec-labs/stdlib/messaging';
import { type MinedTxReceipt, type TxHash, TxStatus } from '@aztec-labs/stdlib/tx';

import {
  type L1View,
  OUTBOX_ABI,
  ROLLUP_ABI,
  UnknownStatusError,
  ask,
  assertNodeIsSynced,
  assertWitnessOfRoot,
} from './l1_view.js';

/** What reads L2, which any Aztec node answers. */
export type MessageNode = Pick<
  AztecNode,
  'getBlockData' | 'getL2ToL1MembershipWitness' | 'getNodeInfo' | 'getSyncedL1Timestamp' | 'getTxReceipt'
>;

/** The receipt of a transaction in a block, with its effects. */
export type ReceiptWithEffects = MinedTxReceipt<{ includeTxEffect: true }>;

/** Whether the L2 chain has a message to the vault. */
export type MessageInclusion =
  /** Its transaction is in the mempool. */
  | { status: 'not-included' }
  /** Its transaction is in a block, and did not send it. */
  | { status: 'not-sent'; receipt: ReceiptWithEffects }
  | { status: 'sent'; receipt: ReceiptWithEffects };

/** Whether the Outbox has a message to the vault, on an L1 block. */
export type MessageProof =
  | { status: 'not-proven' }
  /** The Outbox has a root with it, to which the witness leads. Only the vault can consume it, and only once. */
  | { status: 'proven'; witness: L2ToL1MembershipWitness; isConsumed: boolean };

/** Looks for a message in the L2 chain. Throws an `UnknownStatusError` if the node does not know. */
export async function readMessageInclusion(
  node: MessageNode,
  view: L1View,
  txHash: TxHash,
  message: Fr,
): Promise<MessageInclusion> {
  const receipt = await ask('node-failed', () => node.getTxReceipt(txHash, { includeTxEffect: true }));
  if (!receipt.isMined()) {
    await assertNodeIsSynced(node, view.timestamp);
    if (receipt.isPending()) {
      return { status: 'not-included' };
    }
    throw new UnknownStatusError('transaction-not-found');
  }
  if (!receipt.txEffect) {
    throw new UnknownStatusError('node-failed', new Error('The receipt does not have the effects of the transaction'));
  }
  const isSent = receipt.txEffect.l2ToL1Msgs.some(hash => hash.equals(message));
  return { status: isSent ? 'sent' : 'not-sent', receipt };
}

/**
 * Looks for a message of an L2 transaction in the Outbox. Throws an `UnknownStatusError` if the node and L1 do not know or
 * do not agree.
 */
export async function readMessageProof(
  node: MessageNode,
  view: L1View,
  receipt: ReceiptWithEffects,
  message: Fr,
): Promise<MessageProof> {
  const witness = await ask('node-failed', () => node.getL2ToL1MembershipWitness(receipt.txHash, message));
  if (!witness) {
    await assertNotProven(node, view, receipt);
    return { status: 'not-proven' };
  }
  await assertWitnessOfRoot(witness, message);
  const root = await ask('l1-failed', () =>
    view.l1.readContract({
      address: view.outbox,
      abi: OUTBOX_ABI,
      functionName: 'getRootData',
      args: [BigInt(witness.epochNumber), BigInt(witness.numCheckpointsInEpoch)],
      blockHash: view.block.hash,
    }),
  );
  if (!witness.root.equals(Fr.fromHexString(root))) {
    throw new UnknownStatusError('rpcs-disagree');
  }
  const isConsumed = await ask('l1-failed', () =>
    view.l1.readContract({
      address: view.outbox,
      abi: OUTBOX_ABI,
      functionName: 'hasMessageBeenConsumedAtEpoch',
      args: [BigInt(witness.epochNumber), getL2ToL1MessageLeafId(witness)],
      blockHash: view.block.hash,
    }),
  );
  return { status: 'proven', witness, isConsumed };
}

/** Whether the node says that L1 has the proof of the block of a transaction. */
export function isProven({ status }: Pick<MinedTxReceipt, 'status'>): boolean {
  return status === TxStatus.PROVEN || status === TxStatus.FINALIZED;
}

/** Fails if the block of a transaction is proven for L1, or for the node, although the node has no witness for it. */
async function assertNotProven(node: MessageNode, view: L1View, receipt: ReceiptWithEffects): Promise<void> {
  // By hash, since the chain of the node can change after it gives the receipt.
  const block = await ask('node-failed', () => node.getBlockData(receipt.blockHash));
  if (!block) {
    throw new UnknownStatusError(
      'node-failed',
      new Error(`The node does not have block ${receipt.blockHash} any more`),
    );
  }
  const provenCheckpoint = await ask('l1-failed', () =>
    view.l1.readContract({
      address: view.rollup,
      abi: ROLLUP_ABI,
      functionName: 'getProvenCheckpointNumber',
      blockHash: view.block.hash,
    }),
  );
  if (provenCheckpoint >= BigInt(block.checkpointNumber)) {
    throw new UnknownStatusError('node-behind');
  }
  if (isProven(receipt)) {
    throw new UnknownStatusError('rpcs-disagree');
  }
}
