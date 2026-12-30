import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import {
  type ExecutionPayload,
  type RelayDeployment,
  RelayFlag,
  type RelayTerms,
  computeRelayRequestId,
  encodeExecutionPayload,
} from '@aztec-labs/relay-lib';
import { type TestDebitCall, makeRelayTx } from '@aztec-labs/relay-lib/test';
import { RevertCode } from '@aztec-labs/stdlib/avm';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHeader, type Tx, type TxEffect, TxHash } from '@aztec-labs/stdlib/tx';

import { AllowedApps } from './allowed-apps.js';
import { PendingRequests, type PendingRequestsDeps, type PendingTxSource } from './pending-requests.js';
import { makeExecutionPolicy } from './test/policy.js';
import { makeExecutionPayload, makeRelayCore } from './test/requests.js';

describe('PendingRequests', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const SLOT_S = 72;

  let dateProvider: ManualDateProvider;
  let pool: Map<string, { tx: Tx; effects: TxEffect; status: 'pending' | 'mined' }>;
  let lastBlock: string;
  let loads: number;
  /** Hashes of the transactions that were simulated, in order. */
  let simulated: string[];
  let simulate: PendingTxSource['simulate'];
  let canExecuteNew: boolean;
  let pending: PendingRequests;

  beforeEach(async () => {
    dateProvider = new ManualDateProvider();
    dateProvider.setTime(1_000_000);
    pool = new Map();
    lastBlock = Fr.random().toString();
    loads = 0;
    simulated = [];
    simulate = tx => Promise.resolve({ revertReason: undefined, txEffect: pool.get(tx.txHash.toString())!.effects });
    canExecuteNew = true;
    pending = await start();
  });

  afterEach(() => pending.stop());

  const start = async (overrides: Partial<PendingRequestsDeps> = {}, source: Partial<PendingTxSource> = {}) => {
    await pending?.stop();
    pending = new PendingRequests({
      txSource: {
        getPendingTxHashes: () =>
          Promise.resolve([...pool.values()].filter(({ status }) => status === 'pending').map(({ tx }) => tx.txHash)),
        getTxStatus: hash => Promise.resolve(pool.get(hash.toString())?.status),
        getTxByHashFromPool: hash => {
          loads++;
          return Promise.resolve(pool.get(hash.toString())?.tx);
        },
        simulate: tx => {
          simulated.push(tx.txHash.toString());
          return simulate(tx);
        },
        getSlotNow: () => Math.floor(dateProvider.now() / 1000 / SLOT_S),
        ...source,
      },
      blockSource: {
        getL2Tips: () =>
          Promise.resolve({ proposed: { hash: lastBlock } }) as ReturnType<
            PendingRequestsDeps['blockSource']['getL2Tips']
          >,
      },
      executionAuthorityIds: [0],
      policy: makeExecutionPolicy({ timing: 'mempool' }),
      canExecuteNew: () => canExecuteNew,
      isWorthIt: () => Promise.resolve(true),
      dateProvider,
      log: createLogger('relayer:test:pending-requests'),
      pollIntervalMs: 3_600_000,
      ...overrides,
    });
    await pending.start(deployment);
    return pending;
  };

  const makeCall = (terms: Partial<RelayTerms> = {}, payload = makeExecutionPayload()): TestDebitCall => ({
    core: makeRelayCore(payload, terms),
    payloadFields: encodeExecutionPayload(payload),
  });

  /** Adds a transaction to the mempool, and returns its hash and the ID of its first request. */
  const addTx = async (
    calls: TestDebitCall[] = [makeCall()],
    effects?: Partial<Pick<TxEffect, 'revertCode' | 'publicLogs' | 'l2ToL1Msgs'>>,
  ) => {
    const anchorBlockHeader = BlockHeader.random({ timestamp: 900n });
    const made = await makeRelayTx(deployment, calls, { anchorBlockHeader, ...effects });
    pool.set(made.tx.txHash.toString(), { ...made, status: 'pending' });
    return {
      txHash: made.tx.txHash,
      id: calls.length > 0 ? computeRelayRequestId(calls[0].core, deployment) : Fr.ZERO,
    };
  };

  const getIds = () => pending.getRequests().map(({ request }) => request.id);
  const addBlock = () => (lastBlock = Fr.random().toString());
  const nextSlot = () => dateProvider.advanceTime(SLOT_S);

  it('finds the requests of a transaction that would leave them in a block', async () => {
    const { id, txHash } = await addTx();
    await pending.sync();
    expect(getIds()).toEqual([id]);
    expect(pending.getRequest(id, txHash)).toMatchObject({ request: { id, txHash, anchorTimestamp: 900n } });
    expect(pending.getRequest(id, TxHash.random())).toBeUndefined();
    await pending.confirm(id, txHash);
  });

  it('only reads and simulates each transaction once while nothing changes', async () => {
    await addTx();
    await addTx([]);
    await pending.sync();
    const loadsBefore = loads;
    addBlock();
    nextSlot();
    await pending.sync();
    expect(loads).toEqual(loadsBefore);
    expect(simulated).toHaveLength(1);
  });

  it('does not simulate what this relayer would not execute before a block', async () => {
    const flags = (flags: number, more: Partial<ExecutionPayload> = {}) =>
      makeCall({}, { ...makeExecutionPayload(), flags, ...more });
    await addTx([]);
    await addTx([makeCall({ executionAuthorityId: 1 })]);
    await addTx([makeCall({ deadline: 999n })]);
    await addTx([flags(RelayFlag.REQUIRE_PROVEN)]);
    await addTx([flags(RelayFlag.WITNESSES, { messages: [{ hash: sha256ToField([Fr.random()]) }] })]);
    await addTx([flags(RelayFlag.RESOLVED_ARGS)]);
    await addTx([{ core: makeRelayCore(undefined) }]);
    await addTx([{ ...makeCall(), msgSender: AztecAddress.fromNumberUnsafe(9) }]);
    await addTx([{ ...makeCall(), contract: AztecAddress.fromNumberUnsafe(9) }]);
    await addTx([{ ...makeCall(), payloadFields: encodeExecutionPayload(makeExecutionPayload(64)) }]);
    await pending.sync();
    expect(simulated).toEqual([]);

    await start({ isWorthIt: () => Promise.resolve(false) });
    await addTx();
    await pending.sync();
    expect(simulated).toEqual([]);
  });

  it('leaves out the requests of apps that the operator does not allow, before it looks at what they pay', async () => {
    const [listed, other] = [50, 51].map(AztecAddress.fromNumberUnsafe);
    const ofApp = (app: AztecAddress, relayTip = 200n) => {
      const call = makeCall({ relayTip });
      return { ...call, core: { ...call.core, app } };
    };
    const priced: AztecAddress[] = [];
    await start({
      policy: makeExecutionPolicy({
        apps: AllowedApps.fromSetting('RELAYER_ALLOWED_APPS', [listed]),
        timing: 'mempool',
      }),
      isWorthIt: ({ app }) => {
        priced.push(app);
        return Promise.resolve(true);
      },
    });
    await addTx([ofApp(other, 10n ** 6n)]);
    await pending.sync();
    expect([simulated, priced]).toEqual([[], []]);

    const mixed = [ofApp(other), ofApp(listed)];
    const { txHash } = await addTx(mixed);
    await pending.sync();
    expect(priced).toEqual([listed]);
    expect(getIds()).toEqual([computeRelayRequestId(mixed[1].core, deployment)]);
    await expect(pending.confirm(computeRelayRequestId(mixed[0].core, deployment), txHash)).rejects.toMatchObject({
      code: 'stale',
    });
  });

  it('leaves out the requests of apps that wait for a block, before it simulates them', async () => {
    const [early, waiting] = [50, 51].map(AztecAddress.fromNumberUnsafe);
    const ofApp = (app: AztecAddress) => {
      const call = makeCall();
      return { ...call, core: { ...call.core, app } };
    };
    await start({ policy: makeExecutionPolicy({ timingByApp: new Map([[early.toString(), 'mempool']]) }) });
    await addTx([ofApp(waiting)]);
    await pending.sync();
    expect(simulated).toEqual([]);

    const mixed = [ofApp(waiting), ofApp(early)];
    const { txHash } = await addTx(mixed);
    await pending.sync();
    expect(simulated).toEqual([txHash.toString()]);
    expect(getIds()).toEqual([computeRelayRequestId(mixed[1].core, deployment)]);
  });

  it('does not simulate anything while the relayer can risk nothing', async () => {
    canExecuteNew = false;
    const { id } = await addTx();
    await pending.sync();
    expect([loads, simulated]).toEqual([0, []]);
    canExecuteNew = true;
    await pending.sync();
    expect(getIds()).toEqual([id]);
  });

  it.each([
    ['reverts', { revertCode: RevertCode.REVERTED }],
    ['has no event of the ledger', { publicLogs: [] }],
    ['has no message to the vault', { l2ToL1Msgs: [] }],
    ['has a message with another ID', { l2ToL1Msgs: [new Fr(1)] }],
  ])('ignores a transaction that %s in the simulation', async (_, effects) => {
    const { id, txHash } = await addTx([makeCall()], effects);
    await pending.sync();
    expect(simulated).toHaveLength(1);
    expect(getIds()).toEqual([]);
    await expect(pending.confirm(id, txHash)).rejects.toMatchObject({ code: 'stale' });
  });

  it('ignores a request that the transaction issues with other terms', async () => {
    const call = makeCall();
    const { id, txHash } = await addTx([call]);
    const { effects } = await makeRelayTx(deployment, [{ ...call, core: { ...call.core, salt: Fr.random() } }]);
    simulate = () => Promise.resolve({ revertReason: undefined, txEffect: effects });
    await pending.sync();
    expect(getIds()).toEqual([]);
    expect(pending.getRequest(id, txHash)).toBeUndefined();
  });

  it('keeps the first matching debit call when a transaction repeats a request ID', async () => {
    const invalidFirst = makeCall();
    await addTx([{ ...invalidFirst, payloadFields: encodeExecutionPayload(makeExecutionPayload(64)) }, invalidFirst]);
    const validFirst = makeCall();
    const { id } = await addTx([validFirst, validFirst]);
    await pending.sync();
    expect(getIds()).toEqual([id]);
  });

  describe('confirming right before paying', () => {
    let id: Fr;
    let txHash: TxHash;

    beforeEach(async () => {
      ({ id, txHash } = await addTx());
      await pending.sync();
      simulated = [];
    });

    it('simulates again only if there is another L2 block or some time has passed', async () => {
      await pending.confirm(id, txHash);
      expect(simulated).toHaveLength(0);
      addBlock();
      await pending.confirm(id, txHash);
      expect(simulated).toHaveLength(1);
      dateProvider.advanceTime(30);
      await pending.confirm(id, txHash);
      expect(simulated).toHaveLength(2);
    });

    it('rejects a transaction that was dropped or mined, even if the last look at the mempool had it', async () => {
      pool.get(txHash.toString())!.status = 'mined';
      await expect(pending.confirm(id, txHash)).rejects.toMatchObject({ code: 'stale' });
      pool.delete(txHash.toString());
      await expect(pending.confirm(id, txHash)).rejects.toMatchObject({ code: 'stale' });
      await pending.sync();
      expect(getIds()).toEqual([]);
      await expect(pending.confirm(id, txHash)).rejects.toMatchObject({ code: 'stale' });
    });

    it('rejects a transaction that a new block made invalid', async () => {
      addBlock();
      simulate = () => Promise.reject(new Error('Duplicate nullifier'));
      await expect(pending.confirm(id, txHash)).rejects.toMatchObject({ code: 'unavailable' });
      expect(getIds()).toEqual([]);
    });

    it('rejects a transaction that a new block made revert, for good', async () => {
      addBlock();
      const effects = pool.get(txHash.toString())!.effects;
      const reverted = await makeRelayTx(deployment, [], { revertCode: RevertCode.REVERTED });
      simulate = () => Promise.resolve({ revertReason: undefined, txEffect: reverted.effects });
      await expect(pending.confirm(id, txHash)).rejects.toMatchObject({ code: 'invalid-request', retry: 'never' });
      simulate = () => Promise.resolve({ revertReason: undefined, txEffect: effects });
      await pending.sync();
      expect(getIds()).toEqual([]);
    });

    it('rejects if a block arrives in the middle, although the pool has not seen it', async () => {
      addBlock();
      const { effects } = pool.get(txHash.toString())!;
      simulate = () => {
        addBlock();
        return Promise.resolve({ revertReason: undefined, txEffect: effects });
      };
      await expect(pending.confirm(id, txHash)).rejects.toMatchObject({ code: 'stale' });
      simulate = () => Promise.resolve({ revertReason: undefined, txEffect: effects });
      await pending.confirm(id, txHash);
    });

    it('finds the transaction again if a reorg takes it back to the mempool', async () => {
      pool.get(txHash.toString())!.status = 'mined';
      await pending.sync();
      expect(getIds()).toEqual([]);
      pool.get(txHash.toString())!.status = 'pending';
      await pending.sync();
      expect(getIds()).toEqual([id]);
    });
  });

  describe('with a mempool full of requests', () => {
    it('limits the simulations in each slot, and keeps some for what is about to be paid', async () => {
      const txs = await timesAsync(30, () => addTx());
      await pending.sync();
      await pending.sync();
      expect(simulated).toHaveLength(12);

      addBlock();
      const [ready] = pending.getRequests();
      const confirmations = await Promise.allSettled(
        times(10, () => {
          addBlock();
          return pending.confirm(ready.request.id, ready.request.txHash);
        }),
      );
      expect(simulated).toHaveLength(16);
      expect(confirmations.filter(({ status }) => status === 'rejected').length).toBeGreaterThanOrEqual(6);

      nextSlot();
      await pending.sync();
      expect(simulated).toHaveLength(28);
      expect(txs).toHaveLength(30);
    });

    it('remembers those with the highest tips, but a flood of them cannot keep an earlier one waiting', async () => {
      const early = await addTx([makeCall({ relayTip: 100n })]);
      const lowest = await addTx([makeCall({ relayTip: 1n })]);
      for (let i = 0; i < 63; i++) {
        await addTx([makeCall({ relayTip: 1000n })]);
      }
      await pending.sync();
      expect(simulated).toContain(early.txHash.toString());
      for (let i = 0; i < 6; i++) {
        nextSlot();
        await pending.sync();
      }
      expect(simulated).toHaveLength(64);
      expect(simulated).not.toContain(lowest.txHash.toString());
    });

    it('limits the transactions that it reads in each slot', async () => {
      const hashes = times(5000, () => TxHash.random());
      await start({}, { getPendingTxHashes: () => Promise.resolve(hashes) });
      const syncAll = async () => {
        for (let i = 0; i < 60; i++) {
          await pending.sync();
        }
        return loads;
      };
      const first = await syncAll();
      expect(first).toBeLessThan(hashes.length);
      expect(await syncAll()).toEqual(first);
      nextSlot();
      expect(await syncAll()).toEqual(2 * first);
    });

    it('never runs two simulations at once, even if one takes too long', async () => {
      const [first] = [await addTx(), await addTx()];
      let running = 0;
      let most = 0;
      const release = promiseWithResolvers<void>();
      simulate = async tx => {
        most = Math.max(most, ++running);
        if (tx.txHash.equals(first.txHash)) {
          await release.promise;
        }
        running--;
        return { revertReason: undefined, txEffect: pool.get(tx.txHash.toString())!.effects };
      };
      await start({ simulationTimeoutMs: 50 });
      await pending.sync();
      await pending.sync();
      expect(simulated).toHaveLength(1);
      release.resolve();
      await retryFastUntil(() => running === 0, 'the simulation ends');
      await addTx();
      nextSlot();
      await pending.sync();
      expect(simulated.length).toBeGreaterThan(1);
      expect(most).toEqual(1);
    });
  });

  it('keeps working after the mempool fails', async () => {
    const { id } = await addTx();
    let isDown = true;
    await start({
      isWorthIt: () => (isDown ? Promise.reject(new Error('L1 is down')) : Promise.resolve(true)),
    });
    await pending.sync();
    expect(pending.getHealth()).toMatchObject({ isWorking: false });
    isDown = false;
    await pending.sync();
    expect(pending.getHealth()).toMatchObject({ isWorking: true });
    expect(getIds()).toEqual([id]);
  });
});
