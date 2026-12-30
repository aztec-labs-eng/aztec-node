import { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { RelayFlag, computeRequiredGasLimit } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { EmptyL1RollupConstants, getTimestampRangeForEpoch } from '@aztec-labs/stdlib/epoch-helpers';
import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';
import type { ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';

import { ExitMeasurement } from './exit-measurement.js';
import type { ExecutionReceipt } from './l1-state.js';
import { ProofExitMetrics } from './metrics.js';
import type { EpochPrefix, ProofOutlook } from './partial-proofs.js';
import type { CollectibleTip, PlannedProof } from './proof-plan.js';
import { ANY_BASE_FEE } from './test/base_fees.js';
import { TestExits } from './test/exits.js';
import { VAULT_GAS } from './vault-costs.js';

const GWEI = 10n ** 9n;
/** The unit of the values of this test. */
const UNIT = 10n ** 15n;
const PROVING_TIME_S = 600;
const MIN_PROFIT = 2n * UNIT;
const SUBMISSION: ProofSubmissionCost = { gasLimit: 4_000_000n, maxFeePerGas: GWEI, recordsProof: true };
/** What a proof has to earn: the minimum, and a quarter of its gas. */
const TARGET = MIN_PROFIT + UNIT;
const EPOCH = EpochNumber(3);
const CONSTANTS = { ...EmptyL1RollupConstants, slotDuration: 24, ethereumSlotDuration: 12, epochDuration: 32 };
const [EPOCH_START, EPOCH_END] = getTimestampRangeForEpoch(EPOCH, CONSTANTS);
/** An exit with this deadline can still go after the proof of the whole epoch. */
const LATE = EPOCH_END + BigInt(PROVING_TIME_S);

/** AZTEC and ETH are worth the same here, there is no fee for the protocol, and L1 has checkpoints 1 to 9 of one epoch. */
describe('ExitMeasurement', () => {
  const [ours, other] = [EthAddress.random(), EthAddress.random()];

  let exits: TestExits;
  let receipts: Map<string, ExecutionReceipt>;
  let tips: CollectibleTip[];
  let coming: PlannedProof[];
  let submission: ProofSubmissionCost | undefined;
  let gasPrice: bigint;
  let now: bigint;
  let archive: string;
  let waitForFees: Promise<void>;
  let metrics: InMemoryMetrics;
  let measurement: ExitMeasurement;

  beforeEach(async () => {
    const ledger = AztecAddress.fromNumberUnsafe(2);
    exits = new TestExits({ l1ChainId: 31337, rollupVersion: 7, ledger, vault: EthAddress.random() });
    receipts = new Map();
    [tips, coming] = [[], []];
    submission = SUBMISSION;
    gasPrice = GWEI;
    now = EPOCH_START;
    archive = 'first';
    waitForFees = Promise.resolve();
    metrics = new InMemoryMetrics();
    measurement = new ExitMeasurement({
      ...exits,
      prover: { estimateDiscretionaryProofCost: () => Promise.resolve(submission) },
      pool: {
        getFeeMarket: async () => {
          await waitForFees;
          return { fees: { maxFeePerGas: gasPrice, maxPriorityFeePerGas: 0n }, maxFeePerGas: 1000n * GWEI };
        },
      },
      baseFees: ANY_BASE_FEE,
      maxSettlementGasPrice: 1000n * GWEI,
      isOurs: address => address.equals(ours),
      blockSource: { getL1Constants: () => Promise.resolve(CONSTANTS) },
      config: { minProfitWei: MIN_PROFIT, provingTimeS: PROVING_TIME_S },
      metrics: new ProofExitMetrics(metrics),
    });
    await measurement.start();
  });

  afterEach(async () => {
    await measurement.stop();
    await metrics.stop();
  });

  const getOutlook = (): ProofOutlook => ({
    state: {
      block: { number: 1n, hash: '0x' },
      nextBlock: { number: 2n, timestamp: now, baseFee: gasPrice },
      ethPerFeeAsset: ETH_PER_FEE_ASSET_PRECISION,
      isLatest: () => Promise.resolve(true),
      getProvenCheckpoint: () => Promise.resolve(CheckpointNumber(exits.proven)),
      getFirstProver: () => Promise.resolve(undefined),
      getArchiveRoot: () => Promise.resolve(Fr.ZERO),
      getEpoch: () => Promise.resolve(EPOCH),
      getVaultFunds: () => Promise.resolve(0n),
      getClaimable: () => Promise.resolve(0n),
      getTipFeeBps: () => Promise.resolve(0),
      getTipFeesBps: deadlines => Promise.resolve(new Map(deadlines.map(deadline => [deadline, 0]))),
      getExecutor: () => Promise.resolve('0x01'),
      getReceipt: (_, id) => Promise.resolve(receipts.get(id.toString())),
    },
    prices: {
      proven: CheckpointNumber(exits.proven),
      tips,
      funds: 10n ** 30n,
      getFixedCost: ({ gasLimit, maxFeePerGas }) => gasLimit * maxFeePerGas,
    },
    submission: tips.length > 0 ? submission : undefined,
    coming,
    landsAt: now + BigInt(PROVING_TIME_S),
    findPrefixes: ends => Promise.resolve(new Map(ends.map(end => [`${archive}:${end}`, makePrefix(end)]))),
  });

  const makePrefix = (toCheckpoint: number): EpochPrefix => ({
    key: `${archive}:${toCheckpoint}`,
    epoch: EPOCH,
    fromCheckpoint: CheckpointNumber(1),
    toCheckpoint: CheckpointNumber(toCheckpoint),
    endArchiveRoot: Fr.ZERO,
  });

  const measure = async () => {
    measurement.observe(getOutlook());
    await measurement.sync();
  };

  /** Adds a request that earns some units after its settlement when estimated execution gas costs are fully reimbursed. */
  const addExit = (checkpoint: number, units: number, terms: Parameters<TestExits['add']>[3] = {}): string =>
    exits.add(checkpoint, BigInt(units) * UNIT, GWEI, { deadline: LATE, ...terms });

  /** Adds a latency tip with which a proof lacks some units. */
  const addTip = (checkpoint: number, lackedUnits: number, id = Fr.random().toString()) => {
    const settlementCost = VAULT_GAS.settle.marginal * GWEI;
    const income = SUBMISSION.gasLimit * GWEI + TARGET - BigInt(lackedUnits) * UNIT + settlementCost;
    tips.push({
      id,
      checkpoint: CheckpointNumber(checkpoint),
      deadline: LATE,
      netAmount: income,
      income,
      settlementCost,
    });
  };

  const getCounts = async (name: string): Promise<Record<string, unknown>> => {
    const points = (await metrics.collect())[`aztec.relayer.proof_exit.${name}`] ?? [];
    return Object.fromEntries(
      points
        .filter(({ value }) => value !== 0)
        .map(({ attributes, value }) => [
          [attributes['aztec.status'], attributes['aztec.reason']].filter(Boolean).join(' ').replaceAll('_', ' '),
          value,
        ]),
    );
  };

  describe('counts a proof that latency tips do not pay for', () => {
    it.each([
      [4, [4], true],
      [4, [3, 1], true],
      [4, [3], false],
      [4, [1], false],
      [5, [3, 1], false],
      [5, [4, 3, 1], true],
    ])('that lacks %i, with exits worth %j: %s', async (lacked, values, isCounted) => {
      addTip(9, lacked);
      values.forEach((value, i) => addExit(i + 1, value));
      await measure();
      await expect(getCounts('proof_count')).resolves.toEqual(isCounted ? { all: 1 } : {});
      // Each exit is there whether or not they are enough.
      await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': values.length });
    });

    it('without any latency tip, with the cost that the prover says', async () => {
      submission = undefined;
      addExit(3, 7);
      await measure();
      await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': 1 });
      await expect(getCounts('proof_count')).resolves.toEqual({});
      submission = SUBMISSION;
      await measure();
      await expect(getCounts('proof_count')).resolves.toEqual({ all: 1 });
    });

    it('with the settlement of a request that has both tips only once', async () => {
      const settlementCost = VAULT_GAS.settle.marginal * GWEI;
      expect(settlementCost * 5n).toBeGreaterThanOrEqual(UNIT);
      addTip(9, 1);
      const ids = times(5, () => addExit(3, 0));
      await measure();
      await expect(getCounts('proof_count')).resolves.toEqual({});
      const tip = { ...tips[0], checkpoint: CheckpointNumber(3), income: settlementCost, netAmount: settlementCost };
      tips.push(...ids.map(id => ({ ...tip, id })));
      await measure();
      await expect(getCounts('proof_count')).resolves.toEqual({ all: 1 });
    });

    it('with no more exits than fit in a bundle', async () => {
      // A proof needs nine units with this gas.
      submission = { ...SUBMISSION, gasLimit: 5_600_000n };
      times(9, () => addExit(1, 1));
      await measure();
      await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': 9 });
      await expect(getCounts('proof_count')).resolves.toEqual({});
    });

    it('once, and another one only for the exits after it', async () => {
      addExit(3, 7);
      await measure();
      await measure();
      addExit(2, 7);
      addExit(5, 6);
      await measure();
      await expect(getCounts('proof_count')).resolves.toEqual({ all: 1 });
      addExit(5, 1);
      await measure();
      await expect(getCounts('proof_count')).resolves.toEqual({ all: 2 });
      await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': 4 });
    });

    it('again if a reorg takes the first one away', async () => {
      addExit(3, 7);
      await measure();
      archive = 'second';
      await measure();
      await expect(getCounts('proof_count')).resolves.toEqual({ all: 2 });
    });
  });

  describe('counts nothing', () => {
    it('for a proof that pays with latency tips alone, by the costs of today', async () => {
      addTip(4, 0);
      addExit(3, 7);
      await measure();
      await expect(getCounts('found_count')).resolves.toEqual({});
      await expect(getCounts('proof_count')).resolves.toEqual({});
      tips = [];
      addTip(4, 1);
      await measure();
      await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': 1 });
      await expect(getCounts('proof_count')).resolves.toEqual({ all: 1 });
    });

    it('for the exits of a proof that is coming, or before the epoch can be proven', async () => {
      addExit(3, 7);
      const proof = { key: 'coming', fromCheckpoint: CheckpointNumber(1), landsAt: 0n, cost: 0n };
      coming = [{ ...proof, toCheckpoint: CheckpointNumber(3) }];
      await measure();
      await expect(getCounts('found_count')).resolves.toEqual({});
      coming = [{ ...proof, toCheckpoint: CheckpointNumber(2) }];
      await measure();
      await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': 1 });
    });

    it('for an exit that loses money, however much the others earn', async () => {
      addExit(1, 7);
      addExit(1, 0, { relayTip: 0n });
      await measure();
      await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': 1 });
      await expect(getCounts('proof_count')).resolves.toEqual({ all: 1 });
    });

    it('for an exit without a tip, if its request pays for more gas than its transaction can use', async () => {
      const flags = RelayFlag.WITNESSES | RelayFlag.RESOLVED_ARGS | RelayFlag.EXPOSE_CONTEXT | RelayFlag.REQUIRE_PROVEN;
      const messages = times(8, () => ({ hash: new Fr(7n) }));
      const [maxArgsLen, maxTotalGasLimit] = [16_384, 1_367_784];
      expect(
        computeRequiredGasLimit({ maxArgsLen, fixedArgsLength: 32, flags, messageCount: 8 }, maxTotalGasLimit),
      ).toBeLessThan(BigInt(maxTotalGasLimit) - VAULT_GAS.settle.marginal);
      addExit(1, 0, { relayTip: 0n, maxArgsLen, maxTotalGasLimit, payload: { flags, messages } });
      await measure();
      await expect(getCounts('found_count')).resolves.toEqual({});
    });

    it('for an exit with a reimbursement shortfall, even when another exit covers settlement and gas', async () => {
      const relayTip = VAULT_GAS.settle.marginal * GWEI;
      addExit(1, 0, { relayTip, maxAztecPerGas: GWEI });
      addExit(1, 0, { relayTip, maxAztecPerGas: GWEI - 1n });

      await measure();

      await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': 1 });
    });

    it('for an exit whose request does not pay for the price of gas', async () => {
      addExit(1, 0, { maxAztecPerGas: GWEI - 1n });
      await measure();
      await expect(getCounts('found_count')).resolves.toEqual({});
    });

    it('for exits that the relayer would not send after a proof', async () => {
      addExit(1, 7, { payload: { flags: 0 } });
      addExit(1, 7, { executionAuthorityId: 1 });
      addExit(1, 7, { deadline: now + BigInt(PROVING_TIME_S) - 1n });
      exits.reserved.add(addExit(1, 7));
      exits.fromMempool.add(addExit(1, 7));
      await measure();
      await expect(getCounts('found_count')).resolves.toEqual({});
    });
  });

  it('tells the exits that would expire before the proof of their epoch from those that can wait', async () => {
    addExit(1, 7);
    addExit(2, 6, { deadline: LATE - 1n });
    await measure();
    await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': 1, 'would expire': 1 });
    await expect(getCounts('proof_count')).resolves.toEqual({ all: 1 });
    addExit(2, 1, { deadline: LATE - 1n });
    await measure();
    await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': 1, 'would expire': 2 });
    await expect(getCounts('proof_count')).resolves.toEqual({ all: 1, 'would expire': 1 });
  });

  describe('follows each exit until L1 shows what became of it', () => {
    const execute = (id: string, payee: EthAddress) => receipts.set(id, { payee, gasPayment: 1n });

    it('and whether waiting earned as much', async () => {
      const deadline = LATE - 1n;
      const [same, less, taken, late] = [1, 2, 3, 4].map(units => addExit(1, units, { deadline }));
      const gone = addExit(2, 5);
      await measure();
      await expect(getCounts('ended_count')).resolves.toEqual({});

      exits.proven = 1;
      execute(same, ours);
      execute(taken, other);
      await measure();
      await expect(getCounts('ended_count')).resolves.toEqual({ 'earned would expire': 1, 'others would expire': 1 });

      gasPrice = 3n * GWEI;
      execute(less, ours);
      exits.dropped.add(gone);
      now = LATE;
      await measure();
      expect([late, gone].every(id => !receipts.has(id))).toBe(true);
      const ended = {
        'earned would expire': 1,
        'others would expire': 1,
        'earned less would expire': 1,
        'expired would expire': 1,
      };
      await expect(getCounts('ended_count')).resolves.toEqual(ended);
      now = LATE + 1n;
      await measure();
      await measure();
      await expect(getCounts('ended_count')).resolves.toEqual({ ...ended, 'dropped can wait': 1 });
      const values = await getCounts('ended_value');
      expect(values['others would expire']).toBeCloseTo(0.003);
      expect(values['dropped can wait']).toBeCloseTo(0.005);
    });
  });

  it('does not make anybody wait or fail, and measures the next block after an error', async () => {
    const { promise, resolve, reject } = promiseWithResolvers<void>();
    waitForFees = promise;
    addExit(1, 7);
    measurement.observe(getOutlook());
    measurement.observe(getOutlook());
    reject(new Error('L1 is down'));
    await measurement.sync();
    await expect(getCounts('found_count')).resolves.toEqual({});
    resolve();
    waitForFees = Promise.resolve();
    await measure();
    await expect(getCounts('found_count')).resolves.toEqual({ 'can wait': 1 });
  });
});
