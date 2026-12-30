import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { L2TxRef, LookupInputs, RelayTerms } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import { getEpochAtSlot } from '@aztec-labs/stdlib/epoch-helpers';
import type { IndexedTxEffect } from '@aztec-labs/stdlib/tx';

import type { NodeDeployment } from './deployment.js';
import type { RelayWitnesses } from './message-witnesses.js';
import { RelayRejectedError } from './rejection.js';
import type { RelayCandidate } from './request.js';

/** The part of the L2 chain of the node that says where a block is. */
export type InclusionSource = Pick<L2BlockSource, 'getBlockData' | 'getL1Constants'>;

/** What a lookup needs that is not in the L2 chain. */
type LookupContext = {
  terms: RelayTerms;
  executor: EthAddress;
  deployment: Pick<NodeDeployment, 'l1ChainId' | 'rollupVersion' | 'rollupAddress'>;
};

/**
 * Collects what a server or an L1 contract needs to return the arguments of a request, from the blocks that have the
 * request and its messages now.
 * @throws RelayRejectedError if one of those blocks is no longer in the chain of the node.
 */
export async function buildLookupInputs(
  { request, payload }: RelayCandidate,
  { terms, executor, deployment }: LookupContext,
  requestTx: IndexedTxEffect,
  { witnesses, locations }: Pick<RelayWitnesses, 'witnesses' | 'locations'>,
  source: InclusionSource,
): Promise<LookupInputs> {
  const { id, core } = request;
  const { app, salt } = core;
  const messages = await Promise.all(
    locations.map(async ({ tx, index }, i) => ({
      sourceTx: await getTxRef(tx, source),
      messageIndexInTx: index,
      witness: witnesses[i],
    })),
  );
  const context = {
    relayRequestId: id,
    app,
    salt,
    deadline: terms.deadline,
    maxArgsLen: terms.maxArgsLen,
    l1ChainId: BigInt(deployment.l1ChainId),
    rollup: deployment.rollupAddress,
    rollupVersion: deployment.rollupVersion,
    executor,
    requestTx: await getTxRef(requestTx, source),
  };
  return { payload, context, messages };
}

async function getTxRef(tx: IndexedTxEffect, source: InclusionSource): Promise<L2TxRef> {
  // By its hash, since another block can take its number at any time.
  const block = await source.getBlockData({ hash: tx.l2BlockHash });
  if (!block) {
    throw new RelayRejectedError('stale', 'new-state', `L2 block ${tx.l2BlockNumber} is no longer in the chain`);
  }
  return {
    txHash: tx.data.txHash,
    txIndexInBlock: tx.txIndexInBlock,
    blockHash: tx.l2BlockHash,
    blockNumber: tx.l2BlockNumber,
    checkpointNumber: block.checkpointNumber,
    slot: BigInt(tx.slotNumber),
    epoch: BigInt(getEpochAtSlot(tx.slotNumber, await source.getL1Constants())),
  };
}
