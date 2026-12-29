import type { EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type MessageReference, type OutboxWitness, type RelayDeployment, RelayFlag } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';

import { MessageWitnessFinder } from './message-witnesses.js';
import { RelayRejectedError, type RelayRejection, toRelayResult } from './rejection.js';
import { TestL2Chain } from './test/l2_chain.js';
import { makeExecutionPayload } from './test/requests.js';

describe('MessageWitnessFinder', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 31337,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(3),
    vault: EthAddress.random(),
  };

  /** Roots of the only epoch, by the number of checkpoints that they cover. */
  let nodeRoots: Fr[];
  let l1Roots: Fr[];
  let chain: TestL2Chain;
  let finder: MessageWitnessFinder;

  const state = {
    getOutboxRoot: (_epoch: EpochNumber, numCheckpointsInEpoch: number) =>
      Promise.resolve(l1Roots[numCheckpointsInEpoch - 1]),
  };

  beforeEach(() => {
    nodeRoots = times(32, () => Fr.ZERO);
    l1Roots = nodeRoots;
    chain = new TestL2Chain({ getRoots: () => Promise.resolve(nodeRoots) });
    finder = new MessageWitnessFinder(chain);
  });

  /** Message hashes have 248 bits. */
  const randomMessage = () => sha256ToField([Fr.random()]);

  /** Computes the root that a witness proves a message against. */
  const computeRoot = (message: Fr, { leafIndex, path }: OutboxWitness) =>
    path.reduce((node, sibling, level) => {
      const isRight = (leafIndex >> BigInt(level)) & 1n;
      return sha256ToField(isRight ? [Fr.fromString(sibling), node] : [node, Fr.fromString(sibling)]);
    }, message);

  const addRequest = (references: MessageReference[], messages: Fr[] = []) => {
    const payload = { ...makeExecutionPayload(), flags: RelayFlag.WITNESSES, messages: references };
    return chain.addRequest(deployment, payload, {}, messages);
  };

  const prove = (numBlocks: number) => {
    nodeRoots[numBlocks - 1] = chain.getRoot();
    chain.provenBlock = numBlocks;
  };

  const reject = async (candidate: ReturnType<typeof addRequest>): Promise<RelayRejection> => {
    const result = await toRelayResult(() => finder.find(candidate, state));
    if (result.status === 'ok') {
      throw new Error('It was not rejected');
    }
    return result.rejection;
  };

  it('finds messages of several transactions, in the order of the request', async () => {
    const [first, second, third] = times(3, () => randomMessage());
    const other = chain.addTx([first, first, second]);
    const { txHash } = other.data;
    const candidate = addRequest(
      [{ hash: third }, { hash: first, index: 1, txHash }, { hash: second, txHash }],
      [third],
    );
    prove(2);

    const { witnesses, requestWitness, roots } = await finder.find(candidate, state);
    const root = chain.getRoot();
    expect([third, first, second].map((message, i) => computeRoot(message, witnesses[i]))).toEqual([root, root, root]);
    // The first message is twice in its transaction, and the request wants the second one.
    expect(witnesses[1].leafIndex % 2n).toEqual(1n);
    expect(requestWitness).toBeUndefined();
    expect(roots).toEqual([{ epoch: 3, numCheckpointsInEpoch: 2, root }]);
  });

  it('finds the payment message of a request without its payload', async () => {
    const { request } = addRequest([], [randomMessage()]);
    const withoutPayload = { ...request, payload: { status: 'unavailable', reason: 'not-seen' } } as const;
    await expect(finder.findPaymentWitness(withoutPayload, state)).rejects.toThrow(RelayRejectedError);
    prove(1);
    const witness = await finder.findPaymentWitness(withoutPayload, state);
    expect(computeRoot(request.messageHash, witness)).toEqual(chain.getRoot());

    chain.prune(0);
    nodeRoots[0] = Fr.ZERO;
    await expect(finder.findPaymentWitness(withoutPayload, state)).rejects.toThrow(RelayRejectedError);
  });

  it('finds the payment message of a request without its transaction, also if that is in another block by now', async () => {
    const { request } = addRequest([], [randomMessage()]);
    chain.addTx([randomMessage()]);
    chain.reincludeTx(request.txHash);
    prove(2);
    const getTxEffect = jest.spyOn(chain, 'getTxEffect').mockResolvedValue(undefined);
    const witness = await finder.findPaymentWitness(request, state);
    expect(computeRoot(request.messageHash, witness)).toEqual(chain.getRoot());
    getTxEffect.mockRestore();
  });

  it('does not ask the node to prove messages that wait for a proof', async () => {
    const hash = randomMessage();
    const { txHash } = chain.addTx([hash]).data;
    const candidate = addRequest([{ hash, txHash }]);
    chain.addTx([]);
    expect(await reject(candidate)).toMatchObject({ code: 'not-proven', retry: 'when-proven', awaitedBlock: 1 });
    expect(chain.witnessCount).toEqual(0);
  });

  it('waits until the L1 state has the root that the node has', async () => {
    const hash = randomMessage();
    const candidate = addRequest([{ hash }], [hash]);
    l1Roots = times(32, () => Fr.ZERO);
    prove(1);
    // The proof is there, so nobody should wait for another one.
    const rejection = await reject(candidate);
    expect(rejection).toMatchObject({ code: 'not-proven', retry: 'new-state' });
    expect(rejection.awaitedBlock).toBeUndefined();
    l1Roots = nodeRoots;
    await expect(finder.find(candidate, state)).resolves.toMatchObject({ roots: [{ numCheckpointsInEpoch: 1 }] });
  });

  it('keeps witnesses only while L1 has their root', async () => {
    const hash = randomMessage();
    const candidate = addRequest([{ hash }], [hash]);
    chain.addTx([randomMessage()]);
    prove(2);
    const { roots } = await finder.find(candidate, state);
    await finder.find(candidate, state);
    expect(chain.witnessCount).toEqual(1);

    l1Roots = times(32, () => Fr.random());
    expect(await reject(candidate)).toMatchObject({ code: 'root-mismatch', retry: 'new-state' });
    l1Roots = nodeRoots;
    expect((await finder.find(candidate, state)).roots).toEqual(roots);
  });

  it('rejects for good what the transaction of the request does not have', async () => {
    const hash = randomMessage();
    const messages = [hash, hash];
    expect(await reject(addRequest([{ hash }], messages))).toMatchObject({
      code: 'invalid-request',
      retry: 'never',
      reason: 'ambiguous_message',
    });
    expect(await reject(addRequest([{ hash: randomMessage() }], messages))).toMatchObject({
      retry: 'never',
      reason: 'message_not_found',
    });
    expect(await reject(addRequest([{ hash, index: 0 }], messages))).toMatchObject({
      retry: 'never',
      reason: 'message_hash_mismatch',
    });
  });

  it('rejects what another transaction does not have, for good once that one is final', async () => {
    const txHash = TxHash.random();
    const candidate = addRequest([{ hash: randomMessage(), txHash }]);
    expect(await reject(candidate)).toMatchObject({
      code: 'message-not-found',
      retry: 'new-state',
      reason: 'source_transaction_not_found',
    });
    const { l2BlockNumber } = chain.addTx([randomMessage()], txHash);
    expect(await reject(candidate)).toMatchObject({ retry: 'new-state', reason: 'message_not_found' });
    chain.finalBlock = l2BlockNumber;
    expect(await reject(candidate)).toMatchObject({ code: 'invalid-request', retry: 'never' });
  });

  it('rejects a request whose transaction is in another block', async () => {
    const hash = randomMessage();
    const candidate = addRequest([{ hash }], [hash]);
    prove(1);
    chain.reincludeTx(candidate.request.txHash);
    expect(await reject(candidate)).toMatchObject({ code: 'stale', retry: 'new-state' });
  });

  it('can go on after the node fails', async () => {
    const hash = randomMessage();
    const candidate = addRequest([{ hash }], [hash]);
    prove(1);
    const spy = jest.spyOn(chain, 'getL2ToL1MembershipWitness').mockRejectedValue(new Error('does not match Outbox'));
    expect(await reject(candidate)).toMatchObject({ code: 'unavailable', retry: 'after-error' });
    spy.mockRestore();
    await expect(finder.find(candidate, state)).resolves.toMatchObject({ witnesses: [expect.anything()] });
  });
});
