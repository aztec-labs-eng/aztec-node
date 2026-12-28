import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';

import { AllowedApps } from './allowed-apps.js';
import { PartialProofMetrics } from './metrics.js';
import { PartialProofs, type PartialProofsL1State } from './partial-proofs.js';
import { ProofPricer } from './proof-pricer.js';
import type { RelayRequest } from './request.js';
import { ANY_BASE_FEE } from './test/base_fees.js';
import { TestL2Chain } from './test/l2_chain.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { makeIncludedRequest } from './test/requests.js';
import { VAULT_GAS } from './vault-costs.js';

const GWEI = 10n ** 9n;
const ETH = 10n ** 18n;
const START_S = 1_800_000_000;
const PROVING_TIME_S = 600;
const MIN_PROFIT = ETH / 100n;
const PROOF_GAS = 3_000_000n;
/** The epoch of all the blocks of the chain. */
const EPOCH = EpochNumber(3);

/** AZTEC and ETH are worth the same here, and there is no fee for the protocol. */
describe('PartialProofs', () => {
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
  let restart: (allowedApps: AllowedApps) => Promise<void>;
  let firstOfNextEpoch: number;
  /** Whether the store has no room for more tips. */
  let isStoreFull: boolean;
  let l1: { block: bigint; gasPrice: bigint; provers: EthAddress[]; isDown: boolean };

  beforeEach(async () => {
    dateProvider = new ManualDateProvider(START_S * 1000);
    store = new Map();
    firstOfNextEpoch = Infinity;
    chain = new TestL2Chain({ getRoots: () => Promise.resolve([]) });
    times(8, () => chain.addTx([]));
    prover = new TestProverJobs(chain);
    metrics = new InMemoryMetrics();
    isStoreFull = false;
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
    };
    const create = (allowedApps: AllowedApps) =>
      new PartialProofs({
        tracker: { requests },
        executionAuthorityIds: [0],
        provingJobs: prover,
        prover,
        pricer: new ProofPricer({
          proverId,
          maxGasPrice: 1000n * GWEI,
          pool: {
            getFeeMarket: () =>
              Promise.resolve({ fees: { maxFeePerGas: l1.gasPrice, maxPriorityFeePerGas: 0n }, maxFeePerGas: ETH }),
          },
          baseFees: ANY_BASE_FEE,
        }),
        blockSource: {
          getCheckpointsData: async ({ epoch }) =>
            (await chain.getCheckpointsData({ epoch: EPOCH })).filter(c => getEpoch(c.checkpointNumber) === epoch),
        },
        getL1State: () => (l1.isDown ? Promise.reject(new Error('L1 is down')) : Promise.resolve(getState())),
        config: { proverId, minProfitWei: MIN_PROFIT, provingTimeS: PROVING_TIME_S, allowedApps },
        metrics: new PartialProofMetrics(metrics),
        dateProvider,
        pollIntervalMs: 3600_000,
      });
    restart = async allowedApps => {
      await partialProofs?.stop();
      partialProofs = create(allowedApps);
      await partialProofs.start();
      await partialProofs.sync();
    };
    await restart(AllowedApps.ALL);
  });

  afterEach(async () => {
    await partialProofs.stop();
    await metrics.stop();
  });

  const getState = (): PartialProofsL1State => {
    const { block, gasPrice, provers } = l1;
    const proven = [...provers];
    const roots = times(chain.length, i => chain.getArchiveRoot(i + 1));
    return {
      block: { number: block, hash: '0x' },
      nextBlock: { number: block + 1n, timestamp: BigInt(getTime() + 12), baseFee: gasPrice },
      ethPerFeeAsset: ETH_PER_FEE_ASSET_PRECISION,
      isLatest: () => Promise.resolve(l1.block === block),
      getProvenCheckpoint: () => Promise.resolve(CheckpointNumber(proven.length)),
      getFirstProver: checkpoint => Promise.resolve(proven[checkpoint - 1]),
      getArchiveRoot: checkpoint => Promise.resolve(roots[checkpoint - 1] ?? Fr.ZERO),
      getEpoch: checkpoint => Promise.resolve(getEpoch(checkpoint)),
      getVaultFunds: () => Promise.resolve(10n ** 30n),
      getClaimable: () => Promise.resolve(0n),
      getTipFeeBps: () => Promise.resolve(0),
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
    partialProofs.onRequestsChanged({ updated: [request.id], removed: [] });
    return request.id;
  };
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

    it('nothing if the checkpoint of the node is not the one on L1', async () => {
      addTip(3, ETH);
      chain.checkpointedBlock = 2;
      await mine();
      expect(getAsked()).toEqual([]);
    });
  });

  describe('gives up', () => {
    let tip: Fr;

    beforeEach(async () => {
      tip = addTip(3, ETH);
      await mine();
      expect(getWanted()).toEqual([3]);
    });

    it('at once if the request goes away', async () => {
      removeTip(tip);
      await mine();
      expect(getWanted()).toEqual([]);
      expect(await getEnded()).toEqual({ tips: 1 });
    });

    it('at once if the prover can only send it straight to the rollup now', async () => {
      prover.cost = { ...prover.cost!, recordsProof: false };
      await mine();
      expect(getWanted()).toEqual([]);
      expect(await getEnded()).toEqual({ tips: 1 });
    });

    it('at once if someone else proves the checkpoint', async () => {
      l1.provers = [other, other, other, other];
      await mine();
      expect(getWanted()).toEqual([]);
      expect(await getEnded()).toEqual({ tips: 1 });
    });

    it('at once if the checkpoint changes, and asks for the new one', async () => {
      chain.reincludeTx(chain.getTx(BlockNumber(3)).data.txHash);
      await mine();
      expect(prover.requests.map(({ isReleased }) => isReleased)).toEqual([true, false]);
      expect(prover.requests[1].endArchiveRoot).toEqual(chain.getArchiveRoot(3));
      expect(await getEnded()).toEqual({ replaced: 1 });
    });

    it('only after some blocks if gas costs too much', async () => {
      setGasPrice(ETH / PROOF_GAS);
      await mine(3);
      expect(getWanted()).toEqual([3]);
      setGasPrice(GWEI);
      await mine();
      setGasPrice(ETH / PROOF_GAS);
      await mine(5);
      expect(getWanted()).toEqual([3]);
      await mine();
      expect(getWanted()).toEqual([]);
      expect(await getEnded()).toEqual({ gas: 1 });
    });

    it('nothing when L1 cannot be read, although it signs nothing meanwhile', async () => {
      l1.isDown = true;
      await mine(20);
      expect(getWanted()).toEqual([3]);
      await expect(prover.requests[0].approveCost(prover.cost!)).rejects.toThrow('L1 is down');
      l1.isDown = false;
      await mine();
      expect(getWanted()).toEqual([3]);
    });

    it('when it stops', async () => {
      await partialProofs.stop();
      expect(getWanted()).toEqual([]);
      await expect(prover.requests[0].approveCost(prover.cost!)).resolves.toBeUndefined();
    });
  });

  describe('approves', () => {
    const approve = (maxFeePerGas = GWEI, recordsProof = true) =>
      prover.requests[0].approveCost({ gasLimit: PROOF_GAS, maxFeePerGas, recordsProof });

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

    it('nothing if a proof that the prover makes anyway is about to win the tips', async () => {
      const job = prover.prove(8, { kind: 'full' });
      await expect(approve()).resolves.toBeDefined();
      prover.update(job, 'publishing-proof');
      await expect(approve()).resolves.toBeUndefined();
    });

    it('nothing after it was given up', async () => {
      store.forEach(({ id }) => removeTip(id));
      await mine();
      addTip(3, ETH);
      await expect(approve()).resolves.toBeUndefined();
    });
  });

  describe('with a list of apps', () => {
    const addListed = (checkpoint: number, tip: bigint) => addTip(checkpoint, tip, undefined, listedApp);
    const approve = (maxFeePerGas = GWEI) =>
      prover.requests[0].approveCost({ gasLimit: PROOF_GAS, maxFeePerGas, recordsProof: true });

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
      await mine();
      expect(getWanted()).toEqual([]);
      expect(await getEnded()).toEqual({ tips: 1 });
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

  describe('limits the work of the prover', () => {
    it('to one proof at a time', async () => {
      addTip(2, ETH);
      await mine();
      addTip(6, 50n * ETH);
      await mine(3);
      expect(getAsked()).toEqual([2]);
    });

    it('to a few proofs per epoch, some time apart, if tips come and go', async () => {
      const startBlocks: number[] = [];
      for (let blocks = 0; blocks < 500; blocks++) {
        const before = prover.requests.length;
        const tip = addTip(4, ETH);
        await mine();
        removeTip(tip);
        await mine();
        if (prover.requests.length > before) {
          startBlocks.push(blocks);
        }
      }
      expect(startBlocks.length).toBeGreaterThan(1);
      expect(startBlocks.length).toBeLessThanOrEqual(5);
      expect(Math.min(...startBlocks.slice(1).map((block, i) => block - startBlocks[i]))).toBeGreaterThan(5);
    });
  });

  it('measures what it expected and what it won, and goes on after the proof', async () => {
    addTip(1, ETH);
    addTip(3, 2n * ETH);
    await mine();
    const [{ jobId, approveCost }] = prover.requests;
    prover.update(jobId, 'publishing-proof');
    await expect(approveCost(prover.cost!)).resolves.toBeDefined();
    prover.end(jobId);
    await mine();
    expect(await getEnded()).toEqual({ published: 1 });
    expect(await getMetric('expected_income')).toBe(3);
    expect(await getMetric('income')).toBe(0);

    // Someone else had proven the first checkpoint right before.
    l1.provers = [other, proverId, proverId];
    addTip(5, ETH);
    await mine();
    expect(await getMetric('income')).toBe(2);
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
    await expect(prover.requests[1].approveCost(prover.cost!)).resolves.toBeDefined();
    l1.provers = [proverId, proverId, proverId];
    await expect(prover.requests[1].approveCost(prover.cost!)).resolves.toBeDefined();
  });

  it('does not count again the tips of the last proof while L1 does not show it yet', async () => {
    addTip(3, ETH);
    await mine();
    prover.end(prover.requests[0].jobId);
    addTip(5, ETH / 20n);
    await mine();
    expect(getWanted()).toEqual([5]);
    const { approveCost } = prover.requests[1];
    await expect(approveCost(prover.cost!)).resolves.toBeDefined();
    // Only the tips of both proofs together would pay for this.
    await expect(approveCost({ ...prover.cost!, maxFeePerGas: ETH / 10n / PROOF_GAS })).resolves.toBeUndefined();
  });

  it('forgets a proof that the prover does not need', async () => {
    addTip(3, ETH);
    await mine();
    prover.end(prover.requests[0].jobId, 'superseded');
    await mine();
    expect(await getEnded()).toEqual({ superseded: 1 });
  });
});
