import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';
import type { ProofCostApprovalContext } from '@aztec-labs/stdlib/interfaces/server';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';

import { AllowedApps } from './allowed-apps.js';
import { ExitMeasurement } from './exit-measurement.js';
import { PartialProofMetrics, ProofExitMetrics } from './metrics.js';
import { PARTIAL_PROOFS_EXITS } from './partial-proofs-config.js';
import { PartialProofs, type PartialProofsL1State } from './partial-proofs.js';
import { ProofExits } from './proof-exits.js';
import { ProofPricer } from './proof-pricer.js';
import { ProvableCheckpoints } from './provable-checkpoints.js';
import type { RelayRequest } from './request.js';
import { ANY_BASE_FEE } from './test/base_fees.js';
import { TestExits } from './test/exits.js';
import { TestL2Chain } from './test/l2_chain.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { makeIncludedRequest } from './test/requests.js';
import { VAULT_GAS } from './vault-costs.js';
import { WaitingExits } from './waiting-exits.js';

const GWEI = 10n ** 9n;
const ETH = 10n ** 18n;
const START_S = 1_800_000_000;
const PROVING_TIME_S = 600;
const MIN_PROFIT = ETH / 100n;
const PROOF_GAS = 3_000_000n;
const commit = (attemptId: string, signal?: AbortSignal): ProofCostApprovalContext => ({
  phase: 'commit',
  attemptId,
  minimumNew: Number.MAX_SAFE_INTEGER,
  signal,
});
/** The epoch of all the blocks of the chain. */
const EPOCH = EpochNumber(3);

