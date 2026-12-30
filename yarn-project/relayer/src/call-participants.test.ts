import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Hex, concat, getAddress, numberToHex, padHex } from 'viem';

import { CallParticipants, type RawLog } from './call-participants.js';
import { TRANSFER_BATCH_TOPIC, TRANSFER_SINGLE_TOPIC, TRANSFER_TOPIC } from './test/bytecode.js';

const randomAddress = () => EthAddress.random().toString();
const toWord = (value: Hex) => padHex(value, { size: 32 });

describe('CallParticipants', () => {
  const [emitter, operator, from, to] = times(4, randomAddress);
  const one = numberToHex(1, { size: 32 });

  const collect = (logs: unknown[], max = 100) => {
    const participants = new CallParticipants(max);
    logs.forEach(log => participants.addLog(log as RawLog));
    return participants;
  };
  const expectParticipants = (logs: RawLog[], expected: Hex[]) =>
    expect(collect(logs).toArray().sort()).toEqual([...expected].sort());

  it.each([
    { name: 'ERC-20', topics: [TRANSFER_TOPIC, toWord(from), toWord(to)], data: one },
    { name: 'ERC-721', topics: [TRANSFER_TOPIC, toWord(from), toWord(to), one], data: '0x' as const },
    {
      name: 'ERC-1155 single',
      topics: [TRANSFER_SINGLE_TOPIC, toWord(operator), toWord(from), toWord(to)],
      data: concat([one, one]),
    },
    {
      name: 'ERC-1155 batch',
      topics: [TRANSFER_BATCH_TOPIC, toWord(operator), toWord(from), toWord(to)],
      data: '0x' as const,
    },
  ])('finds the contract, the sender and the recipient of a transfer of $name', ({ topics, data }) => {
    expectParticipants([{ address: emitter, topics, data }], [emitter, from, to]);
  });

  it('finds the addresses that a token did not index', () => {
    const data = concat([toWord(from), toWord(to), one]);
    const plain = collect([{ address: emitter, topics: [TRANSFER_TOPIC], data }]);
    expect([emitter, from, to].every(address => plain.has(address))).toBe(true);

    const single = { address: emitter, topics: [TRANSFER_SINGLE_TOPIC, toWord(operator)], data };
    expect([from, to].every(address => collect([single]).has(address))).toBe(true);
  });

  it('does not take the address that marks transfers of ETH for a contract', () => {
    const topics = [TRANSFER_TOPIC, toWord(from), toWord(to)];
    const markers = [
      '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      '0xfffffffffffffffffffffffffffffffffffffffe',
    ] as const;
    expectParticipants(
      markers.map(address => ({ address, topics, data: one })),
      [from, to],
    );
  });

  it('has each address once, whatever its case', () => {
    const log = { topics: [], data: '0x' } as const;
    expectParticipants(
      [
        { ...log, address: getAddress(emitter) },
        { ...log, address: emitter },
      ],
      [emitter],
    );
    expect(collect([{ ...log, address: emitter }]).has(getAddress(emitter))).toBe(true);
  });

  it('finds the addresses of the other logs if a contract emits odd ones', () => {
    const odd: RawLog[] = [
      { address: emitter, topics: [], data: '0x' },
      { address: emitter, topics: [TRANSFER_TOPIC], data: '0x' },
      { address: emitter, topics: [TRANSFER_TOPIC], data: '0x1234' },
      { address: emitter, topics: [TRANSFER_SINGLE_TOPIC, one], data: '0x' },
      { address: emitter, topics: [one, one, one, one], data: numberToHex(0, { size: 1000 }) },
    ];
    const real = { address: operator, topics: [TRANSFER_TOPIC, toWord(from), toWord(to)], data: one };
    const participants = collect([...odd, real, ...odd]);
    expect([emitter, operator, from, to].every(address => participants.has(address))).toBe(true);
  });

  it('finds the address in a topic that has something else in its other bytes', () => {
    const dirty = concat([numberToHex(2n ** 96n - 1n, { size: 12 }), to]);
    const log = { address: emitter, topics: [TRANSFER_TOPIC, toWord(from), dirty], data: one };
    expect(collect([log]).has(to)).toBe(true);
  });

  it('stops at the limit, and says so', () => {
    const addresses = times(1000, randomAddress);
    const logs = addresses.map(address => ({ address, topics: [], data: '0x' as const }));
    expect(collect(logs, 1000).isOverLimit).toBe(false);
    const limited = collect(logs, 10);
    expect(limited.isOverLimit).toBe(true);
    expect(limited.toArray().length).toBeLessThan(20);
  });

  it.each([
    { name: 'its address', log: { address: '0x12', topics: [], data: '0x' } },
    { name: 'its topics', log: { address: emitter, data: '0x' } },
    { name: 'a whole topic', log: { address: emitter, topics: [TRANSFER_TOPIC, '0x12'], data: '0x' } },
    { name: 'its data', log: { address: emitter, topics: [] } },
  ])('does not accept a log from the L1 RPC without $name', ({ log }) => {
    expect(() => collect([log])).toThrow('not a log');
  });
});
