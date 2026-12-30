import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jest } from '@jest/globals';

import { EphemeralArrays } from './ephemeral_arrays.js';

const SLOT_ZERO_ERROR = 'Ephemeral array slot 0 cannot be used';

describe('EphemeralArrays', () => {
  let ephemeralArrays: EphemeralArrays;
  const slot = Fr.fromString('0x01');
  const otherSlot = Fr.fromString('0x02');

  beforeEach(() => {
    ephemeralArrays = new EphemeralArrays();
  });

  describe('len', () => {
    it('returns 0 for uninitialized array', () => {
      expect(ephemeralArrays.len(slot)).toBe(0);
    });

    it('throws at slot zero', () => {
      expect(() => ephemeralArrays.len(Fr.ZERO)).toThrow(SLOT_ZERO_ERROR);
    });
  });

  describe('push', () => {
    it('appends element and returns new length', () => {
      const newLen = ephemeralArrays.push(slot, [new Fr(5), new Fr(6)]);
      expect(newLen).toBe(1);
      expect(ephemeralArrays.len(slot)).toBe(1);
    });

    it('appends multiple elements', () => {
      ephemeralArrays.push(slot, [new Fr(5)]);
      ephemeralArrays.push(slot, [new Fr(6)]);
      expect(ephemeralArrays.len(slot)).toBe(2);
    });

    it('throws at slot zero', () => {
      expect(() => ephemeralArrays.push(Fr.ZERO, [new Fr(5)])).toThrow(SLOT_ZERO_ERROR);
    });
  });

  describe('get', () => {
    it('retrieves pushed element', () => {
      ephemeralArrays.push(slot, [new Fr(5), new Fr(6)]);
      const result = ephemeralArrays.get(slot, 0);
      expect(result).toEqual([new Fr(5), new Fr(6)]);
    });

    it('retrieves elements at different indices', () => {
      ephemeralArrays.push(slot, [new Fr(1)]);
      ephemeralArrays.push(slot, [new Fr(2)]);
      ephemeralArrays.push(slot, [new Fr(3)]);
      expect(ephemeralArrays.get(slot, 0)).toEqual([new Fr(1)]);
      expect(ephemeralArrays.get(slot, 1)).toEqual([new Fr(2)]);
      expect(ephemeralArrays.get(slot, 2)).toEqual([new Fr(3)]);
    });

    it('throws on out of bounds index', () => {
      expect(() => ephemeralArrays.get(slot, 0)).toThrow('out of bounds');
    });

    it('throws on index equal to length', () => {
      ephemeralArrays.push(slot, [new Fr(1)]);
      expect(() => ephemeralArrays.get(slot, 1)).toThrow('out of bounds');
    });

    it('throws at slot zero', () => {
      expect(() => ephemeralArrays.get(Fr.ZERO, 0)).toThrow(SLOT_ZERO_ERROR);
    });
  });

  describe('set', () => {
    it('overwrites element at index', () => {
      ephemeralArrays.push(slot, [new Fr(1)]);
      ephemeralArrays.set(slot, 0, [new Fr(99)]);
      expect(ephemeralArrays.get(slot, 0)).toEqual([new Fr(99)]);
    });

    it('throws on out of bounds index', () => {
      expect(() => ephemeralArrays.set(slot, 0, [new Fr(1)])).toThrow('out of bounds');
    });

    it('throws at slot zero', () => {
      expect(() => ephemeralArrays.set(Fr.ZERO, 0, [new Fr(1)])).toThrow(SLOT_ZERO_ERROR);
    });
  });

  describe('pop', () => {
    it('removes and returns last element', () => {
      ephemeralArrays.push(slot, [new Fr(1)]);
      ephemeralArrays.push(slot, [new Fr(2)]);
      const popped = ephemeralArrays.pop(slot);
      expect(popped).toEqual([new Fr(2)]);
      expect(ephemeralArrays.len(slot)).toBe(1);
    });

    it('throws on empty array', () => {
      expect(() => ephemeralArrays.pop(slot)).toThrow('empty');
    });

    it('throws at slot zero', () => {
      expect(() => ephemeralArrays.pop(Fr.ZERO)).toThrow(SLOT_ZERO_ERROR);
    });
  });

  describe('remove', () => {
    it('removes last element without shifting', () => {
      ephemeralArrays.push(slot, [new Fr(1)]);
      ephemeralArrays.push(slot, [new Fr(2)]);
      ephemeralArrays.remove(slot, 1);
      expect(ephemeralArrays.len(slot)).toBe(1);
      expect(ephemeralArrays.get(slot, 0)).toEqual([new Fr(1)]);
    });

    it('removes middle element and shifts remaining', () => {
      ephemeralArrays.push(slot, [new Fr(7)]);
      ephemeralArrays.push(slot, [new Fr(8)]);
      ephemeralArrays.push(slot, [new Fr(9)]);
      ephemeralArrays.remove(slot, 1);
      expect(ephemeralArrays.len(slot)).toBe(2);
      expect(ephemeralArrays.get(slot, 0)).toEqual([new Fr(7)]);
      expect(ephemeralArrays.get(slot, 1)).toEqual([new Fr(9)]);
    });

    it('removes first element and shifts all', () => {
      ephemeralArrays.push(slot, [new Fr(7)]);
      ephemeralArrays.push(slot, [new Fr(8)]);
      ephemeralArrays.push(slot, [new Fr(9)]);
      ephemeralArrays.remove(slot, 0);
      expect(ephemeralArrays.len(slot)).toBe(2);
      expect(ephemeralArrays.get(slot, 0)).toEqual([new Fr(8)]);
      expect(ephemeralArrays.get(slot, 1)).toEqual([new Fr(9)]);
    });

    it('throws on out of bounds index', () => {
      expect(() => ephemeralArrays.remove(slot, 0)).toThrow('out of bounds');
    });

    it('throws at slot zero', () => {
      expect(() => ephemeralArrays.remove(Fr.ZERO, 0)).toThrow(SLOT_ZERO_ERROR);
    });
  });

  describe('clear', () => {
    it('removes all elements', () => {
      ephemeralArrays.push(slot, [new Fr(1)]);
      ephemeralArrays.push(slot, [new Fr(2)]);
      ephemeralArrays.clear(slot);
      expect(ephemeralArrays.len(slot)).toBe(0);
    });

    it('throws at slot zero', () => {
      expect(() => ephemeralArrays.clear(Fr.ZERO)).toThrow(SLOT_ZERO_ERROR);
    });
  });

  describe('allocateSlot', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('skips slot zero', () => {
      jest.spyOn(Fr, 'random').mockReturnValueOnce(Fr.ZERO).mockReturnValueOnce(slot);
      expect(ephemeralArrays.allocateSlot()).toEqual(slot);
    });

    it('skips slots that hold an array', () => {
      ephemeralArrays.push(slot, [new Fr(1)]);
      jest.spyOn(Fr, 'random').mockReturnValueOnce(slot).mockReturnValueOnce(otherSlot);
      expect(ephemeralArrays.allocateSlot()).toEqual(otherSlot);
    });
  });

  describe('slot isolation', () => {
    it('different slots are independent', () => {
      ephemeralArrays.push(slot, [new Fr(10)]);
      ephemeralArrays.push(otherSlot, [new Fr(20)]);
      expect(ephemeralArrays.len(slot)).toBe(1);
      expect(ephemeralArrays.len(otherSlot)).toBe(1);
      expect(ephemeralArrays.get(slot, 0)).toEqual([new Fr(10)]);
      expect(ephemeralArrays.get(otherSlot, 0)).toEqual([new Fr(20)]);
    });
  });
});
