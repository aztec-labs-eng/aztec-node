import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { RelayDeployment, RelayTerms } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { RelayerConfigError } from './config.js';
import type { PendingRelayRequest } from './request.js';
import { makeExecutionPolicy } from './test/policy.js';
import { makeIncludedRequest } from './test/requests.js';
import { type L1View, type WorkItem, WorkQueue } from './work-queue.js';
import { resolveRelayWorkerConfig } from './worker-config.js';

const NOW = 1_800_000_000;
const HOUR = 3600;

describe('WorkQueue', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 31337,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.random(),
  };

  const waitingApp = AztecAddress.fromNumberUnsafe(9);

  let queue: WorkQueue;
  let l1: L1View;
  let nowMs: number;
  let provenBlock: number;

  beforeEach(() => {
    queue = new WorkQueue(
      { monitoringWindowS: 24 * HOUR, initialRetryDelayMs: 1000, maxRetryDelayMs: 60_000 },
      makeExecutionPolicy({ timingByApp: new Map([[waitingApp.toString(), 'l1-checkpoint']]) }),
    );
    l1 = { blockNumber: 100n, nextTimestamp: BigInt(NOW), nextBaseFee: 100n };
    nowMs = NOW * 1000;
    provenBlock = 0;
  });

  const makeRequest = (terms: Partial<RelayTerms> = {}, blockNumber = 1) =>
    makeIncludedRequest(deployment, {
      terms: { deadline: BigInt(NOW + 12 * HOUR), relayTip: 10n, ...terms },
      blockNumber,
      timestamp: BigInt(NOW),
    });

  const add = (terms?: Partial<RelayTerms>, blockNumber?: number) => {
    const request = makeRequest(terms, blockNumber);
    queue.put(request);
    return request;
  };

  const getL2View = (checkpointedBlock = 0) => ({
    nowMs,
    provenBlock: BlockNumber(provenBlock),
    checkpointedBlock: BlockNumber(checkpointedBlock),
  });
  const getDue = () => queue.getDue(queue.getReady(getL2View()), l1);
  const getDueIds = () => getDue().map(({ id }) => id);
  const take = (limit: number): WorkItem[] => [...queue.take(getDue(), limit)];
  const takeIds = (limit: number) => take(limit).map(({ id }) => id.toString());

  /** Returns after how many L1 blocks the request is due again, without trying it before that. */
  const countBlocks = () => {
    const { blockNumber } = l1;
    while (getDue().length === 0) {
      l1.blockNumber++;
    }
    return Number(l1.blockNumber - blockNumber);
  };

  it('goes soon to a request with new arguments, however many others there are', () => {
    times(100, () => add({ relayTip: 1000n, deadline: BigInt(NOW + HOUR) }));
    const { id } = add();
    // It is last in all the orders.
    const item = take(101).at(-1)!;
    expect(item.id).toEqual(id);
    queue.waitForLookup(item);
    expect(getDue()).not.toContain(item);
    queue.endLookup(item);
    expect(takeIds(5)).toContain(id.toString());
  });

  it('does not keep others with new arguments waiting for one that failed with them', () => {
    const ids = [add().id, add().id].map(String);
    const [first, second] = take(2);
    [first, second].forEach(item => queue.waitForLookup(item));
    queue.endLookup(first);
    queue.waitForL1Block(take(1)[0], l1.blockNumber);
    l1.blockNumber++;
    times(100, () => add());
    queue.endLookup(second);
    expect(takeIds(5)).toEqual(expect.arrayContaining(ids));
  });

  it('waits after an error for as long as it is told, if that is longer', () => {
    add();
    const [item] = take(1);
    queue.waitAfterError(item, nowMs, 5000);
    nowMs += 4999;
    expect(getDue()).toEqual([]);
    nowMs++;
    expect(getDue()).toEqual([item]);
  });

  it('tries again a request that was too expensive as soon as the base fee is lower', () => {
    add();
    const [item] = take(1);
    times(5, () => queue.waitForL1Block(item, l1.blockNumber, { maxBaseFee: 99n }));

    l1 = { ...l1, blockNumber: 101n };
    expect(getDue()).toEqual([]);
    l1 = { ...l1, nextBaseFee: 99n };
    expect(getDue()).toEqual([item]);
    l1 = { ...l1, blockNumber: 105n, nextBaseFee: 200n };
    expect(getDue()).toEqual([item]);
  });

  it('takes turns between the highest tip, the earliest deadline and the longest wait', () => {
    const oldest = add();
    times(5, () => add());
    const urgent = add({ deadline: BigInt(NOW + HOUR) });
    const generous = add({ relayTip: 500n });
    expect(takeIds(3)).toEqual([generous, urgent, oldest].map(({ id }) => id.toString()));
  });

  it('goes on with the next order in the next poll, even if it takes one request each time', () => {
    const oldest = add();
    times(20, () => add({ relayTip: 900n, deadline: BigInt(NOW + HOUR) }));
    const taken = times(3, () => takeIds(1)[0]);
    expect(taken).toContain(oldest.id.toString());
  });

  it('gives most turns to requests that never failed, and some to the others', () => {
    times(20, () => add({ relayTip: 900n }));
    for (const item of take(20)) {
      queue.waitForL1Block(item, l1.blockNumber);
    }
    l1.blockNumber++;
    times(20, () => add());
    const failures = take(8).filter(({ tries }) => tries > 0);
    expect(failures).toHaveLength(2);
  });

  it('takes each request once, and all of them if there is room', () => {
    times(10, i => add({ relayTip: BigInt(i) }));
    const ids = takeIds(50);
    expect(ids).toHaveLength(10);
    expect(new Set(ids).size).toEqual(10);
  });

  it('waits one more L1 block after each failure, and starts over with another inclusion', () => {
    const request = add();
    const waits = times(4, () => {
      queue.waitForL1Block(take(1)[0], l1.blockNumber);
      return countBlocks();
    });
    expect(waits).toEqual([1, 2, 3, 4]);

    queue.waitForL1Block(take(1)[0], l1.blockNumber);
    queue.put(request);
    expect(getDue()).toEqual([]);
    queue.put({ ...request, txHash: TxHash.random() });
    expect(getDue()).toHaveLength(1);
    queue.waitForL1Block(take(1)[0], l1.blockNumber);
    expect(countBlocks()).toEqual(1);
  });

  it('waits until the end of each window that an endpoint accepted, and no longer however many there are', () => {
    add();
    const waits = times(4, () => {
      queue.waitForEndOfWindow(take(1)[0], l1.blockNumber + 3n);
      return countBlocks();
    });
    expect(waits).toEqual([3, 3, 3, 3]);
    queue.waitForL1Block(take(1)[0], l1.blockNumber);
    expect(countBlocks()).toEqual(1);
  });

  it('gives turns to the others while requests with higher tips miss their blocks', () => {
    const missed = times(3, () => add({ relayTip: 1000n }));
    for (const item of take(3)) {
      queue.waitForEndOfWindow(item, l1.blockNumber);
    }
    const other = add({ relayTip: 1n });
    expect(getDueIds()).toEqual([...missed, other].map(({ id }) => id));
    expect(takeIds(2)).toContain(other.id.toString());
  });

  it('forgives a request that was unlucky, but only once', () => {
    add();
    const waits = times(3, () => {
      queue.waitForL1Block(take(1)[0], l1.blockNumber, { isUnlucky: true });
      return countBlocks();
    });
    expect(waits).toEqual([1, 1, 2]);
  });

  it('remembers the tries of a request from before a restart', () => {
    queue.put(makeRequest(), 5);
    queue.waitForL1Block(take(1)[0], l1.blockNumber);
    expect(countBlocks()).toEqual(6);
  });

  it('waits twice as long after each error, up to a limit, and starts over once there is an answer', () => {
    add();
    const getWait = () => {
      queue.waitAfterError(take(1)[0], nowMs);
      const start = nowMs;
      while (getDue().length === 0) {
        nowMs += 1000;
      }
      return (nowMs - start) / 1000;
    };
    expect(times(8, getWait)).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    queue.waitForL1Block(take(1)[0], l1.blockNumber);
    countBlocks();
    expect(getWait()).toEqual(1);
  });

  it('waits for the proof of a block, or for a prune', () => {
    add({}, 5);
    queue.waitForProof(take(1)[0], BlockNumber(5));
    provenBlock = 4;
    expect(getDue()).toEqual([]);
    provenBlock = 5;
    expect(getDue()).toHaveLength(1);

    queue.waitForProof(take(1)[0], BlockNumber(9));
    expect(getDue()).toEqual([]);
    queue.recheckProofs();
    expect(getDue()).toHaveLength(1);
  });

  it('only holds back the requests of the apps that wait for a checkpoint', () => {
    const addFrom = (app: AztecAddress, blockNumber: number) => {
      const terms = { deadline: BigInt(NOW + HOUR) };
      const request = makeIncludedRequest(deployment, { terms, app, blockNumber, timestamp: BigInt(NOW) });
      queue.put(request);
      return request.id;
    };
    const waiting = [addFrom(waitingApp, 1), addFrom(waitingApp, 2)];
    const other = addFrom(AztecAddress.fromNumberUnsafe(8), 2);
    const getIds = (items: WorkItem[]) => items.map(({ id }) => id);
    expect(getIds(queue.getReady(getL2View()))).toEqual([other]);
    expect(getIds(queue.getReady(getL2View(1)))).toEqual([waiting[0], other]);
    expect(queue.getWaitingForProof(getL2View(1))).toEqual([]);
    expect(getIds(queue.getWaitingForProof(getL2View(1), { withNextCheckpoint: true }))).toEqual([waiting[1]]);
    expect(getIds(queue.getReady(getL2View(2)))).toEqual([...waiting, other]);
  });

  it('stops at the deadline or at the end of the window, and goes on if an L1 reorg takes the time back', () => {
    const [short, long] = [add({ deadline: BigInt(NOW + HOUR) }), add({ deadline: BigInt(NOW + 72 * HOUR) })];
    l1.nextTimestamp = BigInt(NOW + HOUR);
    expect(getDue()).toHaveLength(2);
    l1.nextTimestamp += 12n;
    expect(getDue().map(({ id }) => id)).toEqual([long.id]);
    l1.nextTimestamp -= 12n;
    expect(getDue().map(({ id }) => id)).toEqual([short.id, long.id]);

    l1.nextTimestamp = BigInt(NOW + 24 * HOUR + 1);
    expect(getDue()).toEqual([]);
  });

  describe('with requests in the mempool', () => {
    const makePending = (): PendingRelayRequest => {
      const { inclusion, ...request } = makeRequest();
      return { ...request, anchorTimestamp: inclusion.blockTimestamp };
    };
    const setPending = (...requests: PendingRelayRequest[]) => queue.setPending(requests, () => undefined);

    it('has the ones that are there now', () => {
      const [first, second] = [makePending(), makePending()];
      setPending(first, second);
      expect(getDue()).toHaveLength(2);
      setPending(second);
      expect(getDueIds()).toEqual([second.id]);
      queue.deleteIncluded(second.id);
      expect(getDueIds()).toEqual([second.id]);
    });

    it('goes on with the block once there is one, and does not go back by itself', () => {
      const included = { ...makeRequest(), anchorTimestamp: BigInt(NOW) };
      const { inclusion: _, ...pending } = included;
      setPending(pending);
      queue.put(included);
      setPending(pending);
      setPending();
      expect(getDueIds()).toEqual([included.id]);
      queue.deleteIncluded(included.id);
      expect(getDue()).toEqual([]);
    });

    it('does not try again one that was given up, until a block has it', () => {
      const included = { ...makeRequest(), anchorTimestamp: BigInt(NOW) };
      const { inclusion: _, ...pending } = included;
      setPending(pending);
      queue.stop(take(1)[0]);
      setPending(pending);
      expect(getDue()).toEqual([]);
      queue.put(included);
      expect(getDueIds()).toEqual([included.id]);
    });
  });

  it('counts the window from the block that the transaction was built on, if it is known', () => {
    queue.put({ ...makeRequest(), anchorTimestamp: BigInt(NOW - 24 * HOUR - 1) });
    expect(getDue()).toEqual([]);
  });
});

describe('resolveRelayWorkerConfig', () => {
  it.each([
    { monitoringWindowS: 0 },
    { monitoringWindowS: 30 * 24 * HOUR },
    { initialRetryDelayMs: 0 },
    { initialRetryDelayMs: 5000, maxRetryDelayMs: 1000 },
    { maxRetryDelayMs: Infinity },
    { maxWorkPerL1Block: 0 },
    { maxWorkPerL1Block: NaN },
  ])('rejects %j', config => {
    expect(() => resolveRelayWorkerConfig(config)).toThrow(RelayerConfigError);
  });
});
