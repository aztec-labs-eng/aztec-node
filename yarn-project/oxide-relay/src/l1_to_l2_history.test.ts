import { DomainSeparator, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import { TreeLeafIndex } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { MembershipWitness, SiblingPath } from '@aztec-labs/foundation/trees';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { BlockHeader, StateReference } from '@aztec-labs/stdlib/tx';

import { PermanentError } from './errors.js';
import { fetchHistoricalL1ToL2MessageWitness } from './l1_to_l2_history.js';

describe('history of messages from L1', () => {
  const messages = times(19, i => new Fr(1000 + i));
  let empty: Fr[];

  const hash = (left: Fr, right: Fr) => poseidon2HashWithSeparator([left, right], DomainSeparator.MERKLE_HASH);

  /** Returns the nodes of each level of a tree, without the empty ones. */
  const buildTree = async (leaves: Fr[]) => {
    const levels = [leaves];
    for (let level = 0; level < L1_TO_L2_MSG_TREE_HEIGHT; level++) {
      const nodes = levels[level];
      levels.push(
        await Promise.all(
          times(Math.ceil(nodes.length / 2), i => hash(nodes[2 * i], nodes[2 * i + 1] ?? empty[level])),
        ),
      );
    }
    return levels;
  };

  const getWitness = (tree: Fr[][], index: number) => {
    const siblings = times(L1_TO_L2_MSG_TREE_HEIGHT, level => {
      const position = Math.floor(index / 2 ** level);
      return tree[level][position % 2 === 0 ? position + 1 : position - 1] ?? empty[level];
    });
    return MembershipWitness.fromSiblingPath(
      BigInt(index),
      new SiblingPath(
        L1_TO_L2_MSG_TREE_HEIGHT,
        siblings.map(sibling => sibling.toBuffer()),
      ),
    );
  };

  const makeHeader = (root: Fr, size: number) => {
    const header = BlockHeader.empty();
    const state = new StateReference(new AppendOnlyTreeSnapshot(root, TreeLeafIndex(size)), header.state.partial);
    return BlockHeader.from({ ...header, state });
  };

  const makeChain = (tree: Fr[][]) => ({
    getL1ToL2MessageHash: (index: bigint) => Promise.resolve(tree[0][Number(index)]),
    getL1ToL2MessageMembershipWitness: (message: Fr) => {
      const index = tree[0].findIndex(leaf => leaf.equals(message));
      return Promise.resolve(index < 0 ? undefined : getWitness(tree, index));
    },
  });

  beforeAll(async () => {
    empty = [Fr.ZERO];
    for (let level = 0; level < L1_TO_L2_MSG_TREE_HEIGHT; level++) {
      empty.push(await hash(empty[level], empty[level]));
    }
  });

  it('has the witness of every message in every past tree', async () => {
    const chain = makeChain(await buildTree(messages));
    for (let size = 1; size <= messages.length; size++) {
      const past = await buildTree(messages.slice(0, size));
      const header = makeHeader(past[L1_TO_L2_MSG_TREE_HEIGHT][0], size);
      for (let index = 0; index < size; index++) {
        const witness = await fetchHistoricalL1ToL2MessageWitness(chain, messages[index], header);
        expect(witness).toEqual(getWitness(past, index));
      }
    }
  });

  it('rejects messages that the block did not have', async () => {
    const chain = makeChain(await buildTree(messages));
    const past = await buildTree(messages.slice(0, 7));
    const header = makeHeader(past[L1_TO_L2_MSG_TREE_HEIGHT][0], 7);
    await expect(fetchHistoricalL1ToL2MessageWitness(chain, messages[7], header)).rejects.toThrow(PermanentError);
    await expect(fetchHistoricalL1ToL2MessageWitness(chain, new Fr(1), header)).rejects.toThrow(PermanentError);
    const empty = makeHeader(Fr.ZERO, 0);
    await expect(fetchHistoricalL1ToL2MessageWitness(chain, messages[0], empty)).rejects.toThrow(PermanentError);
  });

  it('can have a message that the chain does not know yet', async () => {
    const past = await buildTree(messages.slice(0, 7));
    const header = makeHeader(past[L1_TO_L2_MSG_TREE_HEIGHT][0], 7);
    const chain = makeChain(await buildTree(messages.slice(0, 5)));
    const failure = await fetchHistoricalL1ToL2MessageWitness(chain, messages[0], header).catch(err => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(PermanentError);
  });

  it('rejects a chain with other messages', async () => {
    const past = await buildTree(messages.slice(0, 7));
    const header = makeHeader(past[L1_TO_L2_MSG_TREE_HEIGHT][0], 7);
    const chain = makeChain(await buildTree([...messages.slice(0, 5), new Fr(1), ...messages.slice(6)]));
    await expect(fetchHistoricalL1ToL2MessageWitness(chain, messages[0], header)).rejects.toThrow('does not lead');
  });
});
