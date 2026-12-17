import { BlockNumber, CheckpointNumber, IndexWithinCheckpoint } from '@aztec-labs/foundation/branded-types';
import { compactArray } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { EventEmitter } from 'events';
import { type MockProxy, mock } from 'jest-mock-extended';
import times from 'lodash.times';

import { AppendOnlyTreeSnapshot } from '../../trees/append_only_tree_snapshot.js';
import { BlockHeader } from '../../tx/block_header.js';
import { GlobalVariables } from '../../tx/global_variables.js';
import type { BlockData } from '../block_data.js';
import { BlockHash } from '../block_hash.js';
import { L2Block } from '../l2_block.js';
import {
  type ArchiverEmitter,
  type L2BlockSourceEventEmitter,
  L2BlockSourceEvents,
  type L2BlockSourceUpdatedEvent,
  type L2Tips,
} from '../l2_block_source.js';
import { EventDrivenL2BlockStream } from './event_driven_l2_block_stream.js';
import type {
  L2BlockStreamEvent,
  L2BlockStreamEventHandler,
  L2BlockStreamLocalDataProvider,
  LocalChainTips,
} from './interfaces.js';

const makeHash = (n: number) => new Fr(n).toString();

/** An empty header for block `n` with its hash preset to `n`, so it matches the tips. */
const makeHeader = (n: number) => {
  const header = BlockHeader.empty({ globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(n) }) });
  header.setHash(new BlockHash(new Fr(n)));
  return header;
};

const makeBlock = (n: number) => {
  const block = L2Block.empty(makeHeader(n));
  block.checkpointNumber = CheckpointNumber(n);
  return block;
};

const makeBlockData = (n: number): BlockData => ({
  header: makeHeader(n),
  archive: AppendOnlyTreeSnapshot.empty(),
  blockHash: new BlockHash(new Fr(n)),
  checkpointNumber: CheckpointNumber(n),
  indexWithinCheckpoint: IndexWithinCheckpoint(0),
});

const makeTipId = (n: number) => ({
  block: { number: BlockNumber(n), hash: makeHash(n) },
  checkpoint: { number: CheckpointNumber(n), hash: makeHash(n) },
});

const makeTips = (proposed: number): L2Tips => ({
  proposed: { number: BlockNumber(proposed), hash: makeHash(proposed) },
  checkpointed: makeTipId(0),
  proven: makeTipId(0),
  finalized: makeTipId(0),
});

/** Local provider whose proposed tip is fixed; the recording handler does not advance it (so passes recompute). */
class TestLocalData implements L2BlockStreamLocalDataProvider {
  public proposedNumber = BlockNumber.ZERO;

  public getL2BlockHash(n: number): Promise<string | undefined> {
    return Promise.resolve(n > this.proposedNumber ? undefined : makeHash(n));
  }

  public getL2Tips(): Promise<LocalChainTips> {
    return Promise.resolve({
      proposed: { number: this.proposedNumber, hash: makeHash(this.proposedNumber) },
      proven: { block: { number: BlockNumber.ZERO, hash: makeHash(0) } },
      finalized: { block: { number: BlockNumber.ZERO, hash: makeHash(0) } },
    });
  }
}

class TestHandler implements L2BlockStreamEventHandler {
  public readonly events: L2BlockStreamEvent[] = [];

  public handleBlockStreamEvent(event: L2BlockStreamEvent): Promise<void> {
    this.events.push(event);
    return Promise.resolve();
  }

  public addedBlockNumbers(): number[] {
    return this.events.filter(e => e.type === 'blocks-added').flatMap(e => e.blocks.map(b => b.number));
  }
}

