import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, sum, times, timesAsync } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { toArray } from '@aztec-labs/foundation/iterable';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import type { AztecAsyncKVStore, AztecAsyncMap } from '@aztec-labs/kv-store';
import type { RelayDeployment, RelayTerms } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash, GENESIS_CHECKPOINT_HEADER_HASH, L2Block, type L2BlockId } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  type CapturedPayload,
  type CapturedRequest,
  type RelayRequestChanges,
  type RelayRequestFilter,
  RelayRequestStore,
  type RelayRequestStoreOptions,
  getRelayRequestLimits,
  openRelayRequestDatabase,
} from './request-store.js';
import { isIncluded, isProtected } from './request.js';
import { makeCapturedRequest, makeExecutionPayload, makeRelayCore } from './test/requests.js';

describe('RelayRequestStore', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const initialBlockHash = BlockHash.random();
  const awaiting: CapturedPayload = { status: 'awaiting' };

  let dataDirectory: string;
  let database: AztecAsyncKVStore;
  let store: RelayRequestStore;
  let changes: RelayRequestChanges[];

  const makeStore = (options: Partial<RelayRequestStoreOptions> = {}) =>
    (store = new RelayRequestStore(database, {
      deployment,
      initialBlockHash,
      limits: { maxRequests: 1000, maxPayloadBytes: 10_000_000 },
      onChange: change => changes.push(change),
      ...options,
    }));

  const open = async (dataStoreMapSizeKb = 100_000) => {
    await database?.close();
    database = await openRelayRequestDatabase({ dataDirectory, dataStoreMapSizeKb });
    return makeStore();
  };

  beforeEach(async () => {
    changes = [];
    dataDirectory = await mkdtemp(join(tmpdir(), 'relay-request-store-test-'));
    await open();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await database.close();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  const makeRequest = (options?: Parameters<typeof makeCapturedRequest>[1]) => makeCapturedRequest(deployment, options);
  const makeProofOnly = (terms?: Partial<RelayTerms>): CapturedRequest => ({
    ...makeRequest({ core: makeRelayCore(undefined, terms) }),
    payload: { status: 'none' },
  });

  const makeBlock = (number: number) =>
    L2Block.random(BlockNumber(number), { txsPerBlock: 0, timestamp: BigInt(1000 + number) });

  const addBlock = async (number: number, requests: CapturedRequest[] = []) => {
    const block = await makeBlock(number);
    await store.addBlock(block, requests);
    return block;
  };

  const getBlockId = async (number: number): Promise<L2BlockId> => ({
    number: BlockNumber(number),
    hash: (await store.getL2BlockHash(number))!,
  });

  const genesis = {
    block: { number: BlockNumber.ZERO, hash: initialBlockHash.toString() },
    checkpoint: { number: CheckpointNumber.ZERO, hash: GENESIS_CHECKPOINT_HEADER_HASH.toString() },
  };

  const pruneTo = async (number: number) =>
    store.prune({ type: 'chain-pruned', block: await getBlockId(number), checkpointed: genesis, proven: genesis });

  const finalize = async (number: number, timestamp: bigint, checkpoint = 0) =>
    store.finalize(
      {
        type: 'chain-finalized',
        block: await getBlockId(number),
        checkpoint: { ...genesis.checkpoint, number: CheckpointNumber(checkpoint) },
      },
      timestamp,
    );

  const getIds = async (filter: RelayRequestFilter, range?: { from?: BlockNumber; to?: BlockNumber }) =>
    (await toArray(store.getRequests(filter, range))).map(({ id }) => id);

  /** Checks that a request is in the store, but not in the L2 chain. */
  const expectPruned = async (id: Fr) => {
    const request = await store.get(id);
    expect(request).toBeDefined();
    expect(request!.inclusion).toBeUndefined();
  };

  const getProposedNumber = async () => (await store.getL2Tips()).proposed.number;

  /** Makes the next write to a map of the store fail after some others. */
  const failWrite = (name: string, writesBefore = 0) => {
    const openMap = database.openMap.bind(database);
    let writesLeft = writesBefore;
    jest.spyOn(database, 'openMap').mockImplementation(((mapName: string) => {
      const map: AztecAsyncMap<string, unknown> = openMap(mapName);
      if (mapName.endsWith(name)) {
        const set = map.set.bind(map);
        map.set = (key, value) => (writesLeft-- === 0 ? Promise.reject(new Error('disk full')) : set(key, value));
      }
      return map;
    }) as typeof database.openMap);
    makeStore();
    jest.restoreAllMocks();
  };

  it('returns every kind of request as it was saved after opening it again', async () => {
    const payload = makeExecutionPayload(1000);
    const executable = makeRequest({ payload, txIndexInBlock: 3, messageIndexInTx: 2 });
    const others = [
      makeProofOnly(),
      { ...makeRequest(), payload: awaiting, anchorTimestamp: undefined },
      {
        ...makeRequest(),
        payload: { status: 'unavailable', reason: 'invalid', detail: 'payload_hash_mismatch' } as const,
      },
    ];
    const block = await addBlock(1, [executable, ...others]);
    await open();

    const inclusion = {
      blockNumber: 1,
      blockHash: (await block.hash()).toString(),
      blockTimestamp: 1001n,
      checkpointNumber: block.checkpointNumber,
      indexWithinCheckpoint: block.indexWithinCheckpoint,
      txIndexInBlock: 3,
      messageIndexInTx: 2,
    };
    const { id, core, messageHash, txHash } = executable;
    const request = await store.get(id);
    expect(request).toMatchObject({
      id,
      core,
      messageHash,
      txHash,
      inclusion,
      anchorTimestamp: 900n,
      attempted: false,
    });
    await expect(store.getExecutable(id)).resolves.toEqual({ request, payload });

    for (const other of others) {
      const request = await store.get(other.id);
      expect(request).toMatchObject({ core: other.core, payload: other.payload });
      expect(request!.anchorTimestamp).toEqual(other.anchorTimestamp);
      await expect(store.getExecutable(other.id)).resolves.toBeUndefined();
    }
    await expect(getProposedNumber()).resolves.toEqual(1);
  });

  it('saves the requests of a block together with its number, or nothing', async () => {
    await addBlock(1);
    const requests = times(3, () => makeRequest());
    failWrite('by_value', 2);
    const block = await makeBlock(2);
    await expect(store.addBlock(block, requests)).rejects.toThrow('disk full');
    expect(changes).toEqual([]);

    await open();
    await expect(getProposedNumber()).resolves.toEqual(1);
    await expect(getIds('all')).resolves.toEqual([]);
    await expect(store.getSize()).resolves.toMatchObject({ requests: 0, payloadBytes: 0 });

    await store.addBlock(block, requests);
    await expect(getProposedNumber()).resolves.toEqual(2);
    await expect(getIds('executable')).resolves.toHaveLength(3);
  });

  it('saves nothing of a block if it closes before the end', async () => {
    const [request, other] = [makeRequest(), makeRequest()];
    await addBlock(1, [request]);
    const block = await makeBlock(2);

    const [writing, closed] = [promiseWithResolvers<void>(), promiseWithResolvers<void>()];
    const hash = await block.hash();
    // The second time is for the tip, which is the last thing that is written.
    jest
      .spyOn(block, 'hash')
      .mockResolvedValueOnce(hash)
      .mockImplementation(async () => {
        writing.resolve();
        await closed.promise;
        return hash;
      });
    const adding = store.addBlock(block, [other]);
    const failure = expect(adding).rejects.toThrow();
    await writing.promise;
    const closing = database.close();
    closed.resolve();
    await Promise.all([closing, failure]);

    await open();
    await expect(getProposedNumber()).resolves.toEqual(1);
    await expect(getIds('all')).resolves.toEqual([request.id]);
  });

  it('changes nothing if it gets the same block again', async () => {
    const block = await makeBlock(1);
    const requests = [makeRequest(), makeProofOnly()];
    await store.addBlock(block, requests);
    const size = await store.getSize();
    expect(changes).toHaveLength(1);

    await store.addBlock(block, requests);
    expect(changes).toHaveLength(1);
    await expect(store.getSize()).resolves.toMatchObject({ requests: 2, payloadBytes: size.payloadBytes });
  });

  it('forgets what is in pruned blocks, except for requests with a payload', async () => {
    const [kept, executable, missing, proofOnly] = [makeRequest(), makeRequest(), makeRequest(), makeProofOnly()];
    await addBlock(1, [kept]);
    await addBlock(2, [executable, { ...missing, payload: awaiting }]);
    await addBlock(3, [proofOnly]);
    changes = [];
    await pruneTo(1);

    await expect(getIds('all')).resolves.toEqual([kept.id]);
    await expectPruned(executable.id);
    await expect(store.get(executable.id)).resolves.toMatchObject({ payload: { status: 'available' } });
    await expect(store.getExecutable(executable.id)).resolves.toBeUndefined();
    await expect(store.get(missing.id)).resolves.toBeUndefined();
    await expect(store.get(proofOnly.id)).resolves.toBeUndefined();
    await expect(getProposedNumber()).resolves.toEqual(1);
    expect(changes.flatMap(({ removed }) => removed)).toEqual([proofOnly.id, missing.id]);
    expect(changes.flatMap(({ updated }) => updated)).toEqual([executable.id]);
  });

  it('updates where a request is if another block includes its transaction', async () => {
    const payload = makeExecutionPayload();
    const request = makeRequest({ payload });
    await addBlock(1);
    await addBlock(2, [request]);
    await pruneTo(1);
    await addBlock(2);
    // The pool may no longer have the transaction.
    const block = await addBlock(3, [{ ...request, txIndexInBlock: 5, payload: awaiting, anchorTimestamp: undefined }]);

    await expect(store.getExecutable(request.id)).resolves.toMatchObject({
      payload,
      request: {
        anchorTimestamp: 900n,
        inclusion: { blockNumber: 3, blockHash: (await block.hash()).toString(), txIndexInBlock: 5 },
      },
    });
    await expect(getIds('awaiting-payload')).resolves.toEqual([]);
  });

  it('does not use the payload of another transaction with the same request', async () => {
    const request = makeRequest();
    await addBlock(1, [request]);
    await pruneTo(0);
    const other = { ...request, txHash: TxHash.random(), payload: awaiting, anchorTimestamp: undefined };
    await addBlock(1, [other]);

    await expect(store.getExecutable(request.id)).resolves.toBeUndefined();
    const updated = await store.get(request.id);
    expect(updated!.txHash).toEqual(other.txHash);
    expect(updated!.anchorTimestamp).toBeUndefined();
    await expect(store.getSize()).resolves.toMatchObject({ payloadBytes: 0 });

    const { payload } = request;
    await store.addPayload(request.id, { txHash: request.txHash, payload });
    await expect(getIds('executable')).resolves.toEqual([]);
    await store.addPayload(request.id, { txHash: other.txHash, payload, anchorTimestamp: 950n });
    await expect(getIds('executable')).resolves.toEqual([request.id]);
    await expect(store.get(request.id)).resolves.toMatchObject({ anchorTimestamp: 950n });
  });

  it('matches its tip if a prune is interrupted', async () => {
    const requests = times(3, () => makeRequest());
    for (const [i, request] of requests.entries()) {
      await addBlock(i + 1, [request]);
    }
    failWrite('l2_tips', 1);
    await expect(pruneTo(0)).rejects.toThrow('disk full');

    await open();
    await expect(getProposedNumber()).resolves.toEqual(2);
    await expect(getIds('all')).resolves.toEqual([requests[0].id, requests[1].id]);

    await pruneTo(0);
    await expect(getProposedNumber()).resolves.toEqual(0);
    await expect(getIds('all')).resolves.toEqual([]);
  });

  it('finds the whole reorg again if a prune is interrupted', async () => {
    const requests = times(5, () => makeRequest());
    for (const [i, request] of requests.entries()) {
      await addBlock(i + 1, [request]);
    }
    const checkpoint = { number: CheckpointNumber(4), hash: '0x04' };
    await store.setTip({ type: 'chain-checkpointed', block: await getBlockId(4), checkpoint });
    const oldHashes = await timesAsync(5, i => store.getL2BlockHash(i + 1));

    // The other fork has a checkpoint after the last block that both have.
    const newTip = { block: { number: BlockNumber(3), hash: BlockHash.random().toString() }, checkpoint };
    const event = { type: 'chain-pruned', block: await getBlockId(1), checkpointed: newTip, proven: genesis } as const;
    // The first step has to be saved, with all that it writes.
    failWrite('l2_tips', 2);
    await expect(store.prune(event)).rejects.toThrow('disk full');

    await open();
    const proposed = await getProposedNumber();
    expect(proposed).toBeGreaterThan(1);
    const hashes = await timesAsync(proposed, i => store.getL2BlockHash(i + 1));
    expect(hashes).toEqual(oldHashes.slice(0, proposed));

    await store.prune(event);
    await expect(getIds('all')).resolves.toEqual([requests[0].id]);
    await expect(store.getL2Tips()).resolves.toMatchObject({ proposed: { number: 1 }, checkpointed: newTip });
  });

  it('takes the payload of a transaction that arrives after its block', async () => {
    const payload = makeExecutionPayload();
    const request = makeRequest({ payload });
    await addBlock(1, [{ ...request, payload: awaiting, anchorTimestamp: undefined }]);
    await expect(getIds('awaiting-payload')).resolves.toEqual([request.id]);

    await store.addPayload(request.id, request);
    await open();
    await expect(store.getExecutable(request.id)).resolves.toMatchObject({
      payload,
      request: { anchorTimestamp: 900n },
    });
    await expect(getIds('awaiting-payload')).resolves.toEqual([]);
  });

  it('ignores a payload that arrives after a prune', async () => {
    const request = makeRequest();
    await addBlock(1, [{ ...request, payload: awaiting }]);
    await pruneTo(0);
    await store.addPayload(request.id, request);
    await expect(store.get(request.id)).resolves.toBeUndefined();
    await expect(store.getSize()).resolves.toMatchObject({ requests: 0, payloadBytes: 0 });
  });

  it('gives up on payloads that did not arrive before their block is final', async () => {
    const [first, second] = times(2, () => ({ ...makeRequest(), payload: awaiting }));
    await addBlock(1, [first]);
    await addBlock(2, [second]);
    await finalize(1, 1001n);

    await expect(store.get(first.id)).resolves.toMatchObject({
      payload: { status: 'unavailable', reason: 'not-seen' },
    });
    await expect(getIds('awaiting-payload')).resolves.toEqual([second.id]);
    await expect(getIds('all')).resolves.toEqual([first.id, second.id]);
    await expect(store.getL2Tips()).resolves.toMatchObject({ finalized: { block: { number: 1 } } });
  });

  it('keeps payloads until their deadline, and what settlement needs for longer', async () => {
    const request = makeRequest({ terms: { deadline: 2000n, latencyTip: 1n, latencyDeadline: 3000n } });
    await addBlock(1, [request]);
    await addBlock(2);

    await finalize(1, 2000n);
    await expect(getIds('executable')).resolves.toEqual([request.id]);

    await finalize(2, 2001n);
    await expect(store.get(request.id)).resolves.toMatchObject({
      payload: { status: 'unavailable', reason: 'closed' },
      expired: false,
    });
    await expect(store.getSize()).resolves.toMatchObject({ requests: 1, payloadBytes: 0 });

    await finalize(2, 3001n);
    await expect(store.get(request.id)).resolves.toMatchObject({ core: request.core, expired: true });
  });

  it('continues if it is interrupted while it applies deadlines', async () => {
    const requests = times(250, () => makeRequest({ terms: { deadline: 2000n } }));
    await addBlock(1, requests);
    failWrite('requests', 220);
    await expect(finalize(1, 2001n)).rejects.toThrow('disk full');

    await open();
    await expect(store.getL2Tips()).resolves.toMatchObject({ finalized: { block: { number: 0 } } });
    await finalize(1, 2001n);
    await expect(getIds('executable')).resolves.toEqual([]);
    await expect(store.getSize()).resolves.toMatchObject({ requests: 250, payloadBytes: 0 });
  });

  it('does not take the payload of a request whose deadline passed before its block', async () => {
    await addBlock(1);
    await finalize(1, 2001n);
    const request = makeRequest({ terms: { deadline: 2000n } });
    await addBlock(2, [request]);
    await expect(store.get(request.id)).resolves.toMatchObject({
      payload: { status: 'unavailable', reason: 'closed' },
      expired: true,
    });
  });

  it('does not open a request again if another transaction includes it', async () => {
    const request = makeRequest();
    await addBlock(1, [request]);
    await store.retain(request.id);
    await store.closeExecution([request.id]);
    await pruneTo(0);
    await addBlock(1, [{ ...request, txHash: TxHash.random() }]);
    await expect(store.get(request.id)).resolves.toMatchObject({
      payload: { status: 'unavailable', reason: 'closed' },
      inclusion: { blockNumber: 1 },
    });
  });

  it('applies the deadlines of more requests than it changes at a time', async () => {
    const requests = times(450, i => makeRequest({ terms: { deadline: BigInt(2000 + i) } }));
    await addBlock(1, requests);
    await finalize(1, 2440n);
    await expect(getIds('executable')).resolves.toHaveLength(10);
    await expect(getIds('all')).resolves.toHaveLength(450);
  });

  it('keeps a retained request until it is forgotten', async () => {
    const request = makeRequest();
    await addBlock(1, [request]);
    await expect(store.retain(request.id)).resolves.toMatchObject({
      payload: { status: 'available' },
      attempted: true,
    });
    await store.closeExecution([request.id]);
    await pruneTo(0);
    await open();

    await expect(store.get(request.id)).resolves.toMatchObject({
      core: request.core,
      payload: { status: 'unavailable', reason: 'closed' },
      attempted: true,
    });
    await expectPruned(request.id);
    await addBlock(1, [request]);
    await expect(store.get(request.id)).resolves.toMatchObject({ inclusion: { blockNumber: 1 }, attempted: true });

    await store.forget([request.id]);
    await expect(store.get(request.id)).resolves.toBeUndefined();
    await expect(store.getSize()).resolves.toMatchObject({ requests: 0, payloadBytes: 0 });
  });

  describe('with a request whose transaction is in the mempool', () => {
    const toPending = ({ id, core, messageHash, txHash, payload, anchorTimestamp }: CapturedRequest) => {
      if (anchorTimestamp === undefined) {
        throw new Error('The block that the transaction was built on is not known');
      }
      return { id, core, messageHash, txHash, payload, anchorTimestamp };
    };

    it('keeps it until a block has it, also after a restart', async () => {
      const payload = makeExecutionPayload();
      const request = { ...makeRequest({ payload }), anchorTimestamp: 900n };
      await addBlock(1);
      const retained = await store.retainPending(toPending(request));
      expect(retained).toMatchObject({ id: request.id, attempted: true, payload: { status: 'available' } });
      await expectPruned(request.id);
      await expect(store.getExecutable(request.id)).resolves.toBeUndefined();

      await open();
      await expectPruned(request.id);
      // The pool may no longer have the transaction when the block arrives.
      await addBlock(2, [{ ...request, payload: awaiting }]);
      await expect(store.getExecutable(request.id)).resolves.toMatchObject({
        payload,
        request: { attempted: true, inclusion: { blockNumber: 2 } },
      });
    });

    it('does not touch one that a block has', async () => {
      const request = { ...makeRequest(), anchorTimestamp: 900n };
      await addBlock(1, [request]);
      const before = await store.get(request.id);
      await expect(store.retainPending(toPending(request))).resolves.toEqual(before);
      await expect(store.get(request.id)).resolves.toEqual(before);
    });
  });

  it('does not retain a request that it does not have', async () => {
    const request = makeRequest();
    await expect(store.retain(request.id)).resolves.toBeUndefined();
    await store.release(request.id);
    await store.forget([request.id]);
    await store.closeExecution([request.id]);
    await expect(store.getSize()).resolves.toMatchObject({ requests: 0 });
  });

  it('treats a released request as any other', async () => {
    const request = makeRequest();
    await addBlock(1, [request]);
    await store.retain(request.id);
    await store.closeExecution([request.id]);
    await pruneTo(0);
    await store.release(request.id);
    await expect(store.get(request.id)).resolves.toBeUndefined();
  });

  describe('with latency tips that the operator can win', () => {
    const prover = EthAddress.random();
    const limits = { maxRequests: 1, maxPayloadBytes: 1_000_000 };
    const proofOf = (from: number, to = from) => ({
      prover,
      fromCheckpoint: CheckpointNumber(from),
      toCheckpoint: CheckpointNumber(to),
    });

    const getTipProver = async ({ id }: { id: Fr }) => (await store.get(id))!.tipProver;

    /** Fills a store with room for one request with others that lock more in tips, and past their deadlines. */
    const commitToProof = async (...args: Parameters<RelayRequestStore['commitToProof']>) => {
      await store.commitToProof(...args);
      await store.markTips();
    };

    const pushOut = async () => {
      makeStore({ limits });
      await store.load();
      await finalize(0, 6000n);
      const number = (await getProposedNumber()) + 1;
      await addBlock(number, [makeProofOnly({ latencyTip: 1000n, latencyDeadline: 9000n })]);
    };

    it('keeps those of the checkpoints of a committed proof that have room, also after a restart', async () => {
      const requests = [9n, 5n, 1n, 9n].map(latencyTip => makeProofOnly({ latencyTip }));
      for (const [i, request] of requests.entries()) {
        await addBlock(i + 1, [request, makeRequest({ terms: { latencyTip: 0n } })]);
      }
      await commitToProof(proofOf(2, 3));
      await pushOut();
      await expect(getIds('all')).resolves.toEqual([requests[1].id]);
      await expect(store.get(requests[1].id)).resolves.toMatchObject({ tipProver: prover, attempted: false });
      const incomplete = (await store.getIncompleteBlocks()).map(({ blockNumber }) => blockNumber);
      expect(incomplete).toEqual(expect.arrayContaining([3]));
      expect(store.isFull).toBe(true);
    });

    it('keeps those of blocks that arrive after the proof, also if a reorg replaces them', async () => {
      const [lost, moved] = [makeProofOnly(), makeProofOnly()];
      await commitToProof(proofOf(1, 2));
      makeStore();
      await store.load();
      await addBlock(1, [lost, moved]);
      await expect(store.get(moved.id)).resolves.toMatchObject({ tipProver: prover });
      await pruneTo(0);
      await expect(store.get(lost.id)).resolves.toBeUndefined();
      await addBlock(1);
      await addBlock(2, [{ ...moved, txHash: TxHash.random() }]);
      await pushOut();
      await expect(getIds('all')).resolves.toEqual([moved.id]);
    });

    it('does not keep one that a reorg moves out of the proof', async () => {
      const request = makeProofOnly();
      await addBlock(1, [request]);
      await commitToProof(proofOf(1));
      await pruneTo(0);
      await addBlock(1);
      await addBlock(2, [request]);
      await expect(getTipProver(request)).resolves.toBeUndefined();
    });

    it('keeps the tip after its execution is over, and an execution after the tip is lost', async () => {
      const [both, other] = times(2, () => makeRequest({ terms: { latencyTip: 5n, latencyDeadline: 5000n } }));
      await addBlock(1, [both, other]);
      await commitToProof(proofOf(1));
      await Promise.all([both, other].map(({ id }) => store.retain(id)));
      await store.closeExecution([both.id]);
      await store.release(both.id);
      await store.setTipProver([other.id], undefined);
      await pushOut();
      await expect(store.get(both.id)).resolves.toMatchObject({ tipProver: prover, attempted: false });
      await expect(store.get(other.id)).resolves.toMatchObject({ attempted: true });
    });

    it('drops the payload of a request that it only keeps for its tip', async () => {
      const request = makeRequest({ terms: { latencyTip: 5n, latencyDeadline: 5000n } });
      await addBlock(1, [request]);
      await commitToProof(proofOf(1));
      makeStore({ limits: { maxRequests: 1, maxPayloadBytes: 1 } });
      await addBlock(2);
      await expect(store.get(request.id)).resolves.toMatchObject({ payload: { reason: 'dropped' }, tipProver: prover });
      await expect(store.getSize()).resolves.toMatchObject({ requests: 1, payloadBytes: 0 });
    });

    it('can execute a request that it already keeps for its tip, and no others, while it is full', async () => {
      const [won, other] = [makeRequest({ terms: { latencyTip: 5n, latencyDeadline: 5000n } }), makeRequest()];
      await addBlock(1, [won, other]);
      await commitToProof(proofOf(1));
      const requests = await Promise.all([other, won].map(async ({ id }) => (await store.get(id))!));
      makeStore({ limits });
      await store.load();
      expect(store.isFull).toBe(true);
      for (const [i, hasRoom] of [false, true].entries()) {
        const { id } = requests[i];
        expect(store.hasRoomToExecute(requests[i])).toBe(hasRoom);
        expect((await store.retain(id, { needsRoom: true }))?.attempted ?? false).toBe(hasRoom);
      }
    });

    it('saves a proof without a change to any request, so that it takes the same with a full store', async () => {
      const request = makeProofOnly();
      await addBlock(1, [request]);
      failWrite('_requests');
      await expect(store.commitToProof(proofOf(1))).resolves.toBeUndefined();
      makeStore();
      await store.load();
      await expect(getTipProver(request)).resolves.toEqual(prover);
    });

    it('only accepts a discretionary proof with room for its tips, and any that it has already', async () => {
      const requests = times(2, () => makeProofOnly());
      await addBlock(1, [requests[0]]);
      await addBlock(2, [requests[1]]);
      makeStore({ limits });
      await commitToProof(proofOf(1), { needsRoom: true });
      await expect(commitToProof(proofOf(2), { needsRoom: true })).rejects.toThrow('full');
      await expect(commitToProof(proofOf(1), { needsRoom: true })).resolves.toBeUndefined();
      await store.forget([requests[0].id]);
      await expect(commitToProof(proofOf(2), { needsRoom: true })).resolves.toBeUndefined();
    });

    it('forgets a proof whose last checkpoint never landed once another one with its number is final', async () => {
      await addBlock(1);
      await commitToProof(proofOf(1, 2));
      await addBlock(2);
      await finalize(1, 6000n, 1);
      await expect(store.getCommittedProofs()).resolves.toEqual([proofOf(1, 2)]);
      await finalize(2, 7000n, 2);
      await expect(store.getCommittedProofs()).resolves.toEqual([]);
      makeStore();
      await store.load();
      await expect(store.getCommittedProofs()).resolves.toEqual([]);
    });

    it('forgets a proof whose epoch was pruned once the checkpoints that replace it are final', async () => {
      await addBlock(1);
      await commitToProof(proofOf(1, 2));
      await pruneTo(0);
      await finalize(0, 6000n);
      await expect(store.getCommittedProofs()).resolves.toEqual([proofOf(1, 2)]);
      await addBlock(1);
      await addBlock(2);
      await finalize(2, 7000n, 2);
      await expect(store.getCommittedProofs()).resolves.toEqual([]);
    });

    it('says so if it cannot save a proof', async () => {
      failWrite('_committed_proofs');
      await expect(store.commitToProof(proofOf(1))).rejects.toThrow('disk full');
      await expect(store.getCommittedProofs()).resolves.toEqual([]);
    });

    it('keeps the tips of a proof after a failure, also if a restart interrupts that', async () => {
      const [first, second] = [makeProofOnly(), makeProofOnly()];
      await addBlock(1, [first]);
      failWrite('_requests');
      await store.commitToProof(proofOf(1));
      await expect(store.markTips()).rejects.toThrow('disk full');
      await expect(getTipProver(first)).resolves.toBeUndefined();
      await store.markTips();
      await expect(getTipProver(first)).resolves.toEqual(prover);

      await addBlock(2, [second]);
      await store.commitToProof(proofOf(2));
      makeStore();
      await store.load();
      await expect(getTipProver(second)).resolves.toEqual(prover);
    });

    it('finds again a tip that it drops right after its prover commits to a proof', async () => {
      await store.addProver(prover);
      await addBlock(1, [makeProofOnly({ latencyTip: 1n })]);
      await store.commitToProof(proofOf(1));
      makeStore({ limits });
      await addBlock(2, [makeProofOnly({ latencyTip: 1000n, latencyDeadline: 9000n })]);
      await expect(store.getIncompleteBlocks()).resolves.toMatchObject([{ blockNumber: 1, committedProver: prover }]);
    });

    it('remembers the blocks of the tips that it drops, until someone says who won them', async () => {
      await store.addProver(prover);
      const [won, others] = [makeProofOnly(), makeProofOnly()];
      const block = await addBlock(1, [won]);
      await addBlock(2, [others, makeRequest()]);
      await pushOut();
      const incomplete = [1, 2].map(number => ({
        blockNumber: BlockNumber(number),
        checkpoint: CheckpointNumber(number),
      }));
      makeStore({ limits });
      await expect(store.getIncompleteBlocks()).resolves.toEqual(incomplete);

      failWrite('_requests');
      await expect(store.completeBlock(block, [won], prover)).rejects.toThrow('disk full');
      await expect(store.getIncompleteBlocks()).resolves.toEqual(incomplete);

      makeStore({ limits });
      await store.completeBlock(block, [won], prover);
      await store.dismissBlock(incomplete[1]);
      // The last block has the one that it drops to make room.
      await expect(store.getIncompleteBlocks()).resolves.toMatchObject([{ blockNumber: 3 }]);
      await expect(store.get(won.id)).resolves.toMatchObject({
        core: won.core,
        inclusion: { blockNumber: 1, blockHash: (await block.hash()).toString() },
        tipProver: prover,
        payload: { status: 'none' },
      });
    });

    describe('with more of them than their share', () => {
      const share = { maxRequests: 8, maxPayloadBytes: 1_000_000 };
      const getIncomplete = async () => (await store.getIncompleteBlocks()).map(({ blockNumber }) => blockNumber);
      const getTips = async () => (await store.getSize()).tipRequests;

      /** Adds two blocks with more tips than there is room for in each of them. */
      const addTwoBlocks = async () => {
        await commitToProof(proofOf(1, 2));
        const [tips, others] = times(2, () => times(6, () => makeProofOnly({ latencyTip: 1n })));
        const block = await addBlock(1, tips);
        await addBlock(2, others);
        await store.forget(await getIds('all'));
        await expect(getIncomplete()).resolves.toEqual([1, 2]);
        return { block, tips };
      };

      beforeEach(() => makeStore({ limits: share }));

      it('has room for executions and for other proofs, whatever the number of tips', async () => {
        for (let i = 1; i <= 4; i++) {
          await addBlock(i, [...times(6, () => makeProofOnly({ latencyTip: 1n }))]);
          await commitToProof(proofOf(i));
        }
        const execution = makeRequest();
        await addBlock(5, [execution]);
        expect(store.isFull).toBe(false);
        await expect(commitToProof(proofOf(5), { needsRoom: true })).resolves.toBeUndefined();
        await expect(store.retain(execution.id, { needsRoom: true })).resolves.toMatchObject({ attempted: true });
      });

      it('keeps the highest ones, also if they arrive later', async () => {
        const [low, high] = [2n, 5n].map(latencyTip => times(3, () => makeProofOnly({ latencyTip })));
        await commitToProof(proofOf(1, 2));
        await addBlock(1, low);
        await expect(getIncomplete()).resolves.toEqual([]);
        await addBlock(2, high);
        const kept = await Promise.all(high.map(({ id }) => store.get(id)));
        expect(kept.map(request => request?.tipProver)).toEqual(high.map(() => prover));
        await expect(getTips()).resolves.toEqual(4);
        await expect(getIncomplete()).resolves.toEqual([1]);
      });

      it('remembers a block once, whatever the number of tips in it', async () => {
        await commitToProof(proofOf(1, 3));
        for (let i = 1; i <= 3; i++) {
          await addBlock(i, [...times(40, () => makeProofOnly({ latencyTip: 1n }))]);
        }
        await expect(getIncomplete()).resolves.toEqual([1, 2, 3]);
        await expect(store.getSize()).resolves.toMatchObject({ requests: 4, tipRequests: 4 });
      });

      it('does not drop an execution for its tip, whether or not it was attempted', async () => {
        const mixed = () => makeRequest({ terms: { latencyTip: 1n, latencyDeadline: 5000n } });
        const [attempted, available] = [mixed(), mixed()];
        await addBlock(1, [attempted, available]);
        await store.retain(attempted.id);
        await commitToProof(proofOf(1, 2));
        await addBlock(
          2,
          times(4, () => makeProofOnly({ latencyTip: 5n })),
        );
        await expect(store.get(attempted.id)).resolves.toMatchObject({ attempted: true, tipProver: prover });
        await expect(store.getExecutable(available.id)).resolves.toBeDefined();
        await expect(getTipProver(available)).resolves.toBeUndefined();
        await expect(getIncomplete()).resolves.toEqual([1]);
        // Nothing marks it again.
        makeStore({ limits: share });
        await store.load();
        await expect(getTipProver(available)).resolves.toBeUndefined();
      });

      it('finds the tips of a block again in parts, each of them once, also after a restart', async () => {
        const tips = times(10, () => makeProofOnly({ latencyTip: 1n }));
        await commitToProof(proofOf(1));
        const block = await addBlock(1, tips);
        await store.forget(tips.map(({ id }) => id));
        const found: Fr[] = [];
        for (const size of [4, 4, 2]) {
          const ids = await store.completeBlock(block, tips, prover);
          expect(ids).toHaveLength(size);
          expect(store.hasRoomForTips).toBe(size < 4);
          found.push(...ids);
          await expect(store.countDeferredBlocks()).resolves.toEqual({ available: size < 4 ? 0 : 1, missing: 0 });
          makeStore({ limits: share });
          await store.load();
          await store.forget(ids);
        }
        expect(new Set(found.map(String))).toEqual(new Set(tips.map(({ id }) => id.toString())));
      });

      it('goes back in a deferred block for a tip that a higher one displaces', async () => {
        const tips = times(6, () => makeProofOnly({ latencyTip: 1n }));
        await commitToProof(proofOf(1));
        const block = await addBlock(1, tips);
        await store.forget(tips.map(({ id }) => id));
        const saved = await store.completeBlock(block, tips, prover);
        await commitToProof(proofOf(2));
        await addBlock(
          2,
          times(4, () => makeProofOnly({ latencyTip: 9n })),
        );
        await store.forget(await getIds('all'));
        await expect(store.completeBlock(block, tips, prover)).resolves.toEqual(saved);
      });

      it('takes the highest tips of a block first, also instead of lower ones that it has', async () => {
        const low = times(6, () => makeProofOnly({ latencyTip: 5n }));
        const mixed = [1n, 9n, 5n, 7n, 1n].map(latencyTip => makeProofOnly({ latencyTip }));
        await commitToProof(proofOf(1, 2));
        const block = await addBlock(1, mixed);
        await store.forget(mixed.map(({ id }) => id));
        await addBlock(2, low);
        await expect(store.completeBlock(block, mixed, prover)).resolves.toEqual([mixed[1].id, mixed[3].id]);
        await expect(getTips()).resolves.toEqual(4);
        await expect(getIncomplete()).resolves.toEqual([2]);
        await expect(store.countDeferredBlocks()).resolves.toEqual({ available: 1, missing: 0 });
      });

      it('forgets a deferred block that a reorg removes', async () => {
        const { block, tips } = await addTwoBlocks();
        await store.completeBlock(block, tips, prover);
        await store.setMissingBlock({ blockNumber: BlockNumber(2), checkpoint: CheckpointNumber(2) }, prover);
        await expect(store.countDeferredBlocks()).resolves.toEqual({ available: 1, missing: 1 });
        await pruneTo(0);
        await expect(store.countDeferredBlocks()).resolves.toEqual({ available: 0, missing: 0 });
      });

      it('does not bring back a block that a reorg removed while the node was asked for it', async () => {
        const { block, tips } = await addTwoBlocks();
        await pruneTo(0);
        await expect(store.completeBlock(block, tips, prover)).resolves.toEqual([]);
        await store.setMissingBlock({ blockNumber: BlockNumber(2), checkpoint: CheckpointNumber(2) }, prover);
        await expect(store.countDeferredBlocks()).resolves.toEqual({ available: 0, missing: 0 });
        await expect(store.getSize()).resolves.toMatchObject({ requests: 0 });
      });

      it('does not say that a block is missing after a reorg puts another one in its place', async () => {
        await addTwoBlocks();
        await store.setMissingBlock({ blockNumber: BlockNumber(2), checkpoint: CheckpointNumber(1) }, prover);
        await expect(getIncomplete()).resolves.toEqual([1, 2]);
        await expect(store.countDeferredBlocks()).resolves.toEqual({ available: 0, missing: 0 });
      });

      it('does not take the tips of another block with the same number', async () => {
        const { tips } = await addTwoBlocks();
        await expect(store.completeBlock(await makeBlock(1), tips, prover)).rejects.toThrow('reorg');
        await expect(getIncomplete()).resolves.toEqual([1, 2]);
      });

      it('forgets each block with its requests, also if it fails in the middle of a reorg', async () => {
        await commitToProof(proofOf(1, 3));
        for (let i = 1; i <= 3; i++) {
          await addBlock(i, [makeRequest(), ...times(6, () => makeProofOnly({ latencyTip: 1n }))]);
        }
        await expect(getIncomplete()).resolves.toEqual([1, 2, 3]);
        failWrite('_requests', 1);
        await expect(pruneTo(0)).rejects.toThrow('disk full');
        await expect(getProposedNumber()).resolves.toEqual(2);
        await expect(getIncomplete()).resolves.toEqual([1, 2]);
      });

      it('is never full only with tips, not even while it finds out who won many', async () => {
        const tips = times(8, () => makeProofOnly({ latencyTip: 1n }));
        await store.addProver(prover);
        await addBlock(1, tips);
        const wasFull: boolean[] = [];
        makeStore({ limits: share, onChange: () => wasFull.push(store.isFull) });
        await store.setTipProver(
          tips.map(({ id }) => id),
          prover,
        );
        expect(wasFull).not.toContain(true);
        await expect(getTips()).resolves.toEqual(4);
      });

      it('reports a tip that has no room when its block arrives', async () => {
        await commitToProof(proofOf(1, 2));
        await addBlock(
          1,
          times(4, () => makeProofOnly({ latencyTip: 5n })),
        );
        const low = makeProofOnly({ latencyTip: 1n });
        changes = [];
        await addBlock(2, [low]);
        expect(changes).toEqual([{ updated: [], removed: [low.id] }]);
      });

      it('forgets the blocks that a reorg removes, and protects the tips again where they come back', async () => {
        const tips = times(6, () => makeProofOnly({ latencyTip: 1n }));
        await commitToProof(proofOf(1, 2));
        await addBlock(1, tips);
        await expect(getIncomplete()).resolves.toEqual([1]);
        await pruneTo(0);
        await expect(getIncomplete()).resolves.toEqual([]);
        await expect(getTips()).resolves.toEqual(0);
        await addBlock(1);
        await addBlock(2, tips);
        await expect(getTips()).resolves.toEqual(4);
        await expect(getIncomplete()).resolves.toEqual([2]);
      });
    });

    it('does not look for the tips of pruned blocks', async () => {
      await store.addProver(prover);
      await addBlock(1, [makeProofOnly({ latencyTip: 1n })]);
      await addBlock(2, [makeProofOnly({ latencyTip: 2n })]);
      makeStore({ limits: { maxRequests: 0, maxPayloadBytes: 0 } });
      await addBlock(3);
      await pruneTo(1);
      await expect(store.getIncompleteBlocks()).resolves.toMatchObject([{ blockNumber: 1 }]);
    });
  });

  describe('attempts to look up arguments', () => {
    it('counts them up to a limit, also after a restart', async () => {
      const request = makeRequest();
      await addBlock(1, [request]);
      expect(await store.recordLookupAttempt(request.id, 2)).toBe(1);
      await open();
      expect(await store.recordLookupAttempt(request.id, 2)).toBe(2);
      expect(await store.recordLookupAttempt(request.id, 2)).toBeUndefined();
      expect(await store.recordLookupAttempt(request.id, 3)).toBe(3);
    });

    it('does not give more than the limit to calls at the same time', async () => {
      const request = makeRequest();
      await addBlock(1, [request]);
      const attempts = await Promise.all(times(5, () => store.recordLookupAttempt(request.id, 2)));
      expect(compactArray(attempts).sort()).toEqual([1, 2]);
    });

    it('goes on with the count after a reorg, also if another transaction includes the request', async () => {
      const request = makeRequest();
      await addBlock(1);
      await addBlock(2, [request]);
      await store.recordLookupAttempt(request.id, 8);
      await pruneTo(1);
      expect(await store.recordLookupAttempt(request.id, 8)).toBe(2);
      await addBlock(2, [{ ...request, txHash: TxHash.random() }]);
      expect(await store.recordLookupAttempt(request.id, 8)).toBe(3);
    });

    it('forgets the count with the request', async () => {
      const request = makeRequest();
      await addBlock(1, [request]);
      await store.recordLookupAttempt(request.id, 8);
      await store.forget([request.id]);
      expect(await store.recordLookupAttempt(request.id, 8)).toBeUndefined();
      await addBlock(2, [request]);
      expect(await store.recordLookupAttempt(request.id, 8)).toBe(1);
    });
  });

  describe('when it is full', () => {
    it('drops the payloads that pay less for their size, and keeps the requests', async () => {
      const small = makeRequest({ payload: makeExecutionPayload(100), terms: { relayTip: 100n } });
      const large = makeRequest({ payload: makeExecutionPayload(10_000), terms: { relayTip: 1000n } });
      const retained = makeRequest({ payload: makeExecutionPayload(10_000), terms: { relayTip: 0n } });
      const best = makeRequest({ payload: makeExecutionPayload(10_000), terms: { relayTip: 100_000n } });
      const sizes = [small, retained, best].map(({ payload }) => 'fields' in payload && payload.fields.length * 32);
      const maxPayloadBytes = sum(sizes.map(Number));
      makeStore({ limits: { maxRequests: 10, maxPayloadBytes } });

      await addBlock(1, [retained]);
      await store.retain(retained.id);
      await addBlock(2, [small, large]);
      await expect(getIds('executable')).resolves.toHaveLength(3);
      await addBlock(3, [best]);

      await expect(store.get(large.id)).resolves.toMatchObject({
        core: large.core,
        payload: { status: 'unavailable', reason: 'dropped' },
      });
      await expect(getIds('executable')).resolves.toEqual([retained.id, small.id, best.id]);
      await expect(store.getSize()).resolves.toMatchObject({ requests: 4, payloadBytes: maxPayloadBytes });
    });

    it('drops the requests past their deadlines, and then the ones that pay less', async () => {
      makeStore({ limits: { maxRequests: 3, maxPayloadBytes: 1_000_000 } });
      const expired = makeRequest({ terms: { relayTip: 1000n, deadline: 1500n } });
      const [retained, low, mid, high] = [0n, 1n, 2n, 3n].map(relayTip => makeRequest({ terms: { relayTip } }));
      await addBlock(1, [expired, retained, low]);
      await store.retain(retained.id);
      await finalize(1, 1501n);

      changes = [];
      await addBlock(2, [mid]);
      expect(changes).toEqual([{ updated: [mid.id], removed: [expired.id] }]);
      await addBlock(3, [high]);
      await expect(getIds('all')).resolves.toEqual([retained.id, mid.id, high.id]);

      changes = [];
      const last = makeRequest({ terms: { relayTip: 0n } });
      await addBlock(4, [last]);
      await expect(store.get(last.id)).resolves.toBeUndefined();
      await expect(getProposedNumber()).resolves.toEqual(4);
      expect(changes).toEqual([]);
    });

    it('does not drop a payload to make room for a request that it does not keep', async () => {
      const large = makeRequest({ payload: makeExecutionPayload(10_000), terms: { relayTip: 1000n } });
      const { size } = (await addBlock(1, [large]), (await store.get(large.id))!.payload as { size: number });
      makeStore({ limits: { maxRequests: 2, maxPayloadBytes: size } });
      await addBlock(2, [makeProofOnly({ latencyTip: 1000n })]);

      const small = makeRequest({ terms: { relayTip: 500n } });
      await addBlock(3, [small]);
      await expect(store.get(small.id)).resolves.toBeUndefined();
      await expect(getIds('executable')).resolves.toEqual([large.id]);
    });

    it('drops first the requests that it cannot earn from', async () => {
      const limits = { maxRequests: 3, maxPayloadBytes: 1_000_000 };
      makeStore({ limits });
      const invalid: CapturedRequest = {
        ...makeRequest({ terms: { relayTip: 1000n } }),
        payload: { status: 'unavailable', reason: 'invalid' },
      };
      const pruned = makeRequest({ terms: { relayTip: 1000n } });
      const [first, second, third] = times(3, () => makeRequest({ terms: { relayTip: 10n } }));
      await addBlock(1, [invalid, first]);
      await addBlock(2, [pruned]);
      await pruneTo(1);

      await addBlock(2, [second]);
      await expect(store.get(pruned.id)).resolves.toBeUndefined();
      await addBlock(3, [third]);
      await expect(getIds('all')).resolves.toEqual([first.id, second.id, third.id]);
    });

    it('never drops retained requests, even if there are too many', async () => {
      const requests = times(4, () => makeRequest());
      await addBlock(1, requests);
      for (const { id } of requests) {
        await store.retain(id);
      }
      makeStore({ limits: { maxRequests: 2, maxPayloadBytes: 0 } });
      const other = makeRequest();
      await addBlock(2, [other]);
      await expect(getIds('executable')).resolves.toHaveLength(4);
      await expect(store.get(other.id)).resolves.toBeUndefined();

      for (const { id } of requests) {
        await store.release(id);
      }
      await expect(store.getSize()).resolves.toMatchObject({ requests: 2, payloadBytes: 0 });
    });

    it.each([
      ['requests', { maxRequests: 2, maxPayloadBytes: 1_000_000 }],
      ['payloads', { maxRequests: 100, maxPayloadBytes: 1 }],
    ])('does not keep more %s to execute them once the ones to settle fill it', async (kind, limits) => {
      const requests = times(4, () => makeRequest());
      await addBlock(1, requests);
      const [first, second, third, won] = requests.map(({ id }) => id);
      makeStore({ limits });
      await expect(store.retain(first, { needsRoom: true })).resolves.toMatchObject({ attempted: true });
      if (kind === 'requests') {
        expect(store.isFull).toBe(false);
        await store.retain(second, { needsRoom: true });
      }
      expect(store.isFull).toBe(true);
      await expect(store.retain(third, { needsRoom: true })).resolves.toBeUndefined();
      const { txIndexInBlock: _, messageIndexInTx: __, ...pending } = makeRequest();
      await expect(store.retainPending(pending)).resolves.toBeUndefined();
      await expect(store.get(pending.id)).resolves.toBeUndefined();

      // What it has already and what it earned otherwise are not new executions.
      await expect(store.retain(first, { needsRoom: true })).resolves.toMatchObject({ attempted: true });
      await expect(store.retain(won)).resolves.toMatchObject({ attempted: true });

      makeStore({ limits });
      await store.load();
      expect(store.isFull).toBe(true);
      await store.forget([first, second, won]);
      expect(store.isFull).toBe(false);
      await expect(store.retain(third, { needsRoom: true })).resolves.toMatchObject({ attempted: true });
    });

    it('keeps working when more arrives than fits in its database', async () => {
      const dataStoreMapSizeKb = 32 * 1024;
      await open(dataStoreMapSizeKb);
      makeStore({ limits: getRelayRequestLimits({ dataStoreMapSizeKb }) });
      const [blockCount, largePerBlock] = [60, 10];
      const payload = makeExecutionPayload(60_000);
      const arrivingBytes = blockCount * largePerBlock * payload.fixedArgs.length;
      expect(arrivingBytes).toBeGreaterThan(dataStoreMapSizeKb * 1024);

      for (let number = 1; number <= blockCount; number++) {
        const terms = { relayTip: BigInt(number) };
        const large = times(largePerBlock, () => makeRequest({ payload, terms }));
        const small = times(40, () => makeRequest({ terms }));
        await addBlock(number, [...large, ...small]);
      }
      await expect(getProposedNumber()).resolves.toEqual(blockCount);
      // The last ones pay the most.
      await expect(getIds('executable', { from: BlockNumber(blockCount) })).resolves.toHaveLength(50);
    });
  });

  it('returns the same from all its queries after any changes', async () => {
    const limits = { maxRequests: 30, maxPayloadBytes: 20_000 };
    makeStore({ limits });
    const known: CapturedRequest[] = [];
    // A fixed sequence, so that a failure can be repeated.
    let state = 7;
    const next = (limit: number) => (state = (state * 48_271) % 2_147_483_647) % limit;
    let finalized = 0;

    for (let step = 0; step < 300; step++) {
      const tip = await getProposedNumber();
      const some = known.length > 0 ? known[next(known.length)] : undefined;
      const action = next(10);
      if (action < 5 || !some) {
        const requests = times(next(5), () =>
          makeRequest({
            payload: makeExecutionPayload(next(2000)),
            terms: {
              relayTip: BigInt(next(100)),
              deadline: BigInt(1000 + tip + next(30)),
              latencyTip: BigInt(next(2)),
            },
          }),
        ).map(request => (next(3) === 0 ? { ...request, payload: awaiting } : request));
        known.push(...requests);
        const isIncludedAgain = some && !(await store.get(some.id))?.inclusion;
        const again = isIncludedAgain ? [next(2) ? some : { ...some, txHash: TxHash.random() }] : [];
        await addBlock(tip + 1, [...requests, ...again]);
      } else if (action === 5) {
        await pruneTo(finalized + next(tip - finalized + 1));
      } else if (action === 6) {
        finalized += next(Math.min(tip - finalized, 5) + 1);
        await finalize(finalized, BigInt(1000 + finalized));
      } else if (action === 7) {
        await store.addPayload(some.id, { ...some, payload: makeRequest().payload });
        const from = Number(tip) + next(3);
        const prover = EthAddress.fromNumber(1 + next(2));
        await store.commitToProof({
          prover,
          fromCheckpoint: CheckpointNumber(from),
          toCheckpoint: CheckpointNumber(from + next(2)),
        });
        await store.markTips();
      } else if (action === 8) {
        await (next(2) ? store.retain(some.id) : store.release(some.id));
      } else {
        await (next(2) ? store.forget([some.id]) : store.closeExecution([some.id]));
      }

      if (step % 10 === 0) {
        const requests = compactArray(await Promise.all(known.map(({ id }) => store.get(id))));
        const included = requests.filter(isIncluded);
        const getSorted = (list: { id: Fr }[]) => list.map(({ id }) => id.toString()).sort();
        const queried = await timesAsync(3, async i =>
          getSorted(await toArray(store.getRequests((['all', 'awaiting-payload', 'executable'] as const)[i]))),
        );
        expect(queried).toEqual([
          getSorted(included),
          getSorted(included.filter(({ payload }) => payload.status === 'awaiting')),
          getSorted(included.filter(({ payload }) => payload.status === 'available')),
        ]);
        const payloadBytes = sum(requests.map(({ payload }) => (payload.status === 'available' ? payload.size : 0)));
        const retainedRequests = requests.filter(isProtected).length;
        const size = { requests: requests.length, payloadBytes, retainedRequests };
        await expect(store.getSize()).resolves.toMatchObject(size);
        expect(requests.length - retainedRequests).toBeLessThanOrEqual(limits.maxRequests);
      }
    }
    expect(known.length).toBeGreaterThan(100);
  });

  it('iterates over many requests in the order of their blocks', async () => {
    const blocks = await timesAsync(3, async i => {
      const requests = times(250, j => ({ ...makeRequest(), ...(j % 2 ? { payload: awaiting } : {}) }));
      await addBlock(i + 1, requests);
      return requests.map(({ id }) => id.toString());
    });
    const all = (await getIds('all')).map(id => id.toString());
    expect(all).toHaveLength(750);
    expect(new Set(all.slice(250, 500))).toEqual(new Set(blocks[1]));

    const middle = await getIds('all', { from: BlockNumber(2), to: BlockNumber(2) });
    expect(middle.map(id => id.toString())).toEqual(all.slice(250, 500));
    await expect(getIds('awaiting-payload', { to: BlockNumber(1) })).resolves.toHaveLength(125);
    await expect(getIds('executable')).resolves.toHaveLength(375);
  });

  it('iterates over all the requests, also the retained ones that are in no block', async () => {
    const requests = times(450, () => makeRequest());
    await addBlock(1, requests.slice(0, 200));
    await addBlock(2, requests.slice(200));
    const pruned = requests.slice(200, 210).map(({ id }) => id);
    await Promise.all(pruned.map(id => store.retain(id)));
    await pruneTo(1);
    const all = await toArray(store.getAll());
    // A prune also keeps what still has a payload.
    expect(new Set(all.map(({ id }) => id.toString()))).toEqual(new Set(requests.map(({ id }) => id.toString())));
    expect(all.filter(({ attempted, inclusion }) => attempted && !inclusion)).toHaveLength(pruned.length);
  });

  it('remembers who it pays and since when, for each deployment', async () => {
    const [payee, other] = [EthAddress.random(), EthAddress.random()];
    await store.addPayee(payee);
    await store.addPayee(other);
    await store.addPayee(payee);
    await store.setCollectibleSince(payee, 5n);
    await store.setCollectibleSince(other, 6n);
    await store.setCollectibleSince(other, undefined);
    await open();
    expect(new Set((await store.getPayees()).map(String))).toEqual(new Set([payee, other].map(String)));
    await expect(store.getCollectibleSince(payee)).resolves.toEqual(5n);
    await expect(store.getCollectibleSince(other)).resolves.toBeUndefined();

    makeStore({ deployment: { ...deployment, vault: EthAddress.fromNumber(4) } });
    await expect(store.getPayees()).resolves.toEqual([]);
    await expect(store.getCollectibleSince(payee)).resolves.toBeUndefined();
  });

  describe('with another deployment', () => {
    const next = { ...deployment, vault: EthAddress.fromNumber(4) };
    const prover = EthAddress.random();
    const proof = { prover, fromCheckpoint: CheckpointNumber(1), toCheckpoint: CheckpointNumber(3) };

    /** Opens the database as a relayer that starts with a deployment. */
    const start = async (deployment: RelayDeployment) => {
      await open();
      await makeStore({ deployment }).load();
    };

    beforeEach(() => start(deployment));

    it('says how many requests the other vault still has to settle', async () => {
      const requests = times(3, () => makeRequest());
      await addBlock(1, requests);
      await store.retain(requests[0].id);
      await store.retain(requests[1].id);
      await expect(store.findLeftDeployments()).resolves.toEqual([]);

      await start(next);
      const left = [{ deployment, requests: 2, blocks: 0, hasBalance: false }];
      await expect(store.findLeftDeployments()).resolves.toEqual(left);
      // It says so until somebody goes back for them, and nothing is lost meanwhile.
      await start(next);
      await expect(store.findLeftDeployments()).resolves.toEqual(left);

      await start(deployment);
      await expect(store.findLeftDeployments()).resolves.toEqual([]);
      await store.forget([requests[0].id, requests[1].id]);
      await start(next);
      await expect(store.findLeftDeployments()).resolves.toEqual([]);
    });

    it('says whether the other vault still has a balance to collect', async () => {
      await store.setCollectibleSince(EthAddress.random(), 5n);
      await start(next);
      const left = [{ deployment, requests: 0, blocks: 0, hasBalance: true }];
      await expect(store.findLeftDeployments()).resolves.toEqual(left);
    });

    it('says how many latency tips the operator won or can win there, also without any execution', async () => {
      await addBlock(1, [makeProofOnly({ latencyTip: 1n }), makeProofOnly({ latencyTip: 0n })]);
      await store.commitToProof(proof);
      await store.markTips();
      await start(next);
      const left = [{ deployment, requests: 1, blocks: 0, hasBalance: false }];
      await expect(store.findLeftDeployments()).resolves.toEqual(left);
    });

    it('says how many blocks have tips that it had no room for, whether they are decided or not', async () => {
      const limits = { maxRequests: 2, maxPayloadBytes: 1_000_000 };
      makeStore({ limits });
      await store.commitToProof(proof);
      const tips = times(3, () => times(3, () => makeProofOnly({ latencyTip: 1n })));
      const [block] = await timesAsync(3, i => addBlock(i + 1, tips[i]));
      const getLeft = async () => {
        await start(next);
        const left = await store.findLeftDeployments();
        await start(deployment);
        makeStore({ limits });
        return left;
      };
      const forgetAll = async () => store.forget(await getIds('all'));
      await forgetAll();
      const left = [{ deployment, requests: 0, blocks: 3, hasBalance: false }];
      await expect(getLeft()).resolves.toEqual(left);

      await store.completeBlock(block, tips[0], prover);
      await store.setMissingBlock({ blockNumber: BlockNumber(2), checkpoint: CheckpointNumber(2) }, prover);
      await forgetAll();
      await expect(store.countDeferredBlocks()).resolves.toEqual({ available: 1, missing: 1 });
      await expect(getLeft()).resolves.toEqual(left);
    });

    it('says nothing of a block with tips that no proof of the operator has', async () => {
      makeStore({ limits: { maxRequests: 1, maxPayloadBytes: 1_000_000 } });
      await store.addProver(prover);
      await addBlock(
        1,
        times(3, () => makeProofOnly({ latencyTip: 1n })),
      );
      await expect(store.getIncompleteBlocks()).resolves.toHaveLength(1);
      await start(next);
      await expect(store.findLeftDeployments()).resolves.toEqual([]);
    });

    it('says nothing of requests that nobody executed', async () => {
      await addBlock(1, [makeRequest()]);
      await start(next);
      await expect(store.findLeftDeployments()).resolves.toEqual([]);
    });
  });

  it('keeps the requests of each deployment apart', async () => {
    const request = makeRequest();
    await addBlock(1, [request]);
    makeStore({ deployment: { ...deployment, vault: EthAddress.fromNumber(4) } });
    await expect(getProposedNumber()).resolves.toEqual(0);
    await expect(getIds('all')).resolves.toEqual([]);
    await expect(store.get(request.id)).resolves.toBeUndefined();

    makeStore();
    await expect(getIds('all')).resolves.toEqual([request.id]);
  });

  it('saves a change even if whoever hears about it fails', async () => {
    const request = makeRequest();
    makeStore({
      onChange: () => {
        throw new Error('listener failed');
      },
    });
    await addBlock(1, [request]);
    await expect(getIds('all')).resolves.toEqual([request.id]);
  });
});
