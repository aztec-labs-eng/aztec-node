import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AbiType } from '@aztec-labs/stdlib/abi';
import { ephemeralArrayOf } from '@aztec-labs/stdlib/testing';

import { EphemeralArrayService } from './ephemeral_array_service.js';
import {
  copyEphemeralArrays,
  extractEphemeralArrayContents,
  storeEphemeralArrayContents,
} from './ephemeral_array_values.js';

const field: AbiType = { kind: 'field' };

const optionOf = (value: AbiType): AbiType => ({
  kind: 'struct',
  path: 'std::option::Option',
  fields: [
    { name: '_is_some', type: { kind: 'boolean' } },
    { name: '_value', type: value },
  ],
});

const boundedVecOf = (element: AbiType, maxLength: number): AbiType => ({
  kind: 'struct',
  path: 'std::collections::bounded_vec::BoundedVec',
  fields: [
    { name: 'storage', type: { kind: 'array', length: maxLength, type: element } },
    { name: 'len', type: { kind: 'integer', sign: 'unsigned', width: 32 } },
  ],
});

const fields = (...values: number[]) => values.map(value => new Fr(value));

describe('ephemeral array values', () => {
  let from: EphemeralArrayService;
  let to: EphemeralArrayService;

  beforeEach(() => {
    from = new EphemeralArrayService();
    to = new EphemeralArrayService();
  });

  describe('copyEphemeralArrays', () => {
    it('copies each array into the destination store', () => {
      const slot = from.newArray([fields(1), fields(2)]);

      const [copiedSlot] = copyEphemeralArrays([ephemeralArrayOf(field)], [slot], from, to);

      expect(to.readArrayAt(copiedSlot)).toEqual([fields(1), fields(2)]);
    });

    it('copies an array that holds no elements', () => {
      const [copiedSlot] = copyEphemeralArrays([ephemeralArrayOf(field)], [Fr.random()], from, to);

      expect(to.readArrayAt(copiedSlot)).toEqual([]);
    });

    it('keeps the copy independent from the original', () => {
      const slot = from.newArray([fields(1)]);

      const [copiedSlot] = copyEphemeralArrays([ephemeralArrayOf(field)], [slot], from, to);
      to.push(copiedSlot, fields(2));
      to.set(copiedSlot, 0, fields(3));

      expect(from.readArrayAt(slot)).toEqual([fields(1)]);
    });

    it('does not make the other arrays of the source store readable in the destination', () => {
      const otherSlot = from.newArray([fields(9)]);
      const slot = from.newArray([fields(1)]);

      copyEphemeralArrays([ephemeralArrayOf(field)], [slot], from, to);

      expect(to.readArrayAt(otherSlot)).toEqual([]);
    });

    it('leaves the fields of other values unchanged', () => {
      const slot = from.newArray([fields(1)]);
      const pair: AbiType = { kind: 'tuple', fields: [{ kind: 'boolean' }, field] };

      const copied = copyEphemeralArrays(
        [field, ephemeralArrayOf(field), pair],
        [new Fr(7), slot, ...fields(1, 8)],
        from,
        to,
      );

      expect(copied).toEqual([new Fr(7), expect.any(Fr), ...fields(1, 8)]);
      expect(to.readArrayAt(copied[1])).toEqual([fields(1)]);
    });

    it('copies arrays inside options, tuples and fixed-size arrays', () => {
      const slots = [from.newArray([fields(1)]), from.newArray([fields(2)]), from.newArray([fields(3)])];
      const types: AbiType[] = [
        optionOf(ephemeralArrayOf(field)),
        { kind: 'tuple', fields: [field, ephemeralArrayOf(field)] },
        { kind: 'array', length: 1, type: ephemeralArrayOf(field) },
      ];

      const copied = copyEphemeralArrays(types, [new Fr(1), slots[0], new Fr(5), slots[1], slots[2]], from, to);

      expect(copied[0]).toEqual(new Fr(1));
      expect(to.readArrayAt(copied[1])).toEqual([fields(1)]);
      expect(copied[2]).toEqual(new Fr(5));
      expect(to.readArrayAt(copied[3])).toEqual([fields(2)]);
      expect(to.readArrayAt(copied[4])).toEqual([fields(3)]);
    });

    it('leaves the zeroed value of an absent option unchanged', () => {
      expect(copyEphemeralArrays([optionOf(ephemeralArrayOf(field))], fields(0, 0), from, to)).toEqual(fields(0, 0));
    });

    it('leaves the unused entries of a BoundedVec unchanged', () => {
      const slot = from.newArray([fields(1)]);

      const copied = copyEphemeralArrays([boundedVecOf(ephemeralArrayOf(field), 2)], [slot, ...fields(0, 1)], from, to);

      expect(copied).toEqual([expect.any(Fr), ...fields(0, 1)]);
      expect(to.readArrayAt(copied[0])).toEqual([fields(1)]);
    });

    it('returns values that hold no arrays unchanged', () => {
      expect(copyEphemeralArrays([field, optionOf(field)], fields(1, 1, 2), from, to)).toEqual(fields(1, 1, 2));
    });

    it('throws when there are more fields than the types describe', () => {
      const slot = from.newArray([]);

      expect(() => copyEphemeralArrays([ephemeralArrayOf(field)], [slot, new Fr(1)], from, to)).toThrow(
        '1 fields left over',
      );
    });

    it('throws when there are fewer fields than the types describe', () => {
      expect(() => copyEphemeralArrays([ephemeralArrayOf(field), field], [Fr.random()], from, to)).toThrow(
        'Not enough fields',
      );
    });
  });

  describe('extractEphemeralArrayContents', () => {
    const pair: AbiType = { kind: 'tuple', fields: [field, field] };

    it('replaces each array with its length followed by its elements', () => {
      const slot = from.newArray([fields(1, 2), fields(3, 4)]);

      expect(extractEphemeralArrayContents([ephemeralArrayOf(pair), field], [slot, new Fr(9)], from)).toEqual(
        fields(2, 1, 2, 3, 4, 9),
      );
    });

    it('replaces an array that holds no elements with its length alone', () => {
      expect(extractEphemeralArrayContents([ephemeralArrayOf(pair)], [Fr.random()], from)).toEqual(fields(0));
    });

    it('gives the zeroed value of an absent option the contents of an empty array', () => {
      expect(extractEphemeralArrayContents([optionOf(ephemeralArrayOf(pair))], fields(0, 0), from)).toEqual(
        fields(0, 0),
      );
    });

    it('gives the unused entries of a BoundedVec the contents of an empty array', () => {
      const slot = from.newArray([fields(1, 2)]);

      expect(
        extractEphemeralArrayContents([boundedVecOf(ephemeralArrayOf(pair), 2)], [slot, ...fields(0, 1)], from),
      ).toEqual(fields(1, 1, 2, 0, 1));
    });

    it('throws when an element does not have the size of the element type', () => {
      const slot = from.newArray([fields(1)]);

      expect(() => extractEphemeralArrayContents([ephemeralArrayOf(pair)], [slot], from)).toThrow(
        'holds an element of size 1, but its element type has size 2',
      );
    });
  });

  describe('storeEphemeralArrayContents', () => {
    const pair: AbiType = { kind: 'tuple', fields: [field, field] };

    it("stores each array's contents and replaces them with its slot", () => {
      const stored = storeEphemeralArrayContents([ephemeralArrayOf(pair), field], fields(2, 1, 2, 3, 4, 9), to);

      expect(stored).toEqual([expect.any(Fr), new Fr(9)]);
      expect(to.readArrayAt(stored[0])).toEqual([fields(1, 2), fields(3, 4)]);
    });

    it('stores an array whose contents have no elements', () => {
      const [slot] = storeEphemeralArrayContents([ephemeralArrayOf(pair)], fields(0), to);

      expect(to.readArrayAt(slot)).toEqual([]);
    });

    it('stores what extractEphemeralArrayContents extracts', () => {
      const types: AbiType[] = [optionOf(ephemeralArrayOf(pair)), ephemeralArrayOf(field)];
      const slots = [from.newArray([fields(1, 2)]), from.newArray([fields(3), fields(4)])];

      const contents = extractEphemeralArrayContents(types, [new Fr(1), ...slots], from);
      const stored = storeEphemeralArrayContents(types, contents, to);

      expect(stored[0]).toEqual(new Fr(1));
      expect(to.readArrayAt(stored[1])).toEqual([fields(1, 2)]);
      expect(to.readArrayAt(stored[2])).toEqual([fields(3), fields(4)]);
    });

    it('throws when the contents hold fewer elements than their length', () => {
      expect(() => storeEphemeralArrayContents([ephemeralArrayOf(pair)], fields(2, 1, 2, 3), to)).toThrow(
        'Not enough fields',
      );
    });
  });
});
