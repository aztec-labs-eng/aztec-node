import { type Hex, concat, numberToHex, size } from 'viem';

/** Returns the code of a contract that answers every call with the same data. */
export function makeRawContract(status: 'success' | 'failure', data: Hex): Hex {
  // PUSH2 length, DUP1, PUSH1 10, PUSH0, CODECOPY, PUSH0, and RETURN or REVERT.
  return concat([
    '0x61',
    numberToHex(size(data), { size: 2 }),
    '0x80600a5f395f',
    status === 'success' ? '0xf3' : '0xfd',
    data,
  ]);
}

/** Returns the code of a contract that answers every call with many zeros. */
export function makeLongContract(status: 'success' | 'failure', length: number): Hex {
  return concat(['0x62', numberToHex(length, { size: 3 }), '0x5f', status === 'success' ? '0xf3' : '0xfd']);
}
