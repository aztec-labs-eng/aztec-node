import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { type OutboxWitness, RELAY_VAULT_ABI, type RelayDeployment, relayCoreToAbi } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { decodeFunctionData, numberToHex } from 'viem';

import type { CanonicalL1State, SimulatedCall, SimulatedTransaction } from './l1-state.js';
import { MessageWitnessFinder } from './message-witnesses.js';
import type { ExecutionHistory } from './request-reservations.js';
import type { DeferredBlock } from './request-store.js';
import type { RelayRequest } from './request.js';
import { SettlementTracker } from './settlement-tracker.js';
import { TestL2Chain } from './test/l2_chain.js';
import { makeCapturedRequest, makeExecutionPayload } from './test/requests.js';
import { makeSettledLog } from './test/vault_logs.js';

const MINUTE_S = 60;
const HOUR_S = 60 * MINUTE_S;

describe('SettlementTracker', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const { vault } = deployment;
  const payee = EthAddress.fromNumber(4);

  let dateProvider: ManualDateProvider;
  let requests: Map<string, RelayRequest>;
  let histories: Map<string, ExecutionHistory>;
  let chain: TestL2Chain;
  /** Roots in the Outbox, as the node sees them. */
  let roots: Fr[];
  let l1Block: bigint;
  /** Whether the L1 state of the relayer is of a block before the one with the last proof. */
  let isL1StateOld: boolean;
  /** Whether the vault settles anything now. */
  let isVaultOpen: boolean;
  /** Requests that the node or L1 had to look at. */
  let lookups: { l1: number; node: number };
  /** Requests in the last settlements of the vault. */
  let settledByOthers: Fr[];
  /** First L1 blocks from which the settlements were read. */
  let settledFrom: bigint[];
  /** L2 blocks of latency tips that the store has no room for. */
  let deferred: DeferredBlock[];
  let tracker: SettlementTracker;

  beforeEach(() => {
    dateProvider = new ManualDateProvider();
    requests = new Map();
    histories = new Map();
    roots = [];
    l1Block = 1n;
    isL1StateOld = false;
    isVaultOpen = true;
    settledByOthers = [];
    settledFrom = [];
    deferred = [];
    lookups = { l1: 0, node: 0 };
    chain = new TestL2Chain({ getRoots: () => Promise.resolve(roots) });
    const witnessFinder = new MessageWitnessFinder(chain);
    tracker = new SettlementTracker({
      tracker: {
        requests: {
          getAll: async function* () {
            yield* await Promise.resolve([...requests.values()]);
          },
          get: id => Promise.resolve(requests.get(id.toString())),
          getL2Tips: () => Promise.reject(new Error('Not needed without provers')),
          getCommittedProofs: () => Promise.resolve([]),
          getFinalTimestamp: () => Promise.resolve(0n),
          setTipProver: () => Promise.resolve(),
          getIncompleteBlocks: () => Promise.resolve([]),
          dismissBlock: () => Promise.resolve(),
          markTips: () => Promise.resolve(),
          get hasRoomForTips() {
            return deferred.length === 0;
          },
          setMissingBlock: () => Promise.resolve(),
          getDeferredBlocks: () => Promise.resolve(deferred),
          countDeferredBlocks: () => Promise.resolve({ available: deferred.length, missing: 0 }),
          forget: () => Promise.resolve(),
        },
        restoreTips: () => Promise.resolve([]),
      },
      reservations: { getHistories: () => histories },
      witnessFinder: {
        findPaymentWitness: (request, state) => {
          lookups.node++;
          return witnessFinder.findPaymentWitness(request, state);
        },
      },
      blockSource: chain,
      inFlight: { has: () => false },
      vault,
      dateProvider,
      log: createLogger('relayer:test:settlement-tracker'),
    });
    tracker.start([payee], []);
  });

  /** Adds an L2 block with a request that the relayer executed. */
  const addExecuted = (): RelayRequest => {
    const { request } = chain.addRequest(deployment, makeExecutionPayload(), {});
    return save(request);
  };

  /** Adds an L2 block with a transaction that has several of those. */
  const addManyExecuted = (count: number): RelayRequest[] => {
    const others = times(count - 1, () => makeCapturedRequest(deployment));
    const messages = others.map(({ messageHash }) => messageHash);
    const { request } = chain.addRequest(deployment, makeExecutionPayload(), {}, messages);
    const { txHash, inclusion } = request;
    return [
      save(request),
      ...others.map(({ id, core, messageHash }, i) =>
        save({ ...request, id, core, messageHash, txHash, inclusion: { ...inclusion!, messageIndexInTx: i + 1 } }),
      ),
    ];
  };

  /** Changes a request in the store. */
  const save = (request: RelayRequest): RelayRequest => {
    requests.set(request.id.toString(), request);
    tracker.onRequestsChanged({ updated: [request.id], removed: [] });
    return request;
  };

  /** Proves all the L2 blocks. */
  const prove = () => {
    roots = times(chain.length, i => roots[i] ?? Fr.ZERO);
    roots[chain.length - 1] = chain.getRoot();
    chain.provenBlock = chain.length;
  };

  const simulateCalls = (calls: SimulatedCall[]): Promise<SimulatedTransaction[]> => {
    lookups.l1 += calls.length;
    return Promise.resolve(
      calls.map(({ data }): SimulatedTransaction => {
        const call = decodeFunctionData({ abi: RELAY_VAULT_ABI, data });
        if (call.functionName !== 'settle' || !isVaultOpen) {
          return { status: 'failure', gasUsed: 1n, data: '0x', logs: [] };
        }
        const { salt } = call.args[0][0].request;
        const settled = [...requests.values()].find(({ core }) => relayCoreToAbi(core).salt === salt)!;
        const logs = [makeSettledLog(vault, settled.id, payee, 100n)];
        return { status: 'success', gasUsed: 100_000n, data: '0x', logs };
      }),
    );
  };

  const getState = () =>
    ({
      block: { number: l1Block, hash: numberToHex(l1Block, { size: 32 }) },
      ethPerFeeAsset: 10n ** 12n,
      getOutboxRoot: (_: unknown, count: number) => Promise.resolve((!isL1StateOld && roots[count - 1]) || Fr.ZERO),
      isConsumed: (_: OutboxWitness) => Promise.resolve(false),
      getSettledRequests: from => {
        settledFrom.push(from);
        return Promise.resolve(settledByOthers);
      },
      simulateCalls,
    }) as Partial<CanonicalL1State> as CanonicalL1State;

  /** Does a pass on the last L1 block, and returns the requests that can be settled then. */
  const update = async (): Promise<string[]> => {
    const state = getState();
    await tracker.update(state, () => Promise.resolve(state), new AbortController().signal);
    return tracker.getReady().map(({ id }) => id.toString());
  };

  /** Adds an L1 block, and does a pass on it. */
  const mine = () => {
    l1Block++;
    return update();
  };

  it.each([1, 10, 100])('settles once the L2 block is proven, after %s epochs without a proof', async epochs => {
    const { id } = addExecuted();
    for (let i = 0; i < epochs; i++) {
      expect(await mine()).toEqual([]);
      dateProvider.advanceTime(HOUR_S);
    }
    await mine();
    prove();
    expect(await mine()).toEqual([id.toString()]);
  });

  it('does not settle executions to make room for latency tips, since they do not take it', async () => {
    addExecuted();
    prove();
    expect(await mine()).toHaveLength(1);
    deferred = [{ blockNumber: BlockNumber(1), checkpoint: CheckpointNumber(1), prover: payee }];
    await expect(tracker.restoreDeferred(BlockNumber(1), new AbortController().signal)).resolves.toEqual({
      isAnyRead: false,
      left: 1,
      errors: [],
      toSettle: [],
    });
  });

  it('does not offer what others settled, however many at once', async () => {
    const all = times(30, () => addManyExecuted(4)).flat();
    prove();
    let ready: string[] = [];
    for (let i = 0; i < 3; i++) {
      ready = await mine();
    }
    expect(ready).toHaveLength(all.length);
    settledByOthers = all.slice(1).map(({ id }) => id);
    isVaultOpen = false;
    l1Block++;
    // One pass is not enough to check them all again.
    expect((await update()).filter(id => id !== all[0].id.toString())).toEqual([]);
  });

  it('does not look again at requests that wait for a proof, on any L1 block', async () => {
    const early = [addExecuted(), addExecuted()];
    await mine();
    prove();
    addExecuted();
    await mine();
    const before = { ...lookups };
    for (let i = 0; i < 100; i++) {
      expect(await mine()).toEqual(early.map(({ id }) => id.toString()));
      dateProvider.advanceTime(12);
    }
    expect(lookups).toEqual(before);
    expect(tracker.getOpen().count).toEqual(3);
  });

  it('waits for the proof of another L2 block if a reorg moves the request there', async () => {
    addExecuted();
    const request = addExecuted();
    expect(await mine()).toEqual([]);

    chain.prune(0);
    requests.clear();
    save({ ...request, inclusion: undefined });
    expect(await mine()).toEqual([]);
    prove();
    expect(await mine()).toEqual([]);

    const { l2BlockHash } = chain.addTx([request.messageHash], request.txHash);
    const block = { blockNumber: BlockNumber(1), blockHash: l2BlockHash.toString() };
    save({ ...request, inclusion: { ...request.inclusion!, ...block, checkpointNumber: CheckpointNumber(1) } });
    expect(await mine()).toEqual([]);
    prove();
    expect(await mine()).toEqual([request.id.toString()]);
  });

  it('waits for another proof if an L1 reorg undoes the first', async () => {
    const { id } = addExecuted();
    prove();
    expect(await mine()).toEqual([id.toString()]);

    roots = [];
    chain.provenBlock = 0;
    const state = getState();
    expect(await tracker.refresh(tracker.getReady(), state, () => Promise.resolve(state))).toEqual([]);
    expect(await mine()).toEqual([]);
    dateProvider.advanceTime(HOUR_S);
    expect(await mine()).toEqual([]);
    prove();
    expect(await mine()).toEqual([id.toString()]);
  });

  it('notices on the next L1 block that someone else settled a request', async () => {
    const { id } = addExecuted();
    prove();
    expect(await mine()).toEqual([id.toString()]);
    isVaultOpen = false;
    settledByOthers = [id];
    expect(await mine()).toEqual([]);
  });

  it('checks the requests again after a long time without L1, instead of reading the settlements of all of it', async () => {
    const { id } = addExecuted();
    prove();
    expect(await mine()).toEqual([id.toString()]);
    isVaultOpen = false;
    settledFrom = [];
    l1Block += 100_000n;
    expect(await update()).toEqual([]);
    // Many RPCs refuse to look for events in so many blocks.
    expect(settledFrom.every(from => l1Block - from < 1_000n)).toBe(true);
  });

  it('settles on the next L1 block if the node saw the proof before the relayer did', async () => {
    const { id } = addExecuted();
    await mine();
    prove();
    isL1StateOld = true;
    expect(await mine()).toEqual([]);
    // There can be several passes on the same L1 block, such as when another request changes.
    const { node } = lookups;
    dateProvider.advanceTime(4);
    expect(await update()).toEqual([]);
    dateProvider.advanceTime(4);
    expect(await update()).toEqual([]);
    expect(lookups.node).toEqual(node);
    isL1StateOld = false;
    expect(await mine()).toEqual([id.toString()]);
  });

  it('settles once the block is proven if the execution became final before', async () => {
    const { id } = addExecuted();
    histories.set(id.toString(), { attempts: 1, publicAttempts: 1, isPending: true, wasMined: false });
    await mine();
    const before = { ...lookups };
    dateProvider.advanceTime(HOUR_S);
    expect(await mine()).toEqual([]);
    histories.clear();
    expect(await mine()).toEqual([]);
    expect(lookups).toEqual(before);
    prove();
    expect(await mine()).toEqual([id.toString()]);
  });

  it.each<[string, (isFixed: boolean) => void]>([
    ['the vault refuses a request', isFixed => (isVaultOpen = isFixed)],
    ['there is no root for a block that the node says is proven', isFixed => (isL1StateOld = !isFixed)],
  ])('waits longer after each try while %s', async (_, setFixed) => {
    const { id } = addExecuted();
    await mine();
    prove();
    setFixed(false);
    const tries: number[] = [];
    for (let minute = 0; minute < 48 * 60; minute++) {
      const { node } = lookups;
      expect(await mine()).toEqual([]);
      if (lookups.node > node) {
        tries.push(minute);
      }
      dateProvider.advanceTime(MINUTE_S);
    }
    const waits = tries.slice(1).map((minute, i) => minute - tries[i]);
    expect(waits).toEqual([...waits].sort((a, b) => a - b));
    expect(waits.at(-1)).toBeGreaterThan(HOUR_S / MINUTE_S);

    // It is not left out for good.
    setFixed(true);
    dateProvider.advanceTime(24 * HOUR_S);
    expect(await mine()).toEqual([id.toString()]);
  });
});
