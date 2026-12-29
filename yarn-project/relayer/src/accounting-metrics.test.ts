import { sum } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { numberToHex } from 'viem';

import { type AccountedBlock, AccountingTotals, type FeeRoute, type FeeType } from './accounting-ledger.js';
import type { AccountingSnapshot } from './accounting-tracker.js';
import { AccountingMetrics } from './metrics.js';

describe('AccountingMetrics', () => {
  const ETH = 10n ** 18n;

  let snapshot: AccountingSnapshot | undefined;
  let metrics: InMemoryMetrics;

  beforeEach(() => {
    snapshot = undefined;
    metrics = new InMemoryMetrics();
    new AccountingMetrics(metrics, () => snapshot);
  });

  afterEach(() => metrics.stop());

  const makeSnapshot = (blocks: Partial<AccountedBlock>[]): AccountingSnapshot => {
    const totals = new AccountingTotals();
    for (const content of blocks) {
      const id = { number: 1, hash: numberToHex(1, { size: 32 }), timestamp: 100n };
      totals.add({ ...id, earned: {}, collected: { aztec: 0n, wei: 0n }, transactions: [], unpaid: [], ...content });
    }
    return {
      asOf: 1234n,
      windows: [
        { window: '7d', isComplete: true, totals },
        { window: '30d', isComplete: false, totals },
      ],
    };
  };

  /** Returns the values of a metric in a window by the value of an attribute, and the sum of those with the same one. */
  const getValues = async (name: string, attribute = 'aztec.window', window = '7d') => {
    const { [`aztec.relayer.${name}`]: points = [] } = await metrics.collect();
    const values: Record<string, number> = {};
    for (const { attributes, value } of points.filter(point => point.attributes['aztec.window'] === window)) {
      const key = String(attributes[attribute]);
      values[key] = (values[key] ?? 0) + Number(value);
    }
    return values;
  };

  it('only says that nothing is complete while it knows nothing', async () => {
    const exported = await metrics.collect();
    expect(exported['aztec.relayer.window.complete'].map(({ value }) => value)).toEqual([0, 0]);
    expect(exported['aztec.relayer.window.earned']).toBeUndefined();
  });

  it('exports each part of the sums with a zero if there was nothing', async () => {
    snapshot = makeSnapshot([]);
    const components = { ['gas_reimbursement']: 0, ['execution_tip']: 0, ['latency_tip']: 0 };
    await expect(getValues('window.earned', 'aztec.component')).resolves.toEqual(components);
    await expect(getValues('window.earned_aztec', 'aztec.component')).resolves.toEqual(components);
    await expect(getValues('window.fees', 'aztec.l1.tx_type')).resolves.toEqual({
      execution: 0,
      settle: 0,
      collect: 0,
      ['discretionary_proof']: 0,
      ['mandatory_proof']: 0,
    });
    for (const name of ['collected', 'collected_aztec', 'unpaid', 'unpaid_count']) {
      await expect(getValues(`window.${name}`)).resolves.toEqual({ ['7d']: 0 });
    }
  });

  it.each([
    { payout: 'nothing', earned: [0n, 0n, 0n], proofFee: 0n, margin: -0.1 },
    { payout: 'a settlement and a tip', earned: [80n, 10n, 30n], proofFee: 5n, margin: 0.015 },
  ])(
    'gives a margin of $margin ETH for an execution of 0.1 that gets $payout',
    async ({ earned, proofFee, margin }) => {
      const toWei = (thousandths: bigint) => (thousandths * ETH) / 1000n;
      // At 0.001 ETH for each AZTEC.
      const [gasReimbursement, executionTip, latencyTip] = earned.map(eth => ({ aztec: eth * ETH, wei: toWei(eth) }));
      const account = { sender: EthAddress.fromNumber(1), hash: numberToHex(1), route: 'ordinary' } as const;
      const transaction = { ...account, status: 'success' } as const;
      const execution = [{ ...transaction, nonce: 1, type: 'execution', cost: toWei(100n) } as const];
      const proofs = [
        { ...transaction, nonce: 2, type: 'discretionary_proof', cost: toWei(proofFee) } as const,
        { ...transaction, nonce: 3, type: 'mandatory_proof', cost: toWei(4000n) } as const,
      ];
      snapshot = makeSnapshot([
        { transactions: [...execution, ...proofs] },
        {
          earned: {
            ['gas_reimbursement']: gasReimbursement,
            ['execution_tip']: executionTip,
            ['latency_tip']: latencyTip,
          },
        },
        // Does not change the margin.
        { collected: latencyTip },
      ]);
      const income = sum(Object.values(await getValues('window.earned', 'aztec.component')));
      const { ['mandatory_proof']: mandatory, ...fees } = await getValues('window.fees', 'aztec.l1.tx_type');
      expect(mandatory).toBeCloseTo(4);
      expect(income - sum(Object.values(fees))).toBeCloseTo(margin, 10);
    },
  );

  it('counts the fees of a transaction whatever its route is', async () => {
    const account = { sender: EthAddress.fromNumber(1), status: 'success' } as const;
    const kinds: { type: FeeType; route: FeeRoute }[] = [
      { type: 'execution', route: 'private' },
      { type: 'execution', route: 'bundle' },
      { type: 'discretionary_proof', route: 'private' },
      { type: 'discretionary_proof', route: 'bundle' },
      { type: 'mandatory_proof', route: 'private' },
      { type: 'mandatory_proof', route: 'bundle' },
    ];
    const transactions = kinds.map((kind, nonce) => ({
      ...account,
      ...kind,
      nonce,
      hash: numberToHex(nonce),
      cost: ETH,
    }));
    snapshot = makeSnapshot([{ transactions }]);
    await expect(getValues('window.fees', 'aztec.route')).resolves.toEqual({ ordinary: 0, private: 3, bundle: 3 });
  });

  it('says until when the sums are, and which windows are complete', async () => {
    snapshot = makeSnapshot([]);
    const exported = await metrics.collect();
    expect(exported['aztec.relayer.accounting.as_of']).toMatchObject([{ value: 1234 }]);
    await expect(getValues('window.complete')).resolves.toEqual({ ['7d']: 1 });
    await expect(getValues('window.complete', 'aztec.window', '30d')).resolves.toEqual({ ['30d']: 0 });
  });
});
