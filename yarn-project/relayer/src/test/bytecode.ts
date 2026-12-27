import { type Hex, concat, numberToHex, padHex, size, toEventSelector } from 'viem';

// Pieces of code that leave nothing on the stack, to be joined with `concat`.

const pushWord = (word: Hex): Hex => concat(['0x7f', padHex(word, { size: 32 })]);
const pushAddress = (address: Hex): Hex => concat(['0x73', address]);

/** Calls an address with some value and a zero input of some length. Goes on if the call fails. */
export function callCode(to: Hex, { value = 0, inputSize = 0 } = {}): Hex {
  const args: Hex[] = [
    '0x5f5f',
    '0x63',
    numberToHex(inputSize, { size: 4 }),
    '0x5f',
    '0x60',
    numberToHex(value, { size: 1 }),
  ];
  return concat([...args, pushAddress(to), '0x5af150']);
}

export function delegateCallCode(to: Hex): Hex {
  return concat(['0x5f5f5f5f', pushAddress(to), '0x5af450']);
}

/** Creates a contract with code that is up to 32 bytes long. */
export function createCode(initCode: Hex, value = 0): Hex {
  const length = numberToHex(size(initCode), { size: 1 });
  return concat([
    pushWord(padHex(initCode, { dir: 'right', size: 32 })),
    '0x5f52',
    '0x60',
    length,
    '0x5f',
    '0x60',
    numberToHex(value, { size: 1 }),
    '0xf050',
  ]);
}

export function selfDestructCode(recipient: Hex): Hex {
  return concat([pushAddress(recipient), '0xff']);
}

/** Uses gas until no more than some is left. Has to be the first piece, since it jumps to its start. */
export function burnGasCode(gasLeft: number): Hex {
  return concat(['0x5b63', numberToHex(gasLeft, { size: 4 }), '0x5a115f57']);
}

/** Emits a log whose data has the given words, plus any number of bytes. */
export function logCode(topics: Hex[], words: Hex[] = [], extraBytes = 0): Hex {
  const stores = words.map((word, i) => concat([pushWord(word), '0x61', numberToHex(i * 32, { size: 2 }), '0x52']));
  const dataSize = numberToHex(words.length * 32 + extraBytes, { size: 2 });
  return concat([
    ...stores,
    ...[...topics].reverse().map(pushWord),
    '0x61',
    dataSize,
    '0x5f',
    numberToHex(0xa0 + topics.length, { size: 1 }),
  ]);
}

export const TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)');
export const TRANSFER_SINGLE_TOPIC = toEventSelector('TransferSingle(address,address,address,uint256,uint256)');
export const TRANSFER_BATCH_TOPIC = toEventSelector('TransferBatch(address,address,address,uint256[],uint256[])');