describe('EventDrivenL2BlockStream', () => {
  let latest: number;
  let events: ArchiverEmitter;
  let source: MockProxy<L2BlockSourceEventEmitter>;
  let local: TestLocalData;
  let handler: TestHandler;
  let wrapper: EventDrivenL2BlockStream;

  const setSourceTips = (proposed: number) => {
    latest = proposed;
    source.getL2Tips.mockResolvedValue(makeTips(proposed));
  };

  const emitUpdate = (fromProposed: number, toProposed: number) => {
    const event: L2BlockSourceUpdatedEvent = {
      type: 'l2BlockSourceUpdated',
      fromTips: makeTips(fromProposed),
      toTips: makeTips(toProposed),
    };
    events.emit(L2BlockSourceEvents.L2BlockSourceUpdated, event);
  };

  const waitFor = (predicate: () => boolean) =>
    retryUntil(() => predicate() || undefined, 'event-driven sync', 5, 0.01);

  beforeEach(() => {
    latest = 0;
    events = new EventEmitter() as ArchiverEmitter;
    source = mock<L2BlockSourceEventEmitter>({ events });
    source.getBlocks.mockImplementation(query =>
      'from' in query
        ? Promise.resolve(
            compactArray(times(query.limit, i => (query.from + i > latest ? undefined : makeBlock(query.from + i)))),
          )
        : Promise.resolve([]),
    );
    source.getBlockData.mockImplementation(query =>
      Promise.resolve('number' in query && query.number <= latest ? makeBlockData(query.number) : undefined),
    );
    local = new TestLocalData();
    handler = new TestHandler();
    wrapper = new EventDrivenL2BlockStream(source, local, handler, undefined, {
      batchSize: 10,
      ignoreCheckpoints: true,
    });
  });

  afterEach(async () => {
    await wrapper.stop();
  });

  it('catches up from the local cursor via polling when no event is delivered', async () => {
    setSourceTips(5);
    local.proposedNumber = BlockNumber.ZERO;

    await wrapper.sync();

    expect(handler.addedBlockNumbers()).toEqual([1, 2, 3, 4, 5]);
  });

  it('runs a pass reading from the source as soon as an event arrives', async () => {
    // Start fully synced so start()'s immediate pass is a no-op (no getBlocks).
    setSourceTips(3);
    local.proposedNumber = BlockNumber(3);
    wrapper.start();
    await waitFor(() => source.getL2Tips.mock.calls.length > 0);

    // The source advances to 6. The event carries no block data, so the triggered pass reads tips and blocks from
    // the source itself.
    setSourceTips(6);
    source.getBlocks.mockClear();
    source.getL2Tips.mockClear();
    handler.events.length = 0;
    emitUpdate(3, 6);

    await waitFor(() => handler.events.some(e => e.type === 'blocks-added'));

    expect(source.getL2Tips).toHaveBeenCalled();
    expect(source.getBlocks).toHaveBeenCalled();
    expect(handler.addedBlockNumbers()).toEqual([4, 5, 6]);
  });

  it('catches up even when the event begins ahead of the local tip', async () => {
    setSourceTips(3);
    local.proposedNumber = BlockNumber(3);
    wrapper.start();
    await waitFor(() => source.getL2Tips.mock.calls.length > 0);

    // The source has moved to 6, but the event began at proposed 5: the stream (local tip 3) missed intervening
    // updates. Reading from the source makes the pass catch up regardless of what the event reports.
    setSourceTips(6);
    handler.events.length = 0;
    emitUpdate(5, 6);

    await waitFor(() => handler.events.some(e => e.type === 'blocks-added'));

    expect(handler.addedBlockNumbers()).toEqual([4, 5, 6]);
  });

  it('runs a follow-up pass for an event arriving while a pass is in flight', async () => {
    // No-op passes (local == source) so each pass only reads getL2Tips.
    setSourceTips(3);
    local.proposedNumber = BlockNumber(3);

    const gate = promiseWithResolvers<void>();
    let calls = 0;
    source.getL2Tips.mockImplementation(() => {
      calls++;
      // Block only the first pass, so the event fired during it cannot be served by that same pass.
      return (calls === 1 ? gate.promise : Promise.resolve()).then(() => makeTips(3));
    });

    // start() runs an immediate pass that blocks on the gate.
    wrapper.start();
    expect(calls).toBe(1);

    emitUpdate(3, 3);
    gate.resolve();

    await waitFor(() => calls >= 2);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('coalesces several events arriving during a sync into a single follow-up pass', async () => {
    setSourceTips(3);
    local.proposedNumber = BlockNumber(3);

    const gate = promiseWithResolvers<void>();
    let calls = 0;
    source.getL2Tips.mockImplementation(() => {
      calls++;
      return (calls === 1 ? gate.promise : Promise.resolve()).then(() => makeTips(3));
    });

    wrapper.start();
    expect(calls).toBe(1);

    // Three events arrive while the first pass is in flight; they must coalesce into a single follow-up pass.
    emitUpdate(3, 3);
    emitUpdate(3, 3);
    emitUpdate(3, 3);

    gate.resolve();
    await waitFor(() => calls >= 2);
    // Give any erroneous extra passes a chance to run, then confirm exactly one follow-up happened.
    await sleep(30);

    expect(calls).toBe(2);
  });

  it('keeps polling on the interval when no events arrive', async () => {
    setSourceTips(3);
    local.proposedNumber = BlockNumber(3);
    let calls = 0;
    source.getL2Tips.mockImplementation(() => {
      calls++;
      return Promise.resolve(makeTips(3));
    });

    const polled = new EventDrivenL2BlockStream(source, local, handler, undefined, {
      pollIntervalMS: 10,
      ignoreCheckpoints: true,
    });
    polled.start();
    try {
      await retryUntil(() => calls >= 3 || undefined, 'polls', 5, 0.01);
    } finally {
      await polled.stop();
    }

    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it('stops listening to source events once stopped', async () => {
    setSourceTips(3);
    local.proposedNumber = BlockNumber(3);
    wrapper.start();
    await waitFor(() => source.getL2Tips.mock.calls.length > 0);

    await wrapper.stop();
    expect(wrapper.isRunning()).toBe(false);

    source.getL2Tips.mockClear();
    emitUpdate(3, 6);
    await sleep(30);

    expect(source.getL2Tips).not.toHaveBeenCalled();
  });
});
