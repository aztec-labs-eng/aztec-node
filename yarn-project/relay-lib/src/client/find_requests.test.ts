import { BlockNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash, Body } from '@aztec-labs/stdlib/block';
import { siloNullifier } from '@aztec-labs/stdlib/hash';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import { MinedTxReceipt, PendingTxReceipt, TxEffect, TxExecutionResult, TxStatus } from '@aztec-labs/stdlib/tx';
import { mock } from 'jest-mock-extended';

import { buildProofRequest } from '../builders.js';
import { makeRelayTx } from '../test/l2_txs.js';
import { findRequestById, findRequestsByTxHash } from './find_requests.js';

const NOW = 1_900_000_000n;

describe('finding requests', () => {
  const deployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const [first, second, other] = [1, 2, 3].map(salt =>
    buildProofRequest(
      { deployment, app: AztecAddress.fromNumberUnsafe(4), salt: new Fr(salt), anchorTimestamp: NOW },
      { latencyTip: 5n, latencyDeadline: NOW + 60n },
    ),
  );
  const blockHash = BlockHash.random();
  let effects: TxEffect;
  let isMined: boolean;
  let hasEffects: boolean;
  let blockEffects: TxEffect[];

  const node = mock<AztecNode>();
  node.getTxReceipt.mockImplementation(txHash => {
    const block = [blockHash, BlockNumber(7), SlotNumber(8), 0, EpochNumber(9)] as const;
    const mined = new MinedTxReceipt(
      txHash,
      TxStatus.CHECKPOINTED,
      TxExecutionResult.SUCCESS,
      0n,
      ...block,
      hasEffects ? effects : undefined,
    );
    return Promise.resolve((isMined ? mined : new PendingTxReceipt(txHash, undefined)) as never);
  });
  node.findLeavesIndexes.mockImplementation((_tip, tree, leaves) =>
    Promise.resolve(
      leaves.map(leaf =>
        tree === MerkleTreeId.NULLIFIER_TREE && effects.nullifiers.some(value => value.equals(leaf))
          ? { data: 1n, l2BlockNumber: BlockNumber(7), l2BlockHash: blockHash }
          : undefined,
      ),
    ),
  );
  node.getBlock.mockImplementation(query =>
    Promise.resolve(
      (query as { hash: BlockHash }).hash.equals(blockHash) ? ({ body: new Body(blockEffects) } as never) : undefined,
    ),
  );

  beforeEach(async () => {
    isMined = true;
    hasEffects = true;
    ({ effects } = await makeRelayTx(deployment, [{ core: first.core }, { core: second.core }]));
    effects.nullifiers = [Fr.random(), await siloNullifier(deployment.ledger, second.id)];
    blockEffects = [TxEffect.empty(), effects];
  });

  it('makes a record of each request in a transaction', async () => {
    const records = [first, second].map(({ core }) => ({ deployment, core, txHash: effects.txHash }));
    expect(await findRequestsByTxHash(effects.txHash, deployment, node)).toMatchObject({ status: 'found', records });
  });

  it('tells a transaction without requests from one that is not in a block, or whose effects are lost', async () => {
    const otherDeployment = { ...deployment, ledger: AztecAddress.fromNumberUnsafe(20) };
    expect(await findRequestsByTxHash(effects.txHash, otherDeployment, node)).toEqual({ status: 'found', records: [] });
    hasEffects = false;
    expect(await findRequestsByTxHash(effects.txHash, deployment, node)).toEqual({ status: 'history-unavailable' });
    isMined = false;
    expect(await findRequestsByTxHash(effects.txHash, deployment, node)).toEqual({ status: 'not-found' });
  });

  it('finds a request without the hash of its transaction', async () => {
    expect(await findRequestById(second.id, deployment, node, 'checkpointed')).toMatchObject({
      status: 'found',
      record: { core: second.core, txHash: effects.txHash },
    });
    expect(await findRequestById(other.id, deployment, node, 'checkpointed')).toEqual({ status: 'not-found' });
  });

  it('does not say that a request was not issued if the node lost its block, or does not answer', async () => {
    blockEffects = [];
    expect(await findRequestById(second.id, deployment, node, 'checkpointed')).toEqual({
      status: 'history-unavailable',
    });
    node.findLeavesIndexes.mockRejectedValueOnce(new Error('Offline'));
    await expect(findRequestById(second.id, deployment, node, 'checkpointed')).rejects.toMatchObject({
      name: 'UnknownStatusError',
      reason: 'node-failed',
    });
  });
});