/** AZTEC and ETH are worth the same here, and there is no fee for the protocol. */
describe.each(PARTIAL_PROOFS_EXITS)("PartialProofs, if what it does about exits is '%s'", mode => {
  const isMeasuring = mode === 'measure';
  const deployment: RelayDeployment = {
    l1ChainId: 31337,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.random(),
  };
  const proverId = EthAddress.random();
  const other = EthAddress.random();
  const [listedApp, otherApp] = [50, 51].map(AztecAddress.fromNumberUnsafe);

  let dateProvider: ManualDateProvider;
  let store: Map<string, RelayRequest>;
  let chain: TestL2Chain;
  let prover: TestProverJobs;
  let metrics: InMemoryMetrics;
  let partialProofs: PartialProofs;
  let exitMeasurement: ExitMeasurement;
  let exits: TestExits;
  /** The part of what the exits are worth that counts to start a proof. */
  let share: number;
  let restart: (allowedApps: AllowedApps, provesNextCheckpoint?: boolean) => Promise<void>;
  let firstOfNextEpoch: number;
  /** Whether the store has no room for more tips. */
  let isStoreFull: boolean;
  /** Whether the store cannot save anything. */
  let isStoreBroken: boolean;
  let onSelectTips: (() => Promise<void>) | undefined;
  let l1: {
    block: bigint;
    gasPrice: bigint;
    provers: EthAddress[];
    isDown: boolean;
    /** Time of the slot of the next block, in seconds. Follows the clock if unset, as when L1 misses no slot. */
    nextTimestamp?: number;
    checkpoints?: number;
    lastArchive?: Fr;
  };

  beforeEach(async () => {
    dateProvider = new ManualDateProvider(START_S * 1000);
    store = new Map();
    firstOfNextEpoch = Infinity;
    chain = new TestL2Chain({ getRoots: () => Promise.resolve([]) });
    times(10, () => chain.addTx([]));
    prover = new TestProverJobs(chain);
    prover.takesGuardedProofs = true;
    metrics = new InMemoryMetrics();
    isStoreFull = false;
    isStoreBroken = false;
    share = 1;
    onSelectTips = undefined;
    l1 = { block: 100n, gasPrice: GWEI, provers: [], isDown: false };
    setGasPrice(GWEI);
    const requests = {
      getAll: async function* () {
        yield* await Promise.resolve([...store.values()]);
      },
      get: (id: Fr) => Promise.resolve(store.get(id.toString())),
      get isFull() {
        return isStoreFull;
      },
      selectTips: async (tips: { id: Fr }[]) => {
        await onSelectTips?.();
        if (isStoreBroken) {
          throw new Error('disk full');
        }
        if (tips.some(({ id }) => !store.has(id.toString()))) {
          return undefined;
        }
        const added = tips.map(({ id }) => id).filter(id => !store.get(id.toString())!.isTipSelected);
        setSelected(added, true);
        return added;
      },
      unselectTips: (ids: Fr[]) => Promise.resolve(setSelected(ids, false)),
    };
    const pool = {
      getFeeMarket: () =>
        Promise.resolve({ fees: { maxFeePerGas: l1.gasPrice, maxPriorityFeePerGas: 0n }, maxFeePerGas: ETH }),
    };
    const maxGasPrice = 1000n * GWEI;
    // Worth more than any proof costs, and in all the checkpoints. The fee of their tips can still change.
    exits = new TestExits(deployment);
    times(chain.length, i => exits.add(i + 1, ETH, GWEI, { deadline: BigInt(START_S + 30 * 24 * 3600) }));
    exitMeasurement = new ExitMeasurement({
      ...exits,
      prover,
      pool,
      baseFees: ANY_BASE_FEE,
      maxSettlementGasPrice: maxGasPrice,
      isOurs: () => false,
      blockSource: chain,
      config: { minProfitWei: MIN_PROFIT, provingTimeS: PROVING_TIME_S },
      metrics: new ProofExitMetrics(metrics),
    });
    await exitMeasurement.start();
    const create = (allowedApps: AllowedApps, provesNextCheckpoint: boolean) =>
      new PartialProofs({
        tracker: { requests },
        executionAuthorityIds: [0],
        provingJobs: prover,
        prover,
        pricer: new ProofPricer({
          proverId,
          isOurs: () => false,
          maxGasPrice,
          pool,
          baseFees: ANY_BASE_FEE,
        }),
        blockSource: chain,
        checkpoints: new ProvableCheckpoints(
          {
            getCheckpointsData: async ({ epoch }) =>
              (await chain.getCheckpointsData({ epoch: EPOCH })).filter(c => getEpoch(c.checkpointNumber) === epoch),
            getCheckpointNumber: () => chain.getCheckpointNumber(),
            getProposedCheckpointData: query => chain.getProposedCheckpointData(query),
            getL1Constants: () => chain.getL1Constants(),
          },
          provesNextCheckpoint,
        ),
        getL1State: () => (l1.isDown ? Promise.reject(new Error('L1 is down')) : Promise.resolve(getState())),
        config: { proverId, minProfitWei: MIN_PROFIT, provingTimeS: PROVING_TIME_S, allowedApps },
        metrics: new PartialProofMetrics(metrics),
        exits:
          mode === 'guarded'
            ? new ProofExits({
                waiting: new WaitingExits(exits),
                pool,
                baseFees: ANY_BASE_FEE,
                proverId,
                minProfitWei: MIN_PROFIT,
                minExitProfitWei: 0n,
                maxSettlementGasPrice: maxGasPrice,
                accountCount: 2,
                share,
              })
            : undefined,
        observer: isMeasuring ? exitMeasurement : undefined,
        dateProvider,
        pollIntervalMs: 3600_000,
      });
    restart = async (allowedApps, provesNextCheckpoint = false) => {
      await partialProofs?.stop();
      partialProofs = create(allowedApps, provesNextCheckpoint);
      await partialProofs.start();
      await partialProofs.sync();
    };
    await restart(AllowedApps.ALL);
  });

  afterEach(async () => {
    await partialProofs.stop();
    await exitMeasurement.stop();
    await metrics.stop();
  });

  const getState = (): PartialProofsL1State => {
    const { block, gasPrice, provers } = l1;
    const proven = [...provers];
    const count = l1.checkpoints ?? chain.length;
    const roots = times(count, i => (i + 1 === count && l1.lastArchive) || chain.getArchiveRoot(i + 1));
    return {
      block: { number: block, hash: '0x' },
      nextBlock: { number: block + 1n, timestamp: BigInt(l1.nextTimestamp ?? getTime() + 12), baseFee: gasPrice },
      ethPerFeeAsset: ETH_PER_FEE_ASSET_PRECISION,
      isLatest: () => Promise.resolve(l1.block === block),
      getProvenCheckpoint: () => Promise.resolve(CheckpointNumber(proven.length)),
      getFirstProver: checkpoint => Promise.resolve(proven[checkpoint - 1]),
      getArchiveRoot: checkpoint => Promise.resolve(roots[checkpoint - 1] ?? Fr.ZERO),
      getEpoch: checkpoint => Promise.resolve(getEpoch(checkpoint)),
      getVaultFunds: () => Promise.resolve(10n ** 30n),
      getClaimable: () => Promise.resolve(0n),
      getTipFeeBps: () => Promise.resolve(0),
      getExecutor: () => Promise.resolve(undefined),
      getReceipt: () => Promise.resolve(undefined),
      getTipFeesBps: deadlines => Promise.resolve(new Map(deadlines.map(deadline => [deadline, 0]))),
    };
  };
  const getEpoch = (checkpoint: number) => (checkpoint < firstOfNextEpoch ? EPOCH : EpochNumber(EPOCH + 1));
  const getTime = () => Math.floor(dateProvider.now() / 1000);
  /** Sets the price of gas for everything. */
  const setGasPrice = (gasPrice: bigint) => {
    l1.gasPrice = gasPrice;
    prover.cost = { gasLimit: PROOF_GAS, maxFeePerGas: gasPrice, recordsProof: true };
  };
  /** Mines some L1 blocks, and lets this look at each one. */
  const mine = async (count = 1) => {
    for (let i = 0; i < count; i++) {
      l1.block++;
      dateProvider.advanceTime(12);
      await partialProofs.sync();
    }
  };
  const addTip = (checkpoint: number, latencyTip: bigint, lastsS = 24 * 3600, app = otherApp) => {
    const latencyDeadline = BigInt(getTime() + lastsS);
    const request = makeIncludedRequest(deployment, {
      blockNumber: checkpoint,
      app,
      terms: { latencyTip, latencyDeadline },
    });
    store.set(request.id.toString(), request);
    updateBlock(request.id);
    return request.id;
  };
  /** Lets the store see the block that has a request now. */
  const updateBlock = (id: Fr) => {
    const request = store.get(id.toString())!;
    const { blockNumber } = request.inclusion!;
    const blockHash = chain.getTx(blockNumber).l2BlockHash.toString();
    store.set(id.toString(), { ...request, inclusion: { ...request.inclusion!, blockHash } });
    partialProofs.onRequestsChanged({ updated: [id], removed: [] });
  };
  const setSelected = (ids: Fr[], isTipSelected: boolean) => {
    ids.forEach(id => store.set(id.toString(), { ...store.get(id.toString())!, isTipSelected }));
    partialProofs.onRequestsChanged({ updated: ids, removed: [] });
  };
  /** The requests that the store has to keep for their tips. */
  const getSelected = () => [...store.values()].filter(({ isTipSelected }) => isTipSelected).map(({ id }) => id);
  /** Puts another block in the place of one, with another checkpoint. */
  const replaceBlock = (number: number) => chain.reincludeTx(chain.getTx(BlockNumber(number)).data.txHash);
  const removeTip = (id: Fr) => {
    store.delete(id.toString());
    partialProofs.onRequestsChanged({ updated: [], removed: [id] });
  };
  /** What a proof costs at a gas price if it wins some tips. */
  const getCost = (gasPrice: bigint, tips = 1n) =>
    (PROOF_GAS + VAULT_GAS.collect.most + tips * VAULT_GAS.settle.marginal) * gasPrice;
  /** The ends of the proofs that the prover was asked for, and of those that are still wanted. */
  const getAsked = () => prover.requests.map(({ toCheckpoint }) => toCheckpoint);
  const getWanted = () => prover.requests.filter(r => !r.isReleased).map(({ toCheckpoint }) => toCheckpoint);
  const getEnded = async () => {
    const points = (await metrics.collect())['aztec.relayer.partial_proof.ended_count'] ?? [];
    return Object.fromEntries(
      points.filter(({ value }) => value !== 0).map(({ attributes, value }) => [attributes['aztec.status'], value]),
    );
  };
  const getMetric = async (name: string) => (await metrics.collect())[`aztec.relayer.partial_proof.${name}`]?.[0].value;

  it('starts nothing for exits whose fee can still change, whatever they are worth', async () => {
    await mine(2);
    await exitMeasurement.sync();
    const { 'aztec.relayer.proof_exit.proof_count': counted } = await metrics.collect();
    expect(counted.some(({ value }) => value !== 0)).toBe(isMeasuring);
    expect(getAsked()).toEqual([]);
    expect(getSelected()).toEqual([]);
  });

  describe('starts', () => {
    it('the prefix that pays the most', async () => {
      addTip(2, ETH);
      addTip(5, ETH);
      // Its settlement costs more.
      addTip(7, (VAULT_GAS.settle.marginal * GWEI) / 2n);
      await mine();
      expect(getAsked()).toEqual([5]);
      expect(prover.requests[0]).toMatchObject({ epochNumber: EPOCH, endArchiveRoot: chain.getArchiveRoot(5) });
      await mine(3);
      expect(getAsked()).toEqual([5]);
    });

    it('nothing if the profit is below the minimum, or if a small rise of gas would take it there', async () => {
      const needed = getCost(GWEI) + MIN_PROFIT;
      addTip(2, needed + 1n);
      await mine();
      expect(getAsked()).toEqual([]);
      addTip(2, needed);
      await mine();
      expect(getAsked()).toEqual([2]);
    });

    it('nothing for tips that expire before the proof can land', async () => {
      addTip(2, ETH, PROVING_TIME_S);
      await mine();
      expect(getAsked()).toEqual([]);
      addTip(2, ETH, PROVING_TIME_S * 2);
      await mine();
      expect(getAsked()).toEqual([2]);
    });

    it('nothing for tips that expire before the proof can land after the slots that L1 missed', async () => {
      l1.nextTimestamp = getTime() + 12;
      dateProvider.advanceTime(120);
      addTip(2, ETH, PROVING_TIME_S + 59);
      await partialProofs.sync();
      expect(getAsked()).toEqual([]);
      addTip(2, ETH, PROVING_TIME_S + 60);
      await partialProofs.sync();
      expect(getAsked()).toEqual([2]);
    });

    it('nothing for the checkpoints that are proven or that the prover proves anyway', async () => {
      l1.provers = [other];
      prover.prove(3, { kind: 'partial' });
      addTip(1, ETH);
      addTip(3, ETH);
      await mine();
      expect(getAsked()).toEqual([]);
      addTip(4, ETH);
      await mine();
      expect(getAsked()).toEqual([4]);
    });

    it('a proof once the one that covered it fails', async () => {
      const job = prover.prove(8, { kind: 'full' });
      addTip(3, ETH);
      await mine();
      expect(getAsked()).toEqual([]);
      prover.end(job, 'failed');
      await mine();
      expect(getAsked()).toEqual([3]);
    });

    it('nothing while the prover refuses, or has no account to spare', async () => {
      addTip(3, ETH);
      prover.refusal = 'checkpoints-not-ready';
      await mine();
      prover.refusal = undefined;
      const { cost } = prover;
      prover.cost = undefined;
      await mine();
      expect(getAsked()).toEqual([]);
      prover.cost = cost;
      await mine();
      expect(getAsked()).toEqual([3]);
    });

    it('nothing while the store has no room to keep the tips', async () => {
      isStoreFull = true;
      addTip(1, ETH);
      await mine();
      expect(getAsked()).toEqual([]);
      isStoreFull = false;
      await mine();
      expect(getAsked()).toEqual([1]);
    });

    it('a proof only after it saves which tips justify it', async () => {
      const [first, second, later] = [addTip(1, ETH), addTip(3, ETH), addTip(5, 1n)];
      let selected: Fr[] = [];
      prover.beforeAnswer = () => void (selected = getSelected());
      isStoreBroken = true;
      await mine();
      expect(selected).toEqual([]);
      expect(getAsked()).toEqual([]);
      isStoreBroken = false;
      await mine();
      expect(getAsked()).toEqual([3]);
      expect(selected).toEqual([first, second]);
      expect(getSelected()).not.toContain(later);
    });

    it('nothing for a tip that the store dropped since it was read', async () => {
      const tip = addTip(3, ETH);
      const request = store.get(tip.toString())!;
      const { getCheckpointsData } = chain;
      chain.getCheckpointsData = query => {
        store.delete(tip.toString());
        return getCheckpointsData.call(chain, query);
      };
      await mine();
      expect(getAsked()).toEqual([]);
      chain.getCheckpointsData = getCheckpointsData;
      store.set(tip.toString(), request);
      await mine();
      expect(getAsked()).toEqual([3]);
    });

    it('nothing if the prover refuses, and then keeps only the tips of the proofs that it did start', async () => {
      const kept = addTip(1, ETH);
      await mine();
      expect(getAsked()).toEqual([1]);
      prover.refusal = 'busy';
      for (let i = 0; i < 5; i++) {
        addTip(3, ETH * BigInt(i + 2));
        await mine();
      }
      expect(getAsked()).toEqual([1]);
      expect(getSelected()).toEqual([kept]);
    });

    it('one proof at a time, so that a refusal takes no mark that the next proof needs', async () => {
      const shared = addTip(2, ETH);
      addTip(5, ETH);
      let asked = 0;
      let passes: Promise<void> | undefined;
      prover.beforeAnswer = async () => {
        prover.refusal = ++asked === 1 ? 'busy' : undefined;
        if (asked === 1) {
          l1.block++;
          passes = partialProofs.sync();
          await new Promise(resolve => setImmediate(resolve));
          expect(asked).toEqual(1);
          expect(getSelected()).toContainEqual(shared);
        }
      };
      l1.block++;
      await partialProofs.sync();
      await passes;
      expect(getAsked()[0]).toEqual(2);
      expect(getSelected()).toContainEqual(shared);
    });

    it('nothing if the prover fails, but keeps the tips, since it may have started', async () => {
      const tip = addTip(3, ETH);
      prover.beforeAnswer = () => {
        throw new Error('The prover is down');
      };
      await mine();
      expect(getAsked()).toEqual([]);
      expect(getSelected()).toEqual([tip]);
    });

    it('nothing while the prover sends proofs straight to the rollup', async () => {
      const { cost } = prover;
      prover.cost = { ...cost!, recordsProof: false };
      addTip(3, 100n * ETH);
      await mine(2);
      expect(getAsked()).toEqual([]);
      // Its forwarder can be used now.
      prover.cost = cost;
      await mine();
      expect(getAsked()).toEqual([3]);
    });

    it('nothing for the tip of a block that was replaced, until the store knows the block that has it now', async () => {
      const tip = addTip(3, ETH);
      replaceBlock(3);
      await mine();
      expect(getAsked()).toEqual([]);
      updateBlock(tip);
      await mine();
      expect(getAsked()).toEqual([3]);
    });

    it('nothing if the checkpoint of the node is not the one on L1', async () => {
      addTip(3, ETH);
      chain.checkpointedBlock = 2;
      await mine();
      expect(getAsked()).toEqual([]);
    });
  });

  describe('with a checkpoint that L1 does not have yet', () => {
    /** L1 has two checkpoints, and the node also has the next one. */
    const NEXT = 3;

    beforeEach(() => {
      chain.checkpointedBlock = l1.checkpoints = NEXT - 1;
    });

    const mineCheckpoint = async () => {
      chain.checkpointedBlock = l1.checkpoints = NEXT;
      await mine();
    };

    it('starts nothing unless the prover can go in the same block as its proposal', async () => {
      chain.hasProposedCheckpoint = true;
      addTip(NEXT, ETH);
      await mine();
      expect(getAsked()).toEqual([]);
      await mineCheckpoint();
      expect(getAsked()).toEqual([NEXT]);
    });

    it('starts a proof as soon as the node has the checkpoint, and keeps it once L1 does', async () => {
      await restart(AllowedApps.ALL, true);
      addTip(NEXT, ETH);
      addTip(NEXT + 1, 10n * ETH);
      await mine();
      expect(getAsked()).toEqual([]);
      chain.hasProposedCheckpoint = true;
      // The prover gets it a little later than the node.
      prover.refusal = 'checkpoints-not-ready';
      await partialProofs.sync();
      prover.refusal = undefined;
      await partialProofs.sync();
      expect(getAsked()).toEqual([NEXT]);
      expect(prover.requests[0]).toMatchObject({ epochNumber: EPOCH, endArchiveRoot: chain.getArchiveRoot(NEXT) });
      await expect(prover.requests[0].approveCost(prover.cost!, commit('attempt'))).resolves.toBeDefined();
      chain.hasProposedCheckpoint = false;
      await mineCheckpoint();
      expect(getWanted()).toEqual([NEXT]);
      await expect(prover.requests[0].approveCost(prover.cost!, commit('attempt'))).resolves.toBeDefined();
    });

    it.each([
      ['the node drops it', () => (chain.hasProposedCheckpoint = false)],
      ['another one takes its place', () => replaceBlock(NEXT)],
      ['L1 gets another one', () => (l1 = { ...l1, checkpoints: NEXT, lastArchive: Fr.random() })],
      ['L1 has another one before it', () => (l1.lastArchive = Fr.random())],
    ])('gives up its proof if %s', async (_, change) => {
      await restart(AllowedApps.ALL, true);
      chain.hasProposedCheckpoint = true;
      addTip(NEXT, ETH);
      await mine();
      expect(getWanted()).toEqual([NEXT]);
      const [{ approveCost }] = prover.requests;
      change();
      await expect(approveCost(prover.cost!, commit('attempt'))).resolves.toBeUndefined();
      await mine();
      expect(getWanted()).toEqual([]);
      expect(await getEnded()).toEqual({ replaced: 1 });
    });
  });

  describe('gives up', () => {
    let tip: Fr;

    beforeEach(async () => {
      tip = addTip(3, ETH);
      await mine();
      expect(getWanted()).toEqual([3]);
    });

    it.each<[string, () => void, () => void]>([
      ['gas costs too much', () => setGasPrice(ETH / PROOF_GAS), () => setGasPrice(GWEI)],
      ['the request goes away', () => removeTip(tip), () => addTip(3, ETH)],
      [
        'the prover can only send it straight to the rollup',
        () => (prover.cost = { ...prover.cost!, recordsProof: false }),
        () => setGasPrice(GWEI),
      ],
    ])(
      'after five blocks in a row in which it does not pay, since %s, and signs nothing meanwhile',
      async (_, stop, pay) => {
        const approve = () => prover.requests[0].approveCost(prover.cost!, { phase: 'quote' });
        stop();
        await mine(5);
        expect(getWanted()).toEqual([3]);
        await expect(approve()).resolves.toBeUndefined();
        pay();
        await mine();
        await expect(approve()).resolves.toBeDefined();
        store.forEach(({ id }) => removeTip(id));
        await mine(5);
        expect(getWanted()).toEqual([3]);
        await mine();
        expect(getWanted()).toEqual([]);
        expect(getAsked()).toEqual([3]);
        expect(await getEnded()).toEqual({ unprofitable: 1 });
      },
    );

    describe('with a transaction that it approved', () => {
      /** The tip pays for a transaction at this price, but a quarter of the tip would not. */
      const HIGH_PRICE = ETH / 2n / PROOF_GAS;
      const approve = (maxFeePerGas: bigint, isPublic: boolean) =>
        expect(
          prover.requests[0].approveCost(
            { gasLimit: PROOF_GAS, maxFeePerGas, recordsProof: true, isPublic },
            commit('public-review'),
          ),
        ).resolves.toBeDefined();

      it.each<[string, () => void]>([
        ['its tips are gone', () => removeTip(tip)],
        [
          'its tips do not pay for it any more, although they would pay for a cheaper one',
          () => {
            removeTip(tip);
            addTip(3, ETH / 4n);
          },
        ],
        ['its tips expire before it can land', () => (l1.nextTimestamp = getTime() + 48 * 3600)],
      ])('at once if it is in the public pool and %s', async (_, stop) => {
        await approve(HIGH_PRICE, true);
        await mine();
        expect(getWanted()).toEqual([3]);
        stop();
        await partialProofs.sync();
        await mine();
        expect(prover.requests[0].isReleased).toBe(true);
        expect(await getEnded()).toEqual({ unprofitable: 1 });
      });

      it('after five blocks if it is in the public pool, and only a new one would cost too much', async () => {
        await approve(GWEI, true);
        setGasPrice(ETH / PROOF_GAS);
        await mine(5);
        expect(getWanted()).toEqual([3]);
        await mine();
        expect(getWanted()).toEqual([]);
      });

      it.each([
        ['it was only offered in private', () => approve(GWEI, false)],
        [
          'it was cancelled or failed',
          async () => {
            await approve(GWEI, true);
            prover.requests[0].onNotSent?.('public-review');
          },
        ],
      ])('after five blocks if the tips go away and %s', async (_, prepare) => {
        await prepare();
        removeTip(tip);
        await mine(5);
        expect(getWanted()).toEqual([3]);
        await mine();
        expect(getWanted()).toEqual([]);
      });
    });

    it('at once if someone else proves the checkpoint', async () => {
      l1.provers = [other, other, other, other];
      await mine();
      expect(getWanted()).toEqual([]);
      expect(await getEnded()).toEqual({ superseded: 1 });
    });

    it('at once if the time to prove the epoch is over, although it could still pay again', async () => {
      removeTip(tip);
      await mine();
      expect(getWanted()).toEqual([3]);
      prover.end(prover.requests[0].jobId, 'cancelled');
      prover.refusal = 'unavailable';
      await partialProofs.sync();
      expect(await getEnded()).toEqual({ replaced: 1 });
      addTip(3, ETH);
      await mine();
      expect(getAsked()).toEqual([3]);
      await expect(prover.requests[0].approveCost(prover.cost!, { phase: 'quote' })).resolves.toBeUndefined();
    });

    it('at once if the checkpoint changes, and asks for the new one', async () => {
      replaceBlock(3);
      updateBlock(tip);
      await mine();
      expect(prover.requests.map(({ isReleased }) => isReleased)).toEqual([true, false]);
      expect(prover.requests[1].endArchiveRoot).toEqual(chain.getArchiveRoot(3));
      expect(await getEnded()).toEqual({ replaced: 1 });
    });

    it('and keeps its tips, since another transaction with that proof may still land', async () => {
      setGasPrice(ETH / PROOF_GAS);
      await mine(6);
      expect(getWanted()).toEqual([]);
      expect(getSelected()).toEqual([tip]);
    });

    it('nothing when L1 cannot be read, although it signs nothing meanwhile', async () => {
      l1.isDown = true;
      await mine(20);
      expect(getWanted()).toEqual([3]);
      await expect(prover.requests[0].approveCost(prover.cost!, commit('attempt'))).rejects.toThrow('L1 is down');
      l1.isDown = false;
      await mine();
      expect(getWanted()).toEqual([3]);
    });

    it('when it stops', async () => {
      await partialProofs.stop();
      expect(getWanted()).toEqual([]);
      await expect(prover.requests[0].approveCost(prover.cost!, commit('attempt'))).resolves.toBeUndefined();
    });
  });

  describe('approves', () => {
    const approve = (maxFeePerGas = GWEI, recordsProof = true, feeAssetPriceModifier?: bigint) =>
      prover.requests[0].approveCost(
        { gasLimit: PROOF_GAS, maxFeePerGas, recordsProof, feeAssetPriceModifier },
        commit('attempt'),
      );

    beforeEach(async () => {
      addTip(3, ETH / 2n);
      addTip(3, ETH / 2n);
      await mine();
    });

    it('a transaction only while its highest cost leaves the minimum profit', async () => {
      const others = (VAULT_GAS.collect.most + 2n * VAULT_GAS.settle.marginal) * GWEI;
      const highest = (ETH - MIN_PROFIT - others) / PROOF_GAS;
      await expect(approve(highest)).resolves.toBeDefined();
      await expect(approve(highest + 1n)).resolves.toBeUndefined();
    });

    it('a transaction behind a proposal at the price of AZTEC that the proposal leaves', async () => {
      const others = (VAULT_GAS.collect.most + 2n * VAULT_GAS.settle.marginal) * GWEI;
      const getHighest = (income: bigint) => (income - MIN_PROFIT - others) / PROOF_GAS;
      const [low, now, high] = [99n, 100n, 101n].map(percent => getHighest((ETH * percent) / 100n));
      await expect(approve(high, true, 100n)).resolves.toBeDefined();
      await expect(approve(high + 1n, true, 100n)).resolves.toBeUndefined();
      await expect(approve(low, true, -100n)).resolves.toBeDefined();
      await expect(approve(low + 1n, true, -100n)).resolves.toBeUndefined();
      // The next one can be without a proposal.
      await expect(approve(now)).resolves.toBeDefined();
      await expect(approve(now + 1n)).resolves.toBeUndefined();
    });

    it('a minimum of new checkpoints that pays for the transaction whoever proves the others', async () => {
      addTip(1, ETH);
      const others = (VAULT_GAS.collect.most + 2n * VAULT_GAS.settle.marginal) * GWEI;
      const highest = (ETH - MIN_PROFIT - others) / PROOF_GAS;
      await expect(approve(highest)).resolves.toEqual({ minimumNew: 1 });
      await expect(approve(highest + 1n)).resolves.toEqual({ minimumNew: 3 });
      l1.provers = [other];
      await expect(approve(highest)).resolves.toEqual({ minimumNew: 1 });
      await expect(approve(highest + 1n)).resolves.toBeUndefined();
    });

    it('with the settlement of a request that the relayer tried to execute, as long as L1 has no execution', async () => {
      store.forEach((request, key) => store.set(key, { ...request, attempted: true }));
      store.forEach(({ id }) => updateBlock(id));
      const others = (VAULT_GAS.collect.most + 2n * VAULT_GAS.settle.marginal) * GWEI;
      const highest = (ETH - MIN_PROFIT - others) / PROOF_GAS;
      await expect(approve(highest)).resolves.toBeDefined();
      await expect(approve(highest + 1n)).resolves.toBeUndefined();
    });

    it('only after it saves the tips that pay for the transaction by then', async () => {
      const before = getSelected();
      const late = addTip(2, ETH);
      isStoreBroken = true;
      await expect(approve()).rejects.toThrow('disk full');
      expect(getSelected()).toEqual(before);
      isStoreBroken = false;
      await expect(approve()).resolves.toBeDefined();
      await expect(approve()).resolves.toBeDefined();
      expect(getSelected()).toEqual([...before, late]);
    });

    it('quotes without persisting tips and revalidates only the committed terms', async () => {
      const before = getSelected();
      const late = addTip(2, ETH);
      const cost = { gasLimit: PROOF_GAS, maxFeePerGas: GWEI, recordsProof: true };
      const { approveCost } = prover.requests[0];
      const attempt = { attemptId: 'a1', minimumNew: 1 };
      const revalidate = { ...attempt, phase: 'revalidate' as const };
      await expect(approveCost(cost, { phase: 'quote' })).resolves.toEqual({ minimumNew: 1 });
      await expect(approveCost(cost, revalidate)).resolves.toBeUndefined();
      expect(getSelected()).toEqual(before);
      await expect(approveCost(cost, { ...attempt, phase: 'commit' })).resolves.toEqual({ minimumNew: 1 });
      expect(getSelected()).toEqual([...before, late]);
      await expect(approveCost({ ...cost, maxFeePerGas: cost.maxFeePerGas + 1n }, revalidate)).resolves.toBeUndefined();
      await expect(approveCost(cost, { ...revalidate, minimumNew: 2 })).resolves.toBeUndefined();
      await expect(approveCost(cost, revalidate)).resolves.toEqual({ minimumNew: 1 });
    });

    it('a transaction whose tips stay, although the prover then refuses another proof that counted them', async () => {
      // As many as a proof counts, so that the next one needs a proof of its own.
      const [first] = times(48, () => addTip(3, ETH / 2n));
      const late = addTip(2, ETH / 4n);
      prover.refusal = 'busy';
      let isApproved = false;
      prover.beforeAnswer = async () => {
        prover.update(prover.requests[0].jobId, 'publishing-proof');
        removeTip(first);
        isApproved ||= (await approve()) !== undefined;
      };
      await mine();
      expect(isApproved).toBe(true);
      expect(getAsked()).toEqual([3]);
      expect(getSelected()).toContainEqual(late);
    });

    it('a transaction whose tips stay, although this stops while the prover refuses another proof', async () => {
      const [first] = times(48, () => addTip(3, ETH / 2n));
      const late = addTip(2, ETH / 4n);
      prover.refusal = 'busy';
      let stopped: Promise<void> | undefined;
      prover.beforeAnswer = async () => {
        prover.update(prover.requests[0].jobId, 'publishing-proof');
        removeTip(first);
        await expect(approve()).resolves.toBeDefined();
        stopped = partialProofs.stop();
      };
      await mine();
      await stopped;
      expect(getSelected()).toContainEqual(late);
    });

    it('nothing if the vault would not know about the proof', async () => {
      await expect(approve(GWEI, false)).resolves.toBeUndefined();
    });

    it('with what is on L1 at that moment', async () => {
      l1.provers = [other, other, other];
      await expect(approve()).resolves.toBeUndefined();
      // An L1 reorg takes that proof back.
      l1.provers = [];
      await expect(approve()).resolves.toBeDefined();
    });

    it('nothing once the tips expire before it can land, also while L1 misses slots', async () => {
      store.forEach(({ id }) => removeTip(id));
      addTip(3, ETH, 300);
      prover.update(prover.requests[0].jobId, 'publishing-proof');
      l1.nextTimestamp = getTime() + 12;
      dateProvider.advanceTime(240);
      await expect(approve()).resolves.toBeDefined();
      dateProvider.advanceTime(1);
      await expect(approve()).resolves.toBeUndefined();
    });

    it('nothing if a proof that the prover makes anyway is about to win the tips', async () => {
      const job = prover.prove(8, { kind: 'full' });
      await expect(approve()).resolves.toBeDefined();
      prover.update(job, 'publishing-proof');
      await expect(approve()).resolves.toBeUndefined();
    });

    it('nothing after it was given up', async () => {
      store.forEach(({ id }) => removeTip(id));
      await mine(6);
      addTip(3, ETH);
      await expect(approve()).resolves.toBeUndefined();
    });
  });

  describe('with a list of apps', () => {
    const addListed = (checkpoint: number, tip: bigint) => addTip(checkpoint, tip, undefined, listedApp);
    const approve = (maxFeePerGas = GWEI) =>
      prover.requests[0].approveCost({ gasLimit: PROOF_GAS, maxFeePerGas, recordsProof: true }, commit('attempt'));

    beforeEach(() => restart(AllowedApps.fromSetting('PROVER_LATENCY_TIPS_ALLOWED_APPS', [listedApp])));

    it('starts nothing for the tips of others, whatever they pay', async () => {
      addTip(5, 100n * ETH);
      await mine();
      expect(getAsked()).toEqual([]);
      addListed(2, ETH);
      await mine();
      expect(getAsked()).toEqual([2]);
    });

    it('gives up once the tips of the list are gone, although others would pay', async () => {
      const tip = addListed(3, ETH);
      addTip(3, 100n * ETH);
      await mine();
      expect(getWanted()).toEqual([3]);
      await expect(approve()).resolves.toBeDefined();
      removeTip(tip);
      await expect(approve()).resolves.toBeUndefined();
      await mine(6);
      expect(getWanted()).toEqual([]);
      expect(await getEnded()).toEqual({ unprofitable: 1 });
    });

    it('does not pay more for a transaction because of the tips of others', async () => {
      addListed(3, ETH);
      addTip(3, 100n * ETH);
      await mine();
      const highest = (ETH - MIN_PROFIT - (VAULT_GAS.collect.most + VAULT_GAS.settle.marginal) * GWEI) / PROOF_GAS;
      await expect(approve(highest)).resolves.toBeDefined();
      await expect(approve(highest + 1n)).resolves.toBeUndefined();
    });
  });

  describe('works on several proofs at once', () => {
    const approve = (i: number, maxFeePerGas = GWEI, context = commit('attempt')) =>
      prover.requests[i].approveCost({ gasLimit: PROOF_GAS, maxFeePerGas, recordsProof: true }, context);
    /** The highest price for gas at which a proof of some tips still pays. */
    const getHighestPrice = (income: bigint, tips = 1n) =>
      (income - MIN_PROFIT - (VAULT_GAS.collect.most + tips * VAULT_GAS.settle.marginal) * GWEI) / PROOF_GAS;
    const makeReady = (i: number) => prover.update(prover.requests[i].jobId, 'publishing-proof');

    describe('of which one was on its way when the tip for the other one arrived', () => {
      beforeEach(async () => {
        l1.provers = times(5, () => other);
        addTip(7, ETH);
        await mine();
        addTip(10, ETH / 2n);
        await mine();
        expect(getWanted()).toEqual([7, 10]);
      });

      it('only counts for the longer one what the shorter one does not win', async () => {
        makeReady(0);
        await expect(approve(0, getHighestPrice(ETH))).resolves.toEqual({ minimumNew: 1 });
        const highest = getHighestPrice(ETH / 2n);
        await expect(approve(1, highest)).resolves.toEqual({ minimumNew: 1 });
        await expect(approve(1, highest + 1n)).resolves.toBeUndefined();
      });

      it('keeps both if someone else proves part of them', async () => {
        l1.provers.push(other);
        await mine();
        expect(getWanted()).toEqual([7, 10]);
        await expect(approve(0)).resolves.toEqual({ minimumNew: 1 });
      });

      it('only gives up the shorter one if someone else proves all of it', async () => {
        l1.provers.push(other, other);
        await mine();
        expect(getWanted()).toEqual([10]);
        expect(await getEnded()).toEqual({ superseded: 1 });
      });

      it('counts all the tips for the longer one if the shorter one fails', async () => {
        l1.provers.push(other);
        prover.end(prover.requests[0].jobId, 'failed');
        await mine();
        expect(getWanted()).toEqual([10]);
        const highest = getHighestPrice((3n * ETH) / 2n, 2n);
        await expect(approve(1, highest)).resolves.toEqual({ minimumNew: 4 });
        await expect(approve(1, highest + 1n)).resolves.toBeUndefined();
      });

      it('does not block the shorter one for a quote on the longer one', async () => {
        [0, 1].forEach(makeReady);
        await expect(approve(1, GWEI, { phase: 'quote' })).resolves.toEqual({ minimumNew: 1 });
        await expect(approve(0, GWEI, commit('short-1'))).resolves.toEqual({ minimumNew: 1 });
      });

      it('preserves an earlier committed attempt on a refused replacement or undispatched retry', async () => {
        [0, 1].forEach(makeReady);
        await expect(approve(1, GWEI, commit('long-1'))).resolves.toBeDefined();
        await expect(approve(1, ETH, commit('long-bump'))).resolves.toBeUndefined();
        await expect(approve(0, GWEI, commit('short-1'))).resolves.toBeUndefined();

        await expect(approve(1, GWEI, commit('long-2'))).resolves.toBeDefined();
        prover.requests[1].onNotSent?.('long-2');
        await expect(approve(0, GWEI, commit('short-2'))).resolves.toBeUndefined();

        prover.requests[1].onNotSent?.('long-1');
        await expect(approve(0, GWEI, commit('short-3'))).resolves.toEqual({ minimumNew: 1 });
        expect(getWanted()).toEqual([7, 10]);
      });

      it.each([false, true])('does not reserve income for a timed-out commit (newer attempt: %s)', async retry => {
        [0, 1].forEach(makeReady);
        const delayed = promiseWithResolvers<void>();
        const entered = promiseWithResolvers<void>();
        onSelectTips = () => {
          onSelectTips = undefined;
          entered.resolve();
          return delayed.promise;
        };
        const controller = new AbortController();
        const stale = approve(1, GWEI, commit('stale', controller.signal));
        await entered.promise;
        controller.abort();
        await expect(stale).resolves.toBeUndefined();

        const fresh = retry ? approve(1, GWEI, commit('fresh')) : undefined;
        delayed.resolve();
        if (fresh) {
          await expect(fresh).resolves.toBeDefined();
          prover.requests[1].onNotSent?.('stale');
        }
        await new Promise(resolve => setImmediate(resolve));
        await expect(approve(0, GWEI, { phase: 'quote' })).resolves.toEqual(retry ? undefined : { minimumNew: 1 });
      });

      it('gives up only the longer one if its checkpoints change', async () => {
        replaceBlock(9);
        await mine();
        expect(prover.requests.map(({ isReleased }) => isReleased).slice(0, 2)).toEqual([false, true]);
        expect(await getEnded()).toEqual({ replaced: 1 });
      });
    });

    it('of two epochs, and keeps both once they are ready', async () => {
      firstOfNextEpoch = 5;
      addTip(4, ETH / 2n);
      addTip(6, ETH);
      await mine();
      expect(getWanted()).toEqual([4, 6]);
      [0, 1].forEach(makeReady);
      await mine();
      expect(getWanted()).toEqual([4, 6]);
      await expect(approve(0)).resolves.toEqual({ minimumNew: 1 });
    });

    it('but not on one that adds less than what it costs', async () => {
      addTip(2, ETH);
      await mine();
      addTip(6, getCost(GWEI) + MIN_PROFIT - 1n);
      await mine(3);
      expect(getAsked()).toEqual([2]);
    });

    it('starts again a proof that failed on the next L1 block, however often it did', async () => {
      addTip(4, ETH);
      for (let count = 1; count <= 10; count++) {
        await mine();
        expect(getAsked()).toEqual(times(count, () => 4));
        prover.end(prover.requests[count - 1].jobId, 'failed');
        // Nothing changed on L1 since then.
        await partialProofs.sync();
        await partialProofs.sync();
        expect(getAsked()).toHaveLength(count);
      }
    });

    it('starts others on the same L1 block in which one failed or was given up, also of the next epoch', async () => {
      firstOfNextEpoch = 5;
      addTip(4, ETH);
      await mine();
      prover.end(prover.requests[0].jobId, 'failed');
      addTip(2, ETH);
      await partialProofs.sync();
      expect(getWanted()).toEqual([2]);
      l1.provers = times(4, () => other);
      addTip(6, ETH);
      await partialProofs.sync();
      expect(getWanted()).toEqual([6]);
      expect(await getEnded()).toEqual({ failed: 1, superseded: 1 });
      expect(l1.block).toBe(101n);
    });
  });

  it('measures what it expected, and goes on after the proof', async () => {
    addTip(1, ETH);
    addTip(3, 2n * ETH);
    await mine();
    const [{ jobId, approveCost }] = prover.requests;
    prover.update(jobId, 'publishing-proof');
    await expect(approveCost(prover.cost!, commit('attempt'))).resolves.toBeDefined();
    prover.end(jobId);
    await mine();
    expect(await getEnded()).toEqual({ published: 1 });
    expect(await getMetric('expected_income')).toBe(3);

    // Someone else had proven the first checkpoint right before.
    l1.provers = [other, proverId, proverId];
    addTip(5, ETH);
    await mine();
    expect(getAsked()).toEqual([3, 5]);
    expect(await getMetric('started_count')).toBe(2);
  });

  it('goes on with the next epoch while L1 does not show the last proof yet', async () => {
    chain.checkpointedBlock = 3;
    addTip(3, ETH);
    await mine();
    prover.end(prover.requests[0].jobId);
    chain.checkpointedBlock = 8;
    firstOfNextEpoch = 4;
    addTip(5, ETH);
    await mine(3);
    expect(getWanted()).toEqual([5]);
    await expect(prover.requests[1].approveCost(prover.cost!, commit('attempt'))).resolves.toBeDefined();
    l1.provers = [proverId, proverId, proverId];
    await expect(prover.requests[1].approveCost(prover.cost!, commit('attempt'))).resolves.toBeDefined();
  });

  it('does not count again the tips of the last proof while L1 does not show it yet', async () => {
    addTip(3, ETH);
    await mine();
    prover.end(prover.requests[0].jobId);
    addTip(5, ETH / 20n);
    await mine();
    expect(getWanted()).toEqual([5]);
    const { approveCost } = prover.requests[1];
    await expect(approveCost(prover.cost!, commit('attempt'))).resolves.toBeDefined();
    // Only the tips of both proofs together would pay for this.
    await expect(
      approveCost({ ...prover.cost!, maxFeePerGas: ETH / 10n / PROOF_GAS }, commit('replacement')),
    ).resolves.toBeUndefined();
  });

  it('only asks again for a proof that was sent if L1 does not show it after a long time', async () => {
    addTip(3, ETH);
    await mine();
    prover.end(prover.requests[0].jobId);
    await mine(40);
    expect(getAsked()).toEqual([3]);
    await mine(20);
    expect(getAsked()).toEqual([3, 3]);
  });

  it('forgets a proof that the prover does not need', async () => {
    addTip(3, ETH);
    await mine();
    prover.end(prover.requests[0].jobId, 'superseded');
    await mine();
    expect(await getEnded()).toEqual({ superseded: 1 });
  });

  if (mode !== 'guarded') {
    it('starts nothing for other exits either', async () => {
      exits.add(2, ETH, GWEI, { deadline: BigInt(START_S + 3600) });
      await mine(2);
      expect(getAsked()).toEqual([]);
    });
    return;
  }

  describe('with exits that pay for a proof', () => {
    /** Enough to start a proof by itself, with the margin for gas. */
    const ENOUGH = getCost(GWEI) + MIN_PROFIT + ETH / 500n;

    const addExit = (checkpoint: number, value = ENOUGH, lastsS = 3600) =>
      exits.add(checkpoint, value, GWEI, { deadline: BigInt(getTime() + lastsS) });

    /** What the prover has to send now, for the last proof that it was asked for. */
    const getTerms = () => {
      const { epochNumber: epoch, toCheckpoint, endArchiveRoot } = prover.requests.at(-1)!;
      const { gasLimit, maxFeePerGas } = prover.cost!;
      return partialProofs.getGuardedTerms({ epoch, toCheckpoint, endArchiveRoot, gasLimit, maxFeePerGas }, getState());
    };

    const finishProof = () => prover.update(prover.requests.at(-1)!.jobId, 'publishing-proof');

    const approve = () => prover.requests.at(-1)!.approveCost(prover.cost!, { phase: 'quote' });

    it('starts a proof that only they pay for, which the prover can only send with them', async () => {
      addExit(3);
      await mine();
      expect(getAsked()).toEqual([3]);
      finishProof();
      await expect(approve()).resolves.toEqual({ needsExits: true });
      await expect(getTerms()).resolves.toMatchObject({ provenBefore: 0, offer: { tips: [] } });
      const { approveCost } = prover.requests.at(-1)!;
      const guardedPlan = {};
      const context = { phase: 'commit', attemptId: 'guarded', minimumNew: 3, guardedPlan } as const;
      await expect(approveCost(prover.cost!, context)).resolves.toEqual({ needsExits: true });
      await expect(
        approveCost(prover.cost!, { ...context, phase: 'revalidate', guardedPlan: {} }),
      ).resolves.toBeUndefined();
      await expect(approveCost(prover.cost!, { ...context, phase: 'revalidate' })).resolves.toEqual({
        needsExits: true,
      });
      await mine(3);
      expect(getWanted()).toEqual([3]);
      prover.end(prover.requests[0].jobId);
      await mine();
      expect(await getEnded()).toEqual({ published: 1 });
    });

    it.each([
      ['before', 3600],
      ['long after', 48 * 3600],
    ])('takes those that expire %s the proof of the epoch could be done', async (_, lastsS) => {
      prover.prove(chain.length);
      addExit(3, ENOUGH, lastsS);
      await mine();
      expect(getAsked()).toEqual([3]);
      finishProof();
      await expect(approve()).resolves.toEqual({ needsExits: true });
      await mine();
      // The bundle missed its block.
      await expect(approve()).resolves.toEqual({ needsExits: true });
      await expect(getTerms()).resolves.toBeDefined();
    });

    it('adds them to the latency tips that are not enough', async () => {
      const tip = addTip(2, MIN_PROFIT);
      addExit(3, ENOUGH - MIN_PROFIT / 2n);
      await mine();
      expect(getAsked()).toEqual([3]);
      expect(getSelected()).toEqual([tip]);
      finishProof();
      await expect(approve()).resolves.toEqual({ needsExits: true });
      await expect(getTerms()).resolves.toMatchObject({ offer: { tips: [{ id: tip.toString() }] } });
    });

    it('does not need them for a proof that latency tips pay for alone', async () => {
      addTip(3, ETH);
      addExit(3, ETH);
      await mine();
      finishProof();
      await expect(approve()).resolves.toEqual({ minimumNew: 1 });
      await expect(getTerms()).resolves.toBeUndefined();
    });

    it('lets a proof that started for tips need them, once the tips are not enough', async () => {
      const tip = addTip(3, ETH);
      await mine();
      addExit(3, ENOUGH);
      await mine();
      finishProof();
      await expect(approve()).resolves.toEqual({ minimumNew: 1 });
      removeTip(tip);
      await mine();
      expect(getWanted()).toEqual([3]);
      await expect(approve()).resolves.toEqual({ needsExits: true });
    });

    it('stops a proof that loses them', async () => {
      const id = addExit(3);
      await mine();
      exits.reserved.add(id);
      await mine(6);
      // The relayer can have them because of this same proof.
      expect(getWanted()).toEqual([3]);
      exits.proven = 3;
      await mine(6);
      expect(getWanted()).toEqual([]);
    });

    it.each([
      ['the prover cannot send it', () => void (prover.takesGuardedProofs = false)],
      ['the proof of the epoch is about to have them', () => void prover.prove(5, { status: 'publishing-proof' })],
      ['a proof of latency tips has them too', () => void addTip(4, ETH)],
    ])('starts none if %s', async (_, prepare) => {
      prepare();
      addExit(3);
      await mine();
      expect(getAsked().filter(end => end === 3)).toEqual([]);
      await mine();
      expect(getAsked().filter(end => end === 3)).toEqual([]);
    });

    it('starts none for those that expire before the proof is done', async () => {
      addExit(3, ENOUGH, PROVING_TIME_S);
      await mine();
      expect(getAsked()).toEqual([]);
    });

    it('starts one only if a part of what they are worth is enough', async () => {
      share = 0.5;
      await restart(AllowedApps.ALL);
      addExit(3);
      await mine();
      expect(getAsked()).toEqual([]);
      addExit(3);
      addExit(3, ETH / 100n);
      await mine();
      expect(getAsked()).toEqual([3]);
    });

    it('counts no more exits than the relayer has accounts for', async () => {
      times(4, () => addExit(3, ENOUGH / 3n));
      await mine();
      expect(getAsked()).toEqual([]);
      addExit(3, (ENOUGH * 3n) / 4n);
      await mine();
      expect(getAsked()).toEqual([3]);
    });

    it('starts no other one meanwhile, unless latency tips pay for it', async () => {
      addExit(3);
      await mine();
      addExit(5, 2n * ENOUGH);
      await mine();
      expect(getAsked()).toEqual([3]);
      addTip(7, ETH);
      await mine();
      expect(getAsked()).toEqual([3, 7]);
      await mine();
      expect(getWanted()).toEqual([3, 7]);
    });

    it.each([
      ['another proof may be first', () => void prover.prove(1, { status: 'publishing-proof' })],
      ['the prover cannot send it any more', () => void (prover.takesGuardedProofs = false)],
      ['a reorg took its checkpoints', () => replaceBlock(3)],
    ])('does not let the prover sign while %s', async (_, change) => {
      addExit(3);
      await mine();
      finishProof();
      await expect(approve()).resolves.toBeDefined();
      change();
      await expect(getTerms()).resolves.toBeUndefined();
      await expect(approve()).resolves.toBeUndefined();
    });
  });
});
