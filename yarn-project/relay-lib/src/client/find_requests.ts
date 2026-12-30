import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { BlockParameter } from '@aztec-labs/stdlib/block';
import { siloNullifier } from '@aztec-labs/stdlib/hash';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import type { TxEffect, TxHash } from '@aztec-labs/stdlib/tx';

import type { RelayDeployment } from '../commitments.js';
import { findIssuedRequests } from '../l2_requests.js';
import { type RelayRequestRecord, createRelayRequestRecord, getRecordId } from '../record.js';
import { ask } from './l1_view.js';

/** What was found, or why nothing was. If the node does not answer, the search fails with an `UnknownStatusError`. */
export type SearchResult<T> =
  | ({ status: 'found' } & T)
  /** The node knows that no block has it, as of the block until which it looked. */
  | { status: 'not-found' }
  /** A block has it, and the node does not keep what the block did. Another node can. */
  | { status: 'history-unavailable' };

/**
 * Finds all the requests of a deployment that a transaction issued. A transaction in a block that issued none is `found`,
 * with no records. The records do not have the payloads, which nodes only keep for a while.
 */
export async function findRequestsByTxHash(
  txHash: TxHash,
  deployment: RelayDeployment,
  node: Pick<AztecNode, 'getTxReceipt'>,
): Promise<SearchResult<{ records: RelayRequestRecord[] }>> {
  const receipt = await ask('node-failed', () => node.getTxReceipt(txHash, { includeTxEffect: true }));
  if (!receipt.isMined()) {
    return { status: 'not-found' };
  }
  if (!receipt.txEffect) {
    return { status: 'history-unavailable' };
  }
  return { status: 'found', records: await makeRecords(receipt.txEffect, deployment) };
}

/**
 * Finds a request, whatever transaction issued it. The ledger emits the ID of each request as a nullifier, so one
 * transaction has it at most, and a request that has one can never be issued again. The record does not have the payload.
 * @param tip - L2 block until which to look. A block that is not final can still be replaced.
 */
export async function findRequestById(
  requestId: Fr,
  deployment: RelayDeployment,
  node: Pick<AztecNode, 'findLeavesIndexes' | 'getBlock'>,
  tip: BlockParameter,
): Promise<SearchResult<{ record: RelayRequestRecord }>> {
  const nullifier = await siloNullifier(deployment.ledger, requestId);
  const [found] = await ask('node-failed', () => node.findLeavesIndexes(tip, MerkleTreeId.NULLIFIER_TREE, [nullifier]));
  if (!found) {
    return { status: 'not-found' };
  }
  const block = await ask('node-failed', () =>
    node.getBlock({ hash: found.l2BlockHash }, { includeTransactions: true }),
  );
  const effect = block?.body.txEffects.find(({ nullifiers }) => nullifiers.some(value => value.equals(nullifier)));
  const records = effect ? await makeRecords(effect, deployment) : [];
  const record = records.find(other => getRecordId(other).equals(requestId));
  return record ? { status: 'found', record } : { status: 'history-unavailable' };
}

async function makeRecords(effect: TxEffect, deployment: RelayDeployment): Promise<RelayRequestRecord[]> {
  const { requests } = await findIssuedRequests(effect, deployment);
  return requests.map(({ core }) => createRelayRequestRecord(deployment, { core }, effect.txHash));
}
