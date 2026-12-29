import { MockL2BlockSource } from '@aztec-labs/archiver/test';
import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { toArray } from '@aztec-labs/foundation/iterable';
import { createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import {
  RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1,
  type RelayCore,
  type RelayDeployment,
  RelayPayloadType,
  computeLedgerMessageLeaf,
  computeRelayRequestId,
  computeWithdrawalId,
  encodeExecutionPayload,
} from '@aztec-labs/relay-lib';
import { type TestDebitCall, makeLedgerEvent, makeRelayTx } from '@aztec-labs/relay-lib/test';
import { RevertCode } from '@aztec-labs/stdlib/avm';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Body, L2Block } from '@aztec-labs/stdlib/block';
import { computeEpochOutHash, computeL2ToL1MembershipWitnessFromMessagesInEpoch } from '@aztec-labs/stdlib/messaging';
import { BlockHeader, type Tx, type TxEffect, type TxHash } from '@aztec-labs/stdlib/tx';
import { Attributes, Metrics } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { type RelayRequestChanges, openRelayRequestDatabase } from './request-store.js';
import { RelayRequestTracker, type RelayRequestTrackerDeps } from './request-tracker.js';
import { makeExecutionPayload, makeRelayCore } from './test/requests.js';

describe('RelayRequestTracker', () => {
  const ledger = AztecAddress.fromNumberUnsafe(2);
  const deployment: RelayDeployment = { l1ChainId: 1, rollupVersion: 6, ledger, vault: EthAddress.fromNumber(3) };
  const other = AztecAddress.fromNumberUnsafe(99);
  const anchorBlockHeader = BlockHeader.random({ timestamp: 900n });

  type RelayTx = { tx: Tx; effects: TxEffect };

  let dataDirectory: string;
  let database: AztecAsyncKVStore;
  let blockSource: MockL2BlockSource;
  let pool: Map<string, Tx>;
  let txSource: RelayRequestTrackerDeps['txSource'];
  let dateProvider: ManualDateProvider;
  let changes: RelayRequestChanges[];
  let tracker: RelayRequestTracker;

  const makeTracker = (overrides: Partial<RelayRequestTrackerDeps> = {}) =>
    new RelayRequestTracker({
      blockSource,
      txSource,
      database,
      limits: { maxRequests: 10_000, maxPayloadBytes: 50_000_000 },
      payee: EthAddress.fromNumber(1),
      proverIds: [],
      onChange: change => changes.push(change),
      dateProvider,
      // The tests say when to look at the chain.
      pollIntervalMs: 3_600_000,
      ...overrides,
    });

  const start = async (overrides: Partial<RelayRequestTrackerDeps> = {}) => {
    await tracker?.stop();
    tracker = makeTracker(overrides);
    await tracker.start(deployment);
    await tracker.sync();
  };

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'relay-request-tracker-test-'));
    database = await openRelayRequestDatabase({ dataDirectory, dataStoreMapSizeKb: 100_000 });
    blockSource = new MockL2BlockSource();
    await blockSource.setInitialHeader(BlockHeader.empty());
    pool = new Map();
    txSource = {
      getTxByHashFromPool: txHash => Promise.resolve(pool.get(txHash.toString())),
      hasTxsInPool: txHashes => Promise.resolve(txHashes.map(txHash => pool.has(txHash.toString()))),
    };
    dateProvider = new ManualDateProvider();
    changes = [];
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await tracker.stop();
    await database.close();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  const makeTx = (calls: TestDebitCall[], effects: Parameters<typeof makeRelayTx>[2] = {}) =>
    makeRelayTx(deployment, calls, { anchorBlockHeader, ...effects });

  /** Returns a call for a request that can be executed. */
  const makeCall = (fixedArgsLength?: number, overrides: Partial<TestDebitCall> = {}): TestDebitCall => {
    const payload = makeExecutionPayload(fixedArgsLength);
    return { core: makeRelayCore(payload), payloadFields: encodeExecutionPayload(payload), ...overrides };
  };

  const addToPool = (...txs: RelayTx[]) => txs.forEach(({ tx }) => pool.set(tx.txHash.toString(), tx));

  const addBlock = async (...txs: { effects: TxEffect }[]) => {
    const number = BlockNumber((await blockSource.getBlockNumber()) + 1);
    const previous = await blockSource.getBlockData({ number: BlockNumber(number - 1) });
    const { archive, header, checkpointNumber, indexWithinCheckpoint } = await L2Block.random(number, {
      txsPerBlock: 0,
      timestamp: BigInt(1000 + number),
      lastArchive: previous?.archive,
    });
    const body = new Body(txs.map(({ effects }) => effects));
    const block = new L2Block(archive, header, body, checkpointNumber, indexWithinCheckpoint);
    blockSource.addProposedBlocks([block]);
    return block;
  };

  const getId = (core: RelayCore) => computeRelayRequestId(core, deployment);
  const getRequest = (core: RelayCore) => tracker.requests.get(getId(core));
  const getPayload = async (core: RelayCore) => (await getRequest(core))?.payload;
  const getCores = async () => (await toArray(tracker.requests.getRequests())).map(({ core }) => core);
  const getSavedBlock = async () => (await tracker.requests.getL2Tips()).proposed.number;

  const missingPayload = { status: 'unavailable', reason: 'invalid', detail: 'missing_payload' };

  it('captures all the requests of a block, with their payloads and where they are', async () => {
    const [a, b, c] = [makeCall(), makeCall(5000, { phase: 'app' }), makeCall()];
    const proofOnly = { core: { ...makeRelayCore(undefined), app: other } };
    const txs = [await makeTx([]), await makeTx([a, proofOnly, b]), await makeTx([c])];
    addToPool(...txs);
    const block = await addBlock(...txs);
    await start();

    await expect(getCores()).resolves.toHaveLength(4);
    for (const [{ core, payloadFields }, txIndexInBlock, messageIndexInTx] of [
      [a, 1, 0],
      [b, 1, 2],
      [c, 2, 0],
    ] as const) {
      const executable = await tracker.requests.getExecutable(getId(core));
      expect(executable?.request).toMatchObject({
        core,
        txHash: txs[txIndexInBlock].tx.txHash,
        anchorTimestamp: 900n,
        inclusion: { blockNumber: 1, blockHash: (await block.hash()).toString(), txIndexInBlock, messageIndexInTx },
      });
      expect(encodeExecutionPayload(executable!.payload)).toEqual(payloadFields);
    }
    await expect(getRequest(proofOnly.core)).resolves.toMatchObject({
      payload: { status: 'none' },
      anchorTimestamp: 900n,
      inclusion: { txIndexInBlock: 1, messageIndexInTx: 1 },
    });
  });

  it('finds again the latency tips that it had no room for, and keeps them after a restart', async () => {
    const prover = EthAddress.random();
    const tips = [1n, 2n].map(latencyTip => ({ core: makeRelayCore(undefined, { latencyTip }) }));
    const call = makeCall();
    const block = await addBlock(await makeTx([tips[0], call]), await makeTx([tips[1]]));
    await addBlock(await makeTx([{ core: makeRelayCore(undefined, { latencyTip: 1000n }) }]));
    const limits = { maxRequests: 1, maxPayloadBytes: 1_000_000 };
    await start({ limits, proverIds: [prover] });
    await expect(getRequest(tips[0].core)).resolves.toBeUndefined();

    const [incomplete] = await tracker.requests.getIncompleteBlocks();
    expect(incomplete).toEqual({ blockNumber: block.number, checkpoint: block.checkpointNumber });
    // It has room for one at a time, and the highest goes first.
    for (const txIndexInBlock of [1, 0]) {
      const { core } = tips[txIndexInBlock];
      await expect(tracker.restoreTips(incomplete, prover)).resolves.toEqual([getId(core)]);
      await expect(tracker.requests.countDeferredBlocks()).resolves.toEqual({ available: txIndexInBlock, missing: 0 });
      await start({ limits, proverIds: [] });
      await expect(getRequest(core)).resolves.toMatchObject({
        core,
        tipProver: prover,
        inclusion: { blockNumber: block.number, txIndexInBlock, messageIndexInTx: 0 },
      });
      await expect(tracker.requests.getProvers()).resolves.toEqual([prover]);
      await tracker.requests.forget([getId(core)]);
    }
    await expect(tracker.requests.getIncompleteBlocks()).resolves.toMatchObject([{ blockNumber: 2 }]);
    await expect(getRequest(call.core)).resolves.toBeUndefined();
  });

  it('starts again from the same block if it stops after it saved a proof and before any block', async () => {
    const prover = EthAddress.random();
    const tip = { core: makeRelayCore(undefined) };
    const first = await addBlock();
    const finalizeAt = ({ number }: { number: number }) => blockSource.setFinalizedBlockNumber(number);
    finalizeAt(first);
    tracker = makeTracker({ proverIds: [prover] });
    jest.spyOn(blockSource, 'getBlocks').mockRejectedValue(new Error('the node is busy'));
    await tracker.start(deployment);
    await tracker.recordProof({
      proverId: prover,
      fromCheckpoint: CheckpointNumber(1),
      toCheckpoint: CheckpointNumber(2),
      isDiscretionary: false,
    });
    await tracker.stop();
    jest.restoreAllMocks();

    await addBlock(await makeTx([tip]));
    finalizeAt(await addBlock());
    await start({ proverIds: [prover] });
    await expect(getRequest(tip.core)).resolves.toMatchObject({ core: tip.core });
  });

  it('only keeps the tips of proofs of a prover of the operator', async () => {
    const [prover, stranger] = [EthAddress.random(), EthAddress.random()];
    const tip = { core: makeRelayCore(undefined) };
    await addBlock(await makeTx([tip]));
    await start({ proverIds: [prover] });
    const proof = { fromCheckpoint: CheckpointNumber(1), toCheckpoint: CheckpointNumber(1), isDiscretionary: false };
    await tracker.recordProof({ ...proof, proverId: stranger });
    await tracker.requests.markTips();
    expect((await getRequest(tip.core))!.tipProver).toBeUndefined();
    await tracker.recordProof({ ...proof, proverId: prover });
    await tracker.requests.markTips();
    await expect(getRequest(tip.core)).resolves.toMatchObject({ tipProver: prover });
  });

  it('warns with both vaults when it starts, if another one may still owe something', async () => {
    const [executed, ignored] = [makeCall(), makeCall()];
    const tx = await makeTx([executed, ignored]);
    addToPool(tx);
    await addBlock(tx);
    const log = createLogger('relayer:test');
    const warn = jest.spyOn(log, 'warn').mockImplementation(() => {});
    const getWarnings = () =>
      warn.mock.calls.map(([message]) => message).filter(message => message.includes(deployment.vault.toString()));
    const next = { ...deployment, vault: EthAddress.random() };
    const restart = async (current: RelayDeployment) => {
      await tracker?.stop();
      tracker = makeTracker({ log });
      await tracker.start(current);
      await tracker.sync();
    };

    await restart(deployment);
    await restart(next);
    expect(getWarnings()).toEqual([]);

    await restart(deployment);
    await tracker.requests.retain(getId(executed.core));
    await restart(next);
    expect(getWarnings()).toEqual([expect.stringContaining(`RELAYER_VAULT_ADDRESS to ${deployment.vault}`)]);
    expect(getWarnings()[0]).toContain(next.vault.toString());
  });

  describe('with a debit call that', () => {
    // Each one only differs in one thing from the call in the first test.
    it.each<[string, Partial<TestDebitCall>, RevertCode?]>([
      ['another contract made', { msgSender: other }],
      ['is for another contract', { contract: other }],
      ['is in a phase that reverted', { phase: 'app' }, RevertCode.REVERTED],
    ])('%s, saves the request without its payload', async (_, overrides, revertCode = RevertCode.OK) => {
      const [forged, valid] = [makeCall(32, overrides), makeCall()];
      const txs = [await makeTx([forged], { revertCode }), await makeTx([valid])];
      addToPool(...txs);
      await addBlock(...txs);
      await start();
      await expect(getPayload(forged.core)).resolves.toEqual(missingPayload);
      await expect(getPayload(valid.core)).resolves.toMatchObject({ status: 'available' });
    });

    it('has no message to the vault in its transaction, saves nothing', async () => {
      const [forged, valid] = [makeCall(), makeCall()];
      const validTx = await makeTx([valid]);
      // The message is in the block, but another transaction sent it.
      const messages = (await makeTx([forged])).effects.l2ToL1Msgs;
      const txs = [
        await makeTx([forged], { l2ToL1Msgs: [Fr.random()] }),
        {
          ...validTx,
          effects: Object.assign(validTx.effects, { l2ToL1Msgs: [...validTx.effects.l2ToL1Msgs, ...messages] }),
        },
      ];
      addToPool(...txs);
      await addBlock(...txs);
      await start();
      await expect(getCores()).resolves.toEqual([valid.core]);
    });

    it('is not the one of the request, saves neither the call nor its payload', async () => {
      const [issued, forwarded] = [makeCall(), makeCall()];
      const { effects } = await makeTx([issued]);
      const { publicLogs, l2ToL1Msgs } = effects;
      const tx = await makeTx([{ ...forwarded }], { publicLogs, l2ToL1Msgs });
      addToPool(tx);
      await addBlock(tx);
      await start();
      await expect(getCores()).resolves.toEqual([issued.core]);
      await expect(getPayload(issued.core)).resolves.toEqual(missingPayload);
    });

    it('another contract made with another payload, takes the payload of the ledger', async () => {
      const call = makeCall();
      const forged = { ...call, msgSender: other, payloadFields: makeCall(500).payloadFields };
      const { publicLogs, l2ToL1Msgs } = (await makeTx([call])).effects;
      const tx = await makeTx([forged, call], { publicLogs, l2ToL1Msgs });
      addToPool(tx);
      await addBlock(tx);
      await start();
      await expect(tracker.requests.getExecutable(getId(call.core))).resolves.toBeDefined();
    });
  });

  it.each([
    ['is not one', 'invalid', 'invalid_bucket', () => ({ ...makeCall(), payloadFields: [new Fr(1), new Fr(2)] })],
    ['has garbage', 'invalid', 'invalid_chunk', () => ({ ...makeCall(), payloadFields: times(2048, Fr.random) })],
    ['is another one', 'invalid', 'payload_hash_mismatch', () => ({ ...makeCall(), core: makeCall().core })],
    [
      'has an unknown type',
      'unsupported',
      'unsupported_payload_type',
      () => {
        const payload = { ...makeExecutionPayload(), payloadType: 0x7fff0001 as RelayPayloadType };
        return { core: makeRelayCore(payload), payloadFields: encodeExecutionPayload(payload) };
      },
    ],
  ])('keeps a request whose payload %s, and says why it cannot execute it', async (_, reason, detail, makeBadCall) => {
    const [bad, valid] = [makeBadCall(), makeCall()];
    // Both are in the same transaction.
    const tx = await makeTx([bad, valid]);
    addToPool(tx);
    await addBlock(tx);
    await start();
    await expect(getPayload(bad.core)).resolves.toEqual({ status: 'unavailable', reason, detail });
    await expect(getPayload(valid.core)).resolves.toMatchObject({ status: 'available' });
  });

  it('does not lose the other requests of a block if it cannot read a transaction', async () => {
    const [first, broken, last] = [makeCall(), makeCall(), makeCall()];
    const txs = await timesAsync(3, i => makeTx([[first, broken, last][i]]));
    addToPool(...txs);
    Object.defineProperty(txs[1].effects, 'publicLogs', {
      get: () => {
        throw new Error('unexpected');
      },
    });
    await addBlock(...txs);
    await start();
    await expect(getCores()).resolves.toHaveLength(2);
    await expect(getRequest(first.core)).resolves.toBeDefined();
    await expect(getRequest(last.core)).resolves.toBeDefined();
    expect(tracker.getHealth().isWorking).toBe(true);
  });

  it('ignores withdrawals', async () => {
    const withdrawal = { app: other, salt: new Fr(1), amount: 5n, recipient: EthAddress.fromNumber(6) };
    const fields = [other.toField(), new Fr(1), new Fr(5), withdrawal.recipient.toField()];
    const tx = await makeTx([], {
      publicLogs: [await makeLedgerEvent(ledger, RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1, fields)],
      l2ToL1Msgs: [computeLedgerMessageLeaf(computeWithdrawalId(withdrawal, deployment), deployment)],
    });
    await addBlock(tx);
    await start();
    await expect(getCores()).resolves.toEqual([]);
    await expect(getSavedBlock()).resolves.toEqual(1);
  });

  it('has what it takes to settle requests whose full transaction it never got', async () => {
    const [call, proofOnly] = [makeCall(), { core: makeRelayCore(undefined) }];
    await addBlock(await makeTx([makeCall()]));
    await addBlock(await makeTx([makeCall()]), await makeTx([makeCall(), call, proofOnly]));
    await start();
    blockSource.setFinalizedBlockNumber(2);
    await tracker.sync();
    await expect(getPayload(call.core)).resolves.toEqual({ status: 'unavailable', reason: 'not-seen' });
    await expect(getPayload(proofOnly.core)).resolves.toEqual({ status: 'none' });

    const blocks = await blockSource.getBlocks({ from: BlockNumber(1), limit: 2 });
    // One block per checkpoint.
    const epoch = blocks.map(({ body }) => [body.txEffects.map(({ l2ToL1Msgs }) => l2ToL1Msgs)]);
    for (const { core } of [call, proofOnly]) {
      const { core: savedCore, messageHash, inclusion } = (await getRequest(core))!;
      expect(savedCore).toEqual(core);
      expect(messageHash).toEqual(computeLedgerMessageLeaf(getId(core), deployment));
      const { checkpointNumber, indexWithinCheckpoint, txIndexInBlock, messageIndexInTx } = inclusion!;
      const { root } = computeL2ToL1MembershipWitnessFromMessagesInEpoch(
        epoch,
        messageHash,
        checkpointNumber - 1,
        indexWithinCheckpoint,
        txIndexInBlock,
        messageIndexInTx,
      );
      expect(root).toEqual(computeEpochOutHash(epoch));
    }
  });

  describe('when a transaction arrives after its block', () => {
    it('takes its payloads with the next block', async () => {
      const [a, b] = [makeCall(), makeCall()];
      const tx = await makeTx([a, b]);
      await addBlock(tx);
      await start();
      await expect(getPayload(a.core)).resolves.toEqual({ status: 'awaiting' });

      addToPool(tx);
      await addBlock();
      await tracker.sync();
      for (const { core } of [a, b]) {
        await expect(getRequest(core)).resolves.toMatchObject({
          payload: { status: 'available' },
          anchorTimestamp: 900n,
        });
      }
    });

    it('takes its payload even if its block becomes final at the same time', async () => {
      const call = makeCall();
      const tx = await makeTx([call]);
      await addBlock(tx);
      await start();
      addToPool(tx);
      blockSource.setFinalizedBlockNumber(1);
      await tracker.sync();
      await expect(getPayload(call.core)).resolves.toMatchObject({ status: 'available' });
    });

    it('waits for the new block if the one of the request is pruned in the meantime', async () => {
      const call = makeCall();
      const tx = await makeTx([call]);
      await addBlock();
      await addBlock(tx);
      await start();

      addToPool(tx);
      await addBlock();
      const { hasTxsInPool } = txSource;
      jest.spyOn(txSource, 'hasTxsInPool').mockImplementationOnce(async txHashes => {
        blockSource.removeBlocks(2);
        await addBlock();
        await addBlock(tx);
        return hasTxsInPool(txHashes);
      });
      await tracker.sync();
      await expect(getPayload(call.core)).resolves.toEqual({ status: 'awaiting' });

      await tracker.sync();
      await expect(getRequest(call.core)).resolves.toMatchObject({
        payload: { status: 'available' },
        inclusion: { blockNumber: 3 },
      });
      expect(tracker.getHealth()).toEqual({ isWorking: true });
    });

    it('looks for all of them in turns if there are many', async () => {
      const calls = times(6, () => makeCall());
      const txs = await timesAsync(6, i => makeTx([calls[i]]));
      for (const tx of txs) {
        await addBlock(tx);
      }
      await start({ maxRetriesPerPass: 2 });
      addToPool(...txs);
      for (let i = 0; i < 4; i++) {
        await addBlock();
        await tracker.sync();
      }
      const payloads = await timesAsync(6, i => getPayload(calls[i].core));
      expect(payloads.map(payload => payload?.status)).toEqual(times(6, () => 'available'));
    });
  });

  it('gets the payloads of a block that has more than it reads at once', async () => {
    const calls = times(5, () => makeCall(5000));
    const txs = await timesAsync(5, i => makeTx([calls[i]]));
    addToPool(...txs);
    await addBlock(...txs);
    await start({ maxPayloadBytesPerBlock: 6000 });
    await expect(toArray(tracker.requests.getRequests('executable'))).resolves.toHaveLength(5);
    // The first change is the block itself.
    expect(changes[0].updated).toHaveLength(5);
    expect(changes.length).toBeGreaterThan(1);
  });

  it('works without the pool, and reads it once it can', async () => {
    const call = makeCall();
    const tx = await makeTx([call]);
    addToPool(tx);
    const getTx = jest.spyOn(txSource, 'getTxByHashFromPool').mockRejectedValue(new Error('cannot read'));
    const hasTxs = jest.spyOn(txSource, 'hasTxsInPool').mockRejectedValue(new Error('cannot read'));
    await addBlock(tx);
    await start();
    await expect(getPayload(call.core)).resolves.toEqual({ status: 'awaiting' });
    expect(tracker.getHealth().isWorking).toBe(true);

    getTx.mockRestore();
    hasTxs.mockRestore();
    await addBlock();
    await tracker.sync();
    await expect(getPayload(call.core)).resolves.toMatchObject({ status: 'available' });
  });

  describe('after a reorg', () => {
    it('keeps the payload, and updates where the request is once it is included again', async () => {
      const [again, gone] = [makeCall(), makeCall()];
      const [tx, goneTx] = [await makeTx([again]), await makeTx([gone])];
      addToPool(tx, goneTx);
      await addBlock();
      await addBlock(goneTx, tx);
      await start();

      blockSource.removeBlocks(1);
      await addBlock();
      await tracker.sync();
      await expect(getCores()).resolves.toEqual([]);
      const pruned = await getRequest(again.core);
      expect(pruned).toMatchObject({ payload: { status: 'available' } });
      expect(pruned?.inclusion).toBeUndefined();

      pool.clear();
      const block = await addBlock(tx);
      await tracker.sync();
      await expect(getCores()).resolves.toEqual([again.core]);
      await expect(tracker.requests.getExecutable(getId(again.core))).resolves.toMatchObject({
        request: { inclusion: { blockNumber: 3, blockHash: (await block.hash()).toString(), txIndexInBlock: 0 } },
      });
    });

    it('leaves out the blocks of the old chain if the reorg happens while it reads them', async () => {
      const [old, again, last] = [makeCall(), makeCall(), makeCall()];
      await addBlock();
      await start();
      await addBlock(await makeTx([old]));
      await addBlock();

      const getBlocks = blockSource.getBlocks.bind(blockSource);
      jest.spyOn(blockSource, 'getBlocks').mockImplementationOnce(async query => {
        const blocks = await getBlocks(query);
        blockSource.removeBlocks(2);
        await addBlock(await makeTx([again]));
        await addBlock(await makeTx([last]));
        return blocks;
      });
      await tracker.sync();
      await tracker.sync();
      await expect(getCores()).resolves.toEqual([again.core, last.core]);
      expect(tracker.getHealth()).toEqual({ isWorking: true });
    });

    it('takes the payload of the new transaction if another one has the same request', async () => {
      const call = makeCall();
      const [first, second] = [await makeTx([call]), await makeTx([call])];
      addToPool(first);
      await addBlock(first);
      await start();

      blockSource.removeBlocks(1);
      await addBlock(second);
      await tracker.sync();
      await expect(getRequest(call.core)).resolves.toMatchObject({
        txHash: second.tx.txHash,
        payload: { status: 'awaiting' },
      });
    });
  });

  describe('when it starts', () => {
    it('begins at the last final block if it has nothing saved', async () => {
      const calls = times(4, () => makeCall());
      for (const call of calls) {
        await addBlock(await makeTx([call]));
      }
      blockSource.setFinalizedBlockNumber(3);
      await start();
      await expect(getCores()).resolves.toEqual([calls[2].core, calls[3].core]);
      await expect(getSavedBlock()).resolves.toEqual(4);
    });

    it('catches up in order from where it was, with few blocks at a time', async () => {
      const calls = times(60, () => makeCall());
      await addBlock(await makeTx([calls[0]]));
      await start();
      await tracker.stop();
      for (const call of calls.slice(1)) {
        await addBlock(await makeTx([call]));
      }
      blockSource.setFinalizedBlockNumber(55);

      const getBlocks = blockSource.getBlocks.bind(blockSource);
      const batches: number[][] = [];
      jest.spyOn(blockSource, 'getBlocks').mockImplementation(async query => {
        const blocks = await getBlocks(query);
        batches.push(blocks.map(({ number }) => number));
        return blocks;
      });
      await start();

      expect(batches.flat()).toEqual(times(59, i => i + 2));
      expect(Math.max(...batches.map(batch => batch.length))).toBeLessThanOrEqual(5);
      await expect(getCores()).resolves.toEqual(calls.map(({ core }) => core));
      await expect(getPayload(calls[54].core)).resolves.toEqual({ status: 'unavailable', reason: 'not-seen' });
      await expect(getPayload(calls[55].core)).resolves.toEqual({ status: 'awaiting' });
    });

    it('undoes the blocks that were pruned while it was off', async () => {
      const [kept, gone, added] = [makeCall(), makeCall(), makeCall()];
      await addBlock(await makeTx([kept]));
      await addBlock(await makeTx([gone]));
      await start();
      await tracker.stop();
      blockSource.removeBlocks(1);
      await addBlock(await makeTx([added]));
      await addBlock();
      await start();
      await expect(getCores()).resolves.toEqual([kept.core, added.core]);
      await expect(getSavedBlock()).resolves.toEqual(3);
    });
  });

  it('takes the whole new chain if a reorg that came while it was off undid all that it had', async () => {
    const calls = times(3, () => makeCall());
    await addBlock();
    await addBlock();
    await start();
    await tracker.stop();
    blockSource.removeBlocks(2);
    for (const call of calls) {
      await addBlock(await makeTx([call]));
    }
    blockSource.setFinalizedBlockNumber(2);
    await start();
    await expect(getCores()).resolves.toEqual(calls.map(({ core }) => core));
  });

  it('stops in the middle of a block, and goes on from it later', async () => {
    const calls = times(4, () => makeCall());
    const txs = await timesAsync(4, i => makeTx([calls[i]]));
    addToPool(...txs);
    await addBlock(txs[0]);
    await addBlock(...txs.slice(1));

    const reading = promiseWithResolvers<void>();
    const answer = promiseWithResolvers<void>();
    const { getTxByHashFromPool } = txSource;
    const mock = jest.spyOn(txSource, 'getTxByHashFromPool').mockImplementation(async (txHash: TxHash) => {
      if (txHash.equals(txs[2].tx.txHash)) {
        reading.resolve();
        await answer.promise;
      }
      return getTxByHashFromPool(txHash);
    });
    tracker = makeTracker();
    await tracker.start(deployment);
    await reading.promise;
    const stopping = tracker.stop();
    answer.resolve();
    await stopping;
    mock.mockRestore();
    expect(changes).toHaveLength(1);

    await start();
    await expect(getCores()).resolves.toHaveLength(4);
    expect(changes).toHaveLength(2);
    await expect(toArray(tracker.requests.getRequests('executable'))).resolves.toHaveLength(4);
  });

  it('can stop while it starts, and start again', async () => {
    const answer = promiseWithResolvers<void>();
    const getL2Tips = blockSource.getL2Tips.bind(blockSource);
    const mock = jest.spyOn(blockSource, 'getL2Tips').mockImplementation(async () => {
      await answer.promise;
      return getL2Tips();
    });
    tracker = makeTracker();
    const starting = tracker.start(deployment);
    const stopping = tracker.stop();
    answer.resolve();
    await Promise.all([starting, stopping]);
    mock.mockRestore();
    expect(() => tracker.requests).toThrow('not tracking');
    await start();
    await expect(getSavedBlock()).resolves.toEqual(0);
  });

  describe('when its store fails', () => {
    const lastError = { message: expect.stringContaining('disk full'), timestamp: 5000 };

    beforeEach(() => dateProvider.setTime(5000));

    it('reports it, and continues without losing anything once it works', async () => {
      const [saved, call] = [makeCall(), makeCall()];
      const txs = [await makeTx([saved]), await makeTx([call])];
      addToPool(...txs);
      await addBlock(txs[0]);
      await start({ retryDelayMs: 1000 });
      expect(tracker.getHealth()).toEqual({ isWorking: true });

      const addToStore = jest.spyOn(tracker.requests, 'addBlock').mockRejectedValue(new Error('disk full'));
      await addBlock(txs[1]);
      await tracker.sync();
      expect(tracker.getHealth()).toEqual({ isWorking: false, lastError });

      // It waits before it tries again.
      await tracker.sync();
      expect(tracker.getHealth()).toEqual({ isWorking: false, lastError });
      dateProvider.setTime(6000);
      await tracker.sync();
      await tracker.sync();
      expect(tracker.getHealth()).toEqual({ isWorking: false, lastError: { ...lastError, timestamp: 6000 } });

      addToStore.mockRestore();
      dateProvider.setTime(7000);
      await tracker.sync();
      await tracker.sync();
      expect(tracker.getHealth()).toEqual({ isWorking: true, lastError: { ...lastError, timestamp: 6000 } });
      await expect(getCores()).resolves.toEqual([saved.core, call.core]);
      await expect(getSavedBlock()).resolves.toEqual(2);
    });

    it('tries again to save the payloads of earlier blocks, even if the chain does not change', async () => {
      const call = makeCall();
      const tx = await makeTx([call]);
      await addBlock(tx);
      await start({ retryDelayMs: 1000 });
      addToPool(tx);
      const addToStore = jest.spyOn(tracker.requests, 'addPayload').mockRejectedValue(new Error('disk full'));
      await addBlock();
      await tracker.sync();
      expect(tracker.getHealth()).toEqual({ isWorking: false, lastError });

      dateProvider.setTime(6000);
      await tracker.sync();
      await tracker.sync();
      expect(tracker.getHealth()).toEqual({ isWorking: false, lastError: { ...lastError, timestamp: 6000 } });

      addToStore.mockRestore();
      dateProvider.setTime(7000);
      await tracker.sync();
      await tracker.sync();
      expect(tracker.getHealth()).toEqual({ isWorking: true, lastError: { ...lastError, timestamp: 6000 } });
      await expect(getPayload(call.core)).resolves.toMatchObject({ status: 'available' });
    });

    it('reports that it cannot read it', async () => {
      await addBlock();
      await start({ retryDelayMs: 1000 });
      const readStore = jest.spyOn(tracker.requests, 'getL2Tips').mockRejectedValue(new Error('disk full'));
      await tracker.sync();
      expect(tracker.getHealth()).toEqual({ isWorking: false, lastError });

      readStore.mockRestore();
      dateProvider.setTime(6000);
      await tracker.sync();
      await tracker.sync();
      expect(tracker.getHealth()).toEqual({ isWorking: true, lastError });
    });
  });

  it('exports what it finds and what it keeps', async () => {
    const telemetry = new InMemoryMetrics();
    const [call, late] = [makeCall(), makeCall()];
    const unmatched = await makeTx([makeCall()], { l2ToL1Msgs: [] });
    const bad = { ...makeCall(), payloadFields: [new Fr(1)] };
    const tx = await makeTx([call, bad]);
    addToPool(tx);
    await addBlock(tx, unmatched, await makeTx([late]));
    await start({ telemetry });
    blockSource.setFinalizedBlockNumber(1);
    await tracker.sync();

    const metrics = await telemetry.collect();
    const getValues = ({ name }: { name: string }) =>
      metrics[name].map(({ value, attributes }) => [attributes[Attributes.ERROR_TYPE], value]);
    expect(getValues(Metrics.RELAYER_REQUEST_FOUND_COUNT)).toEqual([[undefined, 3]]);
    expect(getValues(Metrics.RELAYER_REQUEST_REJECTED_COUNT)).toEqual([['message_not_found', 1]]);
    expect(getValues(Metrics.RELAYER_REQUEST_WITHOUT_PAYLOAD_COUNT)).toEqual([
      ['invalid_bucket', 1],
      ['not_seen', 1],
    ]);
    expect(getValues(Metrics.RELAYER_REQUEST_STORE_COUNT)).toEqual([[undefined, 3]]);
    expect(getValues(Metrics.RELAYER_REQUEST_STORE_PAYLOAD_SIZE)).toEqual([
      [undefined, call.payloadFields!.length * Fr.SIZE_IN_BYTES],
    ]);
    await telemetry.stop();
  });
});
