import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { sleep } from '@aztec-labs/foundation/sleep';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { RelayDeployment, RelayTerms } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { AllowedApps } from './allowed-apps.js';
import { LatencyTips } from './latency-tips.js';
import type { RelayRequest } from './request.js';
import { makeExecutionPayload, makeIncludedRequest, makeRelayCore } from './test/requests.js';

const NOW_S = 1_000_000;

describe('LatencyTips', () => {
  const app = AztecAddress.fromNumberUnsafe(50);
  const deployment: RelayDeployment = {
    l1ChainId: 31337,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(3),
    vault: EthAddress.random(),
  };
  let dateProvider: ManualDateProvider;
  let store: Map<string, RelayRequest>;
  let isBroken: boolean;
  let reading: Promise<void>;
  let create: (allowedApps: AllowedApps) => LatencyTips;
  let tips: LatencyTips;

  beforeEach(() => {
    dateProvider = new ManualDateProvider(NOW_S * 1000);
    store = new Map();
    isBroken = false;
    reading = Promise.resolve();
    const requests = {
      getAll: async function* () {
        yield* await Promise.resolve([...store.values()]);
      },
      get: async (id: Fr) => {
        await reading;
        if (isBroken) {
          throw new Error('Closed');
        }
        return store.get(id.toString());
      },
    };
    create = allowedApps =>
      new LatencyTips({ tracker: { requests }, executionAuthorityIds: [0, 1], allowedApps, dateProvider });
    tips = create(AllowedApps.ALL);
  });

  const put = (kind: 'execution' | 'proof-only', checkpoint: number | undefined, terms: Partial<RelayTerms> = {}) => {
    const included = makeIncludedRequest(deployment, { blockNumber: checkpoint });
    const request: RelayRequest = {
      ...included,
      core: makeRelayCore(kind === 'execution' ? makeExecutionPayload() : undefined, {
        latencyTip: 5n,
        latencyDeadline: BigInt(NOW_S + 100),
        ...terms,
      }),
      inclusion: checkpoint === undefined ? undefined : included.inclusion,
    };
    store.set(request.id.toString(), request);
    return request;
  };
  const update = async () => {
    await tips.update(new AbortController().signal);
    return tips.getOpen(BigInt(NOW_S)).map(({ checkpoint, amount }) => [checkpoint, amount]);
  };

  it('has the tips of the requests in the chain, until their deadline', async () => {
    put('proof-only', 3);
    put('execution', 4, { latencyTip: 7n });
    put('execution', 5, { latencyTip: 0n });
    put('proof-only', undefined);
    expect(await update()).toEqual([
      [3, 5n],
      [4, 7n],
    ]);
    expect(tips.getOpen(BigInt(NOW_S + 100))).toHaveLength(2);
    expect(tips.getOpen(BigInt(NOW_S + 101))).toEqual([]);
    expect(tips.getOpen(BigInt(NOW_S))).toHaveLength(2);
    dateProvider.setTime((NOW_S + 101) * 1000);
    expect(tips.getOpen(BigInt(NOW_S + 101))).toEqual([]);
  });

  it('tells which requests the relayer may have executed, which the ones for a proof never are', async () => {
    for (const [kind, checkpoint] of [['proof-only', 3] as const, ['execution', 4] as const]) {
      const request = put(kind, checkpoint, { relayTip: 9n, deadline: 77n });
      store.set(request.id.toString(), { ...request, attempted: true });
    }
    put('execution', 5);
    await update();
    expect(tips.getOpen(BigInt(NOW_S)).map(({ execution }) => execution)).toEqual([
      undefined,
      { executionAuthorityId: 0, relayTip: 9n, deadline: 77n },
      undefined,
    ]);
  });

  it('ignores the requests that wait for another executor', async () => {
    put('execution', 3, { executionAuthorityId: 1 });
    put('execution', 3, { executionAuthorityId: 9 });
    put('proof-only', 4, { executionAuthorityId: 9 });
    expect(await update()).toEqual([[4, 5n]]);
  });

  it('only counts the tips of the apps of the operator, whether they pay for a call or only for a proof', async () => {
    tips = create(AllowedApps.fromSetting('PROVER_LATENCY_TIPS_ALLOWED_APPS', [app]));
    const others = [put('proof-only', 1), put('execution', 2)];
    for (const [kind, checkpoint] of [['proof-only', 3] as const, ['execution', 4] as const]) {
      const request = put(kind, checkpoint);
      store.set(request.id.toString(), { ...request, core: { ...request.core, app } });
    }
    const expected = [
      [3, 5n],
      [4, 5n],
    ];
    expect(await update()).toEqual(expected);
    tips.onRequestsChanged({ updated: others.map(({ id }) => id), removed: [] });
    expect(await update()).toEqual(expected);
  });

  it('waits for an update that is still reading a change', async () => {
    const removed = put('proof-only', 3);
    await update();
    store.delete(removed.id.toString());
    tips.onRequestsChanged({ updated: [], removed: [removed.id] });
    const { promise, resolve } = promiseWithResolvers<void>();
    reading = promise;
    const updates = [update(), update()];
    await sleep(10);
    resolve();
    expect(await Promise.all(updates)).toEqual([[], []]);
  });

  it('follows the changes of the store, also after it fails', async () => {
    const [moved, removed] = [put('proof-only', 3), put('proof-only', 4)];
    await update();
    const version = tips.getVersion();
    store.set(moved.id.toString(), {
      ...moved,
      inclusion: { ...moved.inclusion!, checkpointNumber: CheckpointNumber(6) },
    });
    store.delete(removed.id.toString());
    tips.onRequestsChanged({ updated: [moved.id], removed: [removed.id] });
    isBroken = true;
    await expect(update()).rejects.toThrow('Closed');
    expect(tips.getVersion()).toBe(version);
    isBroken = false;
    expect(await update()).toEqual([[6, 5n]]);
    expect(tips.getVersion()).not.toBe(version);
  });

  it('is the same after a change to a request that makes no difference to its tip', async () => {
    const request = put('proof-only', 3);
    await update();
    const version = tips.getVersion();
    store.set(request.id.toString(), { ...request, isTipSelected: true });
    tips.onRequestsChanged({ updated: [request.id], removed: [] });
    await update();
    expect(tips.getVersion()).toBe(version);
  });
});
