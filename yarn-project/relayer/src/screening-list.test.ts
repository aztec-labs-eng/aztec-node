import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { getAddress } from 'viem';

import { parseScreeningList } from './screening-list.js';

describe('parseScreeningList', () => {
  const [a, b, c] = [EthAddress.random(), EthAddress.random(), EthAddress.random()].map(address => address.toString());

  it('reads one address per line, in any case, with comments and empty lines', () => {
    const content = `\uFEFF# A list\r\n${a}\r\n\r\n  ${getAddress(b)}  # someone\n${c}\n${a}`;
    expect([...parseScreeningList(content)]).toEqual([a, b, c]);
  });

  it.each([
    { name: 'something else', line: 'secret-value' },
    { name: 'an address that is too short', line: a.slice(0, -1) },
    { name: 'two addresses', line: `${b},${c}` },
    { name: 'an address without its prefix', line: b.slice(2) },
    {
      name: 'an address with a wrong checksum',
      line: '0xD8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
    },
  ])('does not accept a list that has $name', ({ line }) => {
    expect(() => parseScreeningList(`${a}\n${line}\n`)).toThrow('line 2');
    expect(() => parseScreeningList(`${a}\n${line}\n`)).not.toThrow(line);
  });

  it('does not accept a list without addresses', () => {
    expect(() => parseScreeningList('')).toThrow('no addresses');
    expect(() => parseScreeningList(`# ${a}\n`)).toThrow('no addresses');
  });
});
