import { toArray } from '@aztec-labs/foundation/iterable';

import { describeAztecSet } from '../interfaces/set_test_suite.js';
import { openTmpStore } from './index.js';

describeAztecSet('LMDBSet', () => openTmpStore('test'), true);

it('iterates full tuple keys', async () => {
  const store = await openTmpStore('tuple-set');
  try {
    const set = store.openSet<[number, number]>('test');
    await set.add([1, 2]);
    await set.add([1, 3]);

    expect(await toArray(set.entriesAsync())).toEqual([
      [1, 2],
      [1, 3],
    ]);
  } finally {
    await store.delete();
  }
});
