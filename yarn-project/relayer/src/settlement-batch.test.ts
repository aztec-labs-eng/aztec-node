import { sumBigint } from '@aztec-labs/foundation/bigint';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RELAY_VAULT_ABI } from '@aztec-labs/relay-lib';
import {
  type Hex,
  type Log,
  decodeFunctionData,
  encodeAbiParameters,
  getAbiItem,
  padHex,
  parseAbiParameters,
  toEventSelector,
} from 'viem';

import { type ReadySettlement, buildSettlementBatch, getWorthwhile, selectBatch } from './settlement-batch.js';
import { makeRelayCore } from './test/requests.js';

const AZTEC = 10n ** 18n;
const ITEM_GAS = 100_000n;

describe('settlement batches', () => {
  const vault = EthAddress.random();
  const [payee, otherPayee] = [EthAddress.fromNumber(1), EthAddress.fromNumber(2)];
  // With one AZTEC per ETH and one wei per gas, an item costs as many base units as gas.
  const ethPerFeeAsset = 10n ** 12n;
  const gasPrice = 1n;

  let items: ReadySettlement[];
  /** Whether the vault settles some requests together. */
  let isAccepted: (ids: string[]) => boolean;
  let simulated: string[][];
  let refused: string[];
  /** Addresses that a batch cannot pay. */
  let unpayable: EthAddress[];

  beforeEach(() => {
    items = [];
    isAccepted = () => true;
    simulated = [];
    refused = [];
    unpayable = [];
  });

  const addItem = (income: bigint, { to = payee, gasUsed = ITEM_GAS } = {}): ReadySettlement => {
    const item: ReadySettlement = {
      id: Fr.random(),
      core: makeRelayCore(undefined, {}),
      witness: { epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex: BigInt(items.length), path: [] },
      payments: [{ role: 'payee', beneficiary: to, amount: income }],
      income,
      gasUsed,
      createdAt: 0n,
    };
    items.push(item);
    return item;
  };

  /** Finds the items of a call by their leaves, which are all different. */
  const decode = (data: Hex): ReadySettlement[] => {
    const call = decodeFunctionData({ abi: RELAY_VAULT_ABI, data });
    if (call.functionName !== 'settle') {
      throw new Error(`Unexpected call to ${call.functionName}`);
    }
    return call.args[0].map(({ paymentWitness }) => items[Number(paymentWitness.leafIndex)]);
  };

  const makeLog = ({ id, income, payments }: ReadySettlement): Log => {
    const event = getAbiItem({ abi: RELAY_VAULT_ABI, name: 'RequestSettled' });
    const topics: Log['topics'] = [
      toEventSelector(event),
      id.toString(),
      padHex('0x'),
      padHex(payments[0].beneficiary.toString()),
    ];
    const types = parseAbiParameters('uint96, uint80, uint128');
    const data = encodeAbiParameters(types, [income, 0n, 0n]);
    const position = {
      blockHash: null,
      blockNumber: null,
      logIndex: null,
      transactionHash: null,
      transactionIndex: null,
    };
    return { address: vault.toString(), topics, data, removed: false, ...position };
  };

  const simulate = (data: Hex) => {
    const batch = decode(data);
    const ids = batch.map(({ id }) => id.toString());
    simulated.push(ids);
    const gasUsed = sumBigint(batch.map(item => item.gasUsed));
    const fees = { maxFeePerGas: gasPrice, maxPriorityFeePerGas: 0n };
    const tx = { sender: payee.toString(), to: vault.toString(), data, gasLimit: gasUsed, ...fees };
    const call = { tx, cost: gasUsed * gasPrice, logs: batch.map(makeLog) };
    return Promise.resolve(isAccepted(ids) ? call : undefined);
  };

  const build = async (selected = items) => {
    const isOurs = (address: EthAddress) => address.equals(payee) || address.equals(otherPayee);
    const onRefused = ({ id }: ReadySettlement) => refused.push(id.toString());
    const canPay = (address: EthAddress) => !unpayable.some(other => other.equals(address));
    const batch = await buildSettlementBatch(selected, { simulate, ethPerFeeAsset, vault, isOurs, canPay, onRefused });
    return batch && { ...batch, ids: batch.items.map(({ id }) => id.toString()) };
  };

  it('keeps together the requests of each payee', async () => {
    const [a, b, c] = [addItem(AZTEC, { to: otherPayee }), addItem(AZTEC), addItem(AZTEC, { to: otherPayee })];
    const batch = await build();
    expect(batch!.ids[0]).toEqual(b.id.toString());
    expect(new Set(batch!.ids.slice(1))).toEqual(new Set([a, c].map(({ id }) => id.toString())));
    expect(batch!.income).toEqual(3n * AZTEC);
  });

  it.each([0, 5, 15])('settles all the others if number %i always fails', async index => {
    const all = times(16, () => addItem(AZTEC).id.toString());
    isAccepted = ids => !ids.includes(all[index]);
    const batch = await build();
    expect(batch!.ids).toEqual(all.filter((_, i) => i !== index));
    // Once some others work, it cannot tell if the bad one fails because of them.
    expect(refused).toEqual(index === 0 ? [all[index]] : []);
    // It looks for the bad one by halves, and does not try all of them.
    expect(simulated.length).toBeLessThan(12);
  });

  it('settles a part of what does not work together', async () => {
    times(8, () => addItem(AZTEC));
    isAccepted = ids => ids.length <= 4;
    await expect(build()).resolves.toMatchObject({ income: 4n * AZTEC });
    expect(refused).toEqual([]);
  });

  it('finds nothing if the vault rejects all of them', async () => {
    const all = times(3, () => addItem(AZTEC).id.toString());
    isAccepted = () => false;
    await expect(build()).resolves.toBeUndefined();
    expect(new Set(refused)).toEqual(new Set(all));
  });

  it('leaves out what does not pay for its share, and simulates the rest again', async () => {
    const good = addItem(AZTEC).id.toString();
    addItem(ITEM_GAS / 2n);
    await expect(build()).resolves.toMatchObject({ ids: [good] });
    expect(simulated.at(-1)).toEqual([good]);
  });

  it('leaves out a request if its last simulation pays someone who cannot be paid, whatever it paid before', async () => {
    const good = addItem(AZTEC).id.toString();
    const stranger = EthAddress.random();
    const changed = addItem(AZTEC);
    unpayable = [stranger];
    // What the operator gets is a tip, and the other payment is only in the logs of the batch.
    items[1] = { ...changed, payments: [{ role: 'payee', beneficiary: stranger, amount: 1n }] };
    await expect(build([items[0], changed])).resolves.toMatchObject({ ids: [good] });
    expect(simulated).toHaveLength(2);
    expect(simulated.at(-1)).toEqual([good]);
  });

  it('sends nothing if none pays for its share', async () => {
    times(3, () => addItem(ITEM_GAS - 1n));
    await expect(build()).resolves.toBeUndefined();
  });

  it('does not let requests that cost too much hold back those that pay', async () => {
    const expensive = times(60, () => addItem((ITEM_GAS * 20n * 3n) / 4n, { gasUsed: ITEM_GAS * 20n }));
    const cheap = times(5, () => addItem(ITEM_GAS * 2n).id.toString());
    const worthwhile = getWorthwhile(items, gasPrice, ethPerFeeAsset);
    expect(worthwhile.length).toBeGreaterThan(expensive.length);
    const batch = await build(selectBatch(worthwhile));
    expect(new Set(batch!.ids)).toEqual(new Set(cheap));
  });

  it('only builds batches with what may be worth it, up to what fits, and the best first', () => {
    times(200, i => addItem(AZTEC + BigInt(i)));
    addItem(1n);
    const worthwhile = getWorthwhile(items, gasPrice, ethPerFeeAsset);
    expect(worthwhile).toHaveLength(200);
    const selected = selectBatch(worthwhile);
    expect(selected.length).toBeGreaterThan(10);
    expect(selected.length).toBeLessThan(200);
    expect(selected[0].income).toEqual(AZTEC + 199n);
  });
});
