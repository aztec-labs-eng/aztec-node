import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { TransientArrays } from './transient_arrays.js';

describe('TransientArrays', () => {
  let transientArrays: TransientArrays;
  const contractA = AztecAddress.fromFieldUnsafe(new Fr(0xaa));
  const contractB = AztecAddress.fromFieldUnsafe(new Fr(0xbb));
  const slot = Fr.fromString('0x01');
  const otherSlot = Fr.fromString('0x02');

  beforeEach(() => {
    transientArrays = new TransientArrays();
  });

  it('returns 0 for an uninitialized array', () => {
    expect(transientArrays.len(contractA, slot)).toBe(0);
  });

  it('pushes, reads, and reports length', () => {
    expect(transientArrays.push(contractA, slot, [new Fr(5), new Fr(6)])).toBe(1);
    expect(transientArrays.len(contractA, slot)).toBe(1);
    expect(transientArrays.get(contractA, slot, 0)).toEqual([new Fr(5), new Fr(6)]);
  });

  it('pops the last element and throws when empty', () => {
    transientArrays.push(contractA, slot, [new Fr(1)]);
    transientArrays.push(contractA, slot, [new Fr(2)]);
    expect(transientArrays.pop(contractA, slot)).toEqual([new Fr(2)]);
    expect(transientArrays.len(contractA, slot)).toBe(1);
    transientArrays.pop(contractA, slot);
    expect(() => transientArrays.pop(contractA, slot)).toThrow('empty');
  });

  it('overwrites with set and validates bounds on get/set/remove', () => {
    transientArrays.push(contractA, slot, [new Fr(1)]);
    transientArrays.set(contractA, slot, 0, [new Fr(99)]);
    expect(transientArrays.get(contractA, slot, 0)).toEqual([new Fr(99)]);
    expect(() => transientArrays.get(contractA, slot, 1)).toThrow('out of bounds');
    expect(() => transientArrays.set(contractA, slot, 1, [new Fr(0)])).toThrow('out of bounds');
    expect(() => transientArrays.remove(contractA, slot, 1)).toThrow('out of bounds');
  });

  it('removes a middle element and shifts the remainder', () => {
    transientArrays.push(contractA, slot, [new Fr(7)]);
    transientArrays.push(contractA, slot, [new Fr(8)]);
    transientArrays.push(contractA, slot, [new Fr(9)]);
    transientArrays.remove(contractA, slot, 1);
    expect(transientArrays.len(contractA, slot)).toBe(2);
    expect(transientArrays.get(contractA, slot, 0)).toEqual([new Fr(7)]);
    expect(transientArrays.get(contractA, slot, 1)).toEqual([new Fr(9)]);
  });

  it('clears an array', () => {
    transientArrays.push(contractA, slot, [new Fr(1)]);
    transientArrays.clear(contractA, slot);
    expect(transientArrays.len(contractA, slot)).toBe(0);
  });

  it('isolates the same slot across different contracts', () => {
    transientArrays.push(contractA, slot, [new Fr(10)]);
    transientArrays.push(contractB, slot, [new Fr(20)]);
    expect(transientArrays.len(contractA, slot)).toBe(1);
    expect(transientArrays.len(contractB, slot)).toBe(1);
    expect(transientArrays.get(contractA, slot, 0)).toEqual([new Fr(10)]);
    expect(transientArrays.get(contractB, slot, 0)).toEqual([new Fr(20)]);
  });

  it('isolates different slots within the same contract', () => {
    transientArrays.push(contractA, slot, [new Fr(10)]);
    transientArrays.push(contractA, otherSlot, [new Fr(20)]);
    expect(transientArrays.get(contractA, slot, 0)).toEqual([new Fr(10)]);
    expect(transientArrays.get(contractA, otherSlot, 0)).toEqual([new Fr(20)]);
  });
});
