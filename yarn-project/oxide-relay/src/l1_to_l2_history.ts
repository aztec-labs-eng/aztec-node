// Modified from yarn-project/oxide-client/src/l1_to_l2_history.ts
// and yarn-project/oxide-lib-tee/src/membership.ts of Oxide. See NOTICE.md.
import { DomainSeparator, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { MembershipWitness, SiblingPath } from '@aztec-labs/foundation/trees';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import type { ChainDataSource } from './chain_data_source.js';
import { PermanentError } from './errors.js';

type L1ToL2MessageWitness = MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>;

let emptySubtreeHashes: Promise<Fr[]> | undefined;

/**
 * Returns the witness that a message from L1 had in the tree of a past block, from the one that it has now. Nodes only
 * keep the trees of recent blocks.
 * @throws PermanentError if the block did not have the message.
 * @throws if the result does not lead to the root in the header of the block, so it never
 * returns what a wrong answer of the source leads to.
 */
export async function fetchHistoricalL1ToL2MessageWitness(
  chain: Pick<ChainDataSource, 'getL1ToL2MessageMembershipWitness' | 'getL1ToL2MessageHash'>,
  messageHash: Fr,
  header: BlockHeader,
): Promise<L1ToL2MessageWitness> {
  const { root, nextAvailableLeafIndex } = header.state.l1ToL2MessageTree;
  const size = BigInt(nextAvailableLeafIndex);
  if (size === 0n) {
    throw new PermanentError('The block had no messages from L1');
  }
  const lastLeaf = await chain.getL1ToL2MessageHash(size - 1n);
  if (!lastLeaf) {
    throw new Error(`There is no message from L1 at index ${size - 1n}`);
  }
  const [current, last] = await Promise.all([
    chain.getL1ToL2MessageMembershipWitness(messageHash),
    chain.getL1ToL2MessageMembershipWitness(lastLeaf),
  ]);
  if (last?.leafIndex !== size - 1n) {
    throw new Error(`The current tree does not have the message from L1 ${lastLeaf}`);
  }
  if (!current || current.leafIndex > last.leafIndex) {
    throw new PermanentError(`The block did not have the message from L1 ${messageHash}`);
  }
  const siblings = await rebuildSiblings(current, last, lastLeaf);
  const witness = MembershipWitness.fromSiblingPath(
    current.leafIndex,
    new SiblingPath(
      L1_TO_L2_MSG_TREE_HEIGHT,
      siblings.map(sibling => sibling.toBuffer()),
    ),
  );
  if (!(await computeRoot(messageHash, witness)).equals(root)) {
    throw new Error(`The witness of the message from L1 ${messageHash} does not lead to the root of the block`);
  }
  return witness;
}

/**
 * Returns the siblings of a leaf when another one was the last of the tree, from the current siblings of both.
 *
 * Leaves are only added, so a sibling whose leaves are all up to the last one has not changed. One whose leaves are all
 * after it was empty. At most one sibling has leaves on both sides, and it is an ancestor of the last leaf, which only
 * has empty subtrees to its right.
 */
async function rebuildSiblings(leaf: L1ToL2MessageWitness, last: L1ToL2MessageWitness, lastLeaf: Fr): Promise<Fr[]> {
  const empty = await getEmptySubtreeHashes();
  const siblings: Fr[] = [];
  let lastAncestor = lastLeaf;
  for (let level = 0; level < L1_TO_L2_MSG_TREE_HEIGHT; level++) {
    const siblingPosition = (leaf.leafIndex >> BigInt(level)) ^ 1n;
    const lastPosition = last.leafIndex >> BigInt(level);
    const isLastFull = (last.leafIndex + 1n) % (1n << BigInt(level)) === 0n;
    if (siblingPosition > lastPosition) {
      siblings.push(empty[level]);
    } else if (siblingPosition < lastPosition || isLastFull) {
      siblings.push(leaf.siblingPath[level]);
    } else {
      siblings.push(lastAncestor);
    }
    lastAncestor =
      lastPosition % 2n === 1n
        ? await merkleHash(last.siblingPath[level], lastAncestor)
        : await merkleHash(lastAncestor, empty[level]);
  }
  return siblings;
}

/** Returns the root of an empty subtree of each height, from the one of a leaf. */
function getEmptySubtreeHashes(): Promise<Fr[]> {
  emptySubtreeHashes ??= (async () => {
    const hashes = [Fr.ZERO];
    for (let level = 1; level <= L1_TO_L2_MSG_TREE_HEIGHT; level++) {
      hashes.push(await merkleHash(hashes[level - 1], hashes[level - 1]));
    }
    return hashes;
  })();
  return emptySubtreeHashes;
}

async function computeRoot(leaf: Fr, { leafIndex, siblingPath }: L1ToL2MessageWitness): Promise<Fr> {
  let node = leaf;
  for (const [level, sibling] of siblingPath.entries()) {
    const isRight = (leafIndex >> BigInt(level)) % 2n === 1n;
    node = isRight ? await merkleHash(sibling, node) : await merkleHash(node, sibling);
  }
  return node;
}

function merkleHash(left: Fr, right: Fr): Promise<Fr> {
  return poseidon2HashWithSeparator([left, right], DomainSeparator.MERKLE_HASH);
}
