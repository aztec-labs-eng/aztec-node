import { SignerError } from '@aztec-labs/node-keystore';
import { BaseError } from 'viem';

import { describeError } from './errors.js';

describe('describeError', () => {
  const signerError = new SignerError(
    'Cannot sign for /accounts/SECRETKEY',
    'eth_signTransaction',
    'http://signer',
    401,
  );

  it.each([
    ['the error of a signer', signerError],
    ['an error of viem without a message', new BaseError('', { cause: signerError })],
  ])('does not repeat the answer of a remote signer in %s', (_, error) => {
    const description = describeError(error);
    expect(description).toContain('401');
    expect(description).not.toContain('SECRETKEY');
  });
});
