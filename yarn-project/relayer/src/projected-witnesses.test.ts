import { CheckpointNumber, type EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type MessageReference, type RelayDeployment, RelayFlag } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { ExpectedProofs } from './expected-proofs.js';
import { MessageWitnessFinder, type RelayWitnesses } from './message-witnesses.js';
import { ProjectedWitnessFinder } from './projected-witnesses.js';
import { toRelayResult } from './rejection.js';
import { TestL2Chain } from './test/l2_chain.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { makeExecutionPayload } from './test/requests.js';

describe('ProjectedWitnessFinder', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 31337,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(3),
    vault: EthAddress.random(),
  };

  /** Roots of the only epoch, by the number of checkpoints that they cover. */
  let roots: Fr[];
  let chain: TestL2Chain;
  let jobs: TestProverJobs;
  let expected: ExpectedProofs;
  let canonical: MessageWitnessFinder;
  let projected: ProjectedWitnessFinder;

  const state = {
    getOutboxRoot: (_epoch: EpochNumber, numCheckpointsInEpoch: number) =>
      Promise.resolve(roots[numCheckpointsInEpoch - 1]),
  };

  beforeEach(() => {
    roots = times(32, () => Fr.ZERO);
    chain = new TestL2Chain({ getRoots: () => Promise.resolve(roots) });
    jobs = new TestProverJobs(chain);
    expected = new ExpectedProofs(jobs);
    expected.start();
    canonical = new MessageWitnessFinder(chain);
    projected = new ProjectedWitnessFinder(chain, canonical);
  });

  /** Message hashes have 248 bits. */
  const randomMessage = () => sha256ToField([Fr.random()]);

  const addRequest = (references: MessageReference[], messages: Fr[] = [], flags: number = RelayFlag.WITNESSES) =>
    chain.addRequest(deployment, { ...makeExecutionPayload(), flags, messages: references }, {}, messages);

  /** Adds a request with a message of its own transaction. */
  const addOwnMessage = () => {
    const hash = randomMessage();
    return addRequest([{ hash }], [hash]);
  };

  const land = (numBlocks: number) => {
    roots[numBlocks - 1] = chain.getRootAt(numBlocks);
    chain.provenBlock = Math.max(chain.provenBlock, numBlocks);
  };

  const project = (candidate: ReturnType<typeof addRequest>) => projected.find(candidate, expected.getProofs(), state);

  const reject = async (candidate: ReturnType<typeof addRequest>) => {
    const result = await toRelayResult(() => project(candidate));
    return result.status === 'rejected' ? result.rejection.code : result;
  };

  it('finds the same witnesses as after the proof, in the order of the request', async () => {
    const [first, second, third] = times(3, () => randomMessage());
    const { txHash } = chain.addTx([first, first, second]).data;
    const candidate = addRequest(
      [{ hash: third }, { hash: first, index: 1, txHash }, { hash: second, txHash }],
      [third],
    );
    chain.addTx([randomMessage()]);
    chain.addTx([randomMessage()]);
    jobs.prove(3);
    const { witnesses, locations, proof } = await project(candidate);
    expect(proof.toCheckpoint).toBe(3);

    land(3);
    const found = await canonical.find(candidate, state);
    expect({ witnesses, locations }).toEqual({ witnesses: found.witnesses, locations: found.locations });
  });

  it('are other ones if a shorter or a longer proof lands first', async () => {
    const candidate = addOwnMessage();
    times(3, () => chain.addTx([randomMessage()]));
    jobs.prove(3);
    const { witnesses } = await project(candidate);
    land(4);
    const { witnesses: longer } = await canonical.find(candidate, state);
    expect(longer).not.toEqual(witnesses);
    land(2);
    // Another finder, since the first one goes on with the root that it had.
    const { witnesses: shorter } = await new MessageWitnessFinder(chain).find(candidate, state);
    expect(shorter).not.toEqual(witnesses);
    expect(shorter).not.toEqual(longer);
  });

  it('are for the first proof that covers the last message', async () => {
    const [hash, other] = [randomMessage(), randomMessage()];
    const candidate = addRequest([{ hash }, { hash: other, txHash: undefined }], [hash, other]);
    const { txHash } = chain.addTx([hash]).data;
    const late = addRequest([{ hash, txHash }], []);
    chain.addTx([]);
    [4, 3, 1].forEach(blocks => jobs.prove(blocks));
    expect((await project(candidate)).proof.toCheckpoint).toBe(1);
    // The request is after its message, and does not need the proof of its own block.
    expect((await project(late)).proof.toCheckpoint).toBe(3);
  });

  it('wait for the proof of the request itself if it asks for that', async () => {
    const hash = randomMessage();
    const { txHash } = chain.addTx([hash]).data;
    chain.addTx([]);
    const candidate = addRequest([{ hash, txHash }], [], RelayFlag.WITNESSES | RelayFlag.REQUIRE_PROVEN);
    jobs.prove(2);
    expect(await reject(candidate)).toBe('not-proven');
    jobs.prove(3);
    expect((await project(candidate)).proof.toCheckpoint).toBe(3);
  });

  it('use the root on L1 for a message that is already proven', async () => {
    const hash = randomMessage();
    const { txHash } = chain.addTx([hash]).data;
    const own = randomMessage();
    const candidate = addRequest([{ hash, txHash }, { hash: own }], [own]);
    land(1);
    jobs.prove(2);
    const { witnesses } = await project(candidate);
    expect(witnesses.map(({ numCheckpointsInEpoch }) => numCheckpointsInEpoch)).toEqual([1n, 2n]);
    land(2);
    expect((await canonical.find(candidate, state)).witnesses).toEqual(witnesses);
  });

  it('are not there for a message that no proof covers', async () => {
    chain.addTx([]);
    const candidate = addOwnMessage();
    expect(await reject(candidate)).toBe('not-proven');
    jobs.prove(1);
    expect(await reject(candidate)).toBe('not-proven');
  });

  it('are not there while a checkpoint of the proof is not on L1', async () => {
    const candidate = addOwnMessage();
    chain.addTx([]);
    jobs.prove(2);
    chain.checkpointedBlock = 1;
    expect(await reject(candidate)).toBe('stale');
    chain.checkpointedBlock = 2;
    expect((await project(candidate)).proof.toCheckpoint).toBe(2);
  });

  it('are not there for a job with another range or another archive than the node', async () => {
    const candidate = addOwnMessage();
    chain.addTx([]);
    const other = jobs.prove(2, { endArchiveRoot: Fr.random() });
    expect(await reject(candidate)).toBe('stale');
    jobs.end(other, 'cancelled');
    jobs.prove(2, { fromCheckpoint: CheckpointNumber(0) });
    expect(await reject(candidate)).toBe('stale');
  });

  it('load the blocks of a checkpoint once for all its messages and requests', async () => {
    const [first, second] = [randomMessage(), randomMessage()];
    const candidate = addRequest([{ hash: first }, { hash: second }], [first, second]);
    chain.addTx([]);
    jobs.prove(2);
    await Promise.all([project(candidate), project(candidate)]);
    jobs.prove(1);
    await project(candidate);
    expect(chain.loadedBlockCount).toBe(1);
  });

  it('load a checkpoint again if a reorg replaces it, or if it could not be read', async () => {
    const candidate = addOwnMessage();
    jobs.prove(1);
    const getBlocks = chain.getBlocks.bind(chain);
    chain.getBlocks = () => Promise.reject(new Error('The store is closed'));
    await expect(project(candidate)).rejects.toThrow('The store is closed');
    chain.getBlocks = getBlocks;
    await project(candidate);
    const other = randomMessage();
    chain.prune(0);
    const replaced = addRequest([{ hash: other }], [other]);
    jobs.prove(1);
    const { witnesses } = await projected.find(replaced, expected.getProofs().slice(-1), state);
    land(1);
    expect((await canonical.find(replaced, state)).witnesses).toEqual(witnesses);
    expect(chain.loadedBlockCount).toBe(2);
  });

  it('are not there if the chain changes while the blocks are read', async () => {
    const candidate = addOwnMessage();
    jobs.prove(1);
    const getBlocks = chain.getBlocks.bind(chain);
    chain.getBlocks = query => {
      chain.reincludeTx(candidate.request.txHash);
      return getBlocks(query);
    };
    expect(await reject(candidate)).toBe('stale');
  });

  it('are not there once a reorg changes what the proof covers', async () => {
    const candidate = addOwnMessage();
    const { data } = chain.addTx([randomMessage()]);
    jobs.prove(2);
    await project(candidate);
    chain.reincludeTx(data.txHash);
    expect(await reject(candidate)).toBe('stale');
    chain.reincludeTx(candidate.request.txHash);
    jobs.prove(2);
    expect(await reject(candidate)).toBe('stale');
  });

  it('are not there if the messages do not match the header that is on L1', async () => {
    const candidate = addOwnMessage();
    jobs.prove(1);
    const getCheckpointsData = chain.getCheckpointsData.bind(chain);
    chain.getCheckpointsData = async query =>
      (await getCheckpointsData(query)).map(data => ({
        ...data,
        header: { ...data.header, epochOutHash: Fr.random() },
      }));
    expect(await reject(candidate)).toBe('root-mismatch');
  });

  it('never reach what finds the canonical ones, nor can be used as them', async () => {
    const candidate = addOwnMessage();
    chain.addTx([randomMessage()]);
    jobs.prove(1);
    const witnesses = await project(candidate);
    expect(await toRelayResult(() => canonical.find(candidate, state))).toMatchObject({ status: 'rejected' });
    // @ts-expect-error - Nothing that builds a call for L1 as it is can take them.
    const _: RelayWitnesses = { ...witnesses, roots: [] };
  });
});
