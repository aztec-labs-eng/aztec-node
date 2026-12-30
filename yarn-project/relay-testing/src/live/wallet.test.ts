import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { mock } from 'jest-mock-extended';

import { openLiveWallet } from './wallet.js';

describe('wallet of the live tests', () => {
  it('does not say what is wrong with a key', async () => {
    const key = 'not-a-key';
    const error: Error = await openLiveWallet(mock<AztecNode>(), key, 'schnorr').catch(err => err);
    expect(error.message).toContain('is not valid');
    expect(`${error.stack} ${String(error.cause)}`).not.toContain(key);
  });
});
