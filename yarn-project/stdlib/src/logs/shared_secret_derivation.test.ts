import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Buffer } from 'buffer';

import { AztecAddress } from '../aztec-address/index.js';
import { KemSharedSecret } from '../keys/kem_shared_secret.js';
import { P521PublicKey } from '../keys/p521_public_key.js';
import { P521SharedSecret } from '../keys/p521_shared_secret.js';
import { computeAppSiloedHybridSharedSecret, computeHybridSharedSecret } from './shared_secret_derivation.js';

/** Splits the bytes 1, 2, 3 and so on into consecutive buffers of `lengths`. */
function consecutiveBytes(...lengths: number[]): Buffer[] {
  let next = 1;
  return lengths.map(length => {
    const bytes = Buffer.from(times(length, i => next + i));
    next += length;
    return bytes;
  });
}

// Like the values aztec-nr's tests pin the same derivation with, these hold the bytes 1, 2, 3 and so on, one value
// after the other.
const [kemSharedSecretBytes, p521SharedSecretBytes, ephPkBytes, recipientPublicKeyBytes] = consecutiveBytes(
  KemSharedSecret.SIZE_IN_BYTES,
  P521SharedSecret.SIZE_IN_BYTES,
  P521PublicKey.SIZE_IN_BYTES,
  P521PublicKey.SIZE_IN_BYTES,
);

const kemSharedSecret = KemSharedSecret.fromBuffer(kemSharedSecretBytes);
const p521SharedSecret = P521SharedSecret.fromBuffer(p521SharedSecretBytes);
const ephPk = P521PublicKey.fromBuffer(ephPkBytes);
const recipientPublicKey = P521PublicKey.fromBuffer(recipientPublicKeyBytes);

/** Returns `bytes` with bit 0 of byte `index` flipped. */
function flipByte(bytes: Buffer, index: number): Buffer {
  const flipped = Buffer.from(bytes);
  flipped[index] ^= 1;
  return flipped;
}

// aztec-nr computes these on the sender's side, and PXE computes them here on the recipient's, so aztec-nr's tests pin
// the same values for the same inputs.
describe('pinned aztec-nr derivations', () => {
  it('computeHybridSharedSecret', async () => {
    expect(await computeHybridSharedSecret(kemSharedSecret, p521SharedSecret, ephPk, recipientPublicKey)).toEqual(
      Fr.fromString('0x2645d0924218fa5ad08cdb020118ee8894c7d4c334159ff674da3669ed3caede'),
    );
  });

  it('computeAppSiloedHybridSharedSecret', async () => {
    expect(await computeAppSiloedHybridSharedSecret(new Fr(7), AztecAddress.fromNumberUnsafe(42))).toEqual(
      Fr.fromString('0x295b261995b6e61517e1ef2bb9d06bbdc7736d3de068b6a84b9948d1d856c0e4'),
    );
  });
});

describe('computeHybridSharedSecret', () => {
  const hybridSharedSecret = () =>
    computeHybridSharedSecret(kemSharedSecret, p521SharedSecret, ephPk, recipientPublicKey);

  // Each value is hashed as 31-byte chunks, so these are the first and last bytes of each of its chunks' fields.
  it.each([0, 30, 31])('depends on byte %i of the KEM shared secret', async index => {
    const other = KemSharedSecret.fromBuffer(flipByte(kemSharedSecretBytes, index));

    expect(await computeHybridSharedSecret(other, p521SharedSecret, ephPk, recipientPublicKey)).not.toEqual(
      await hybridSharedSecret(),
    );
  });

  it.each([0, 30, 31, 61, 62, 65])('depends on byte %i of the P-521 shared secret', async index => {
    const other = P521SharedSecret.fromBuffer(flipByte(p521SharedSecretBytes, index));

    expect(await computeHybridSharedSecret(kemSharedSecret, other, ephPk, recipientPublicKey)).not.toEqual(
      await hybridSharedSecret(),
    );
  });

  it.each([0, 30, 31, 61, 62, 66])('depends on byte %i of the ephemeral public key', async index => {
    const other = P521PublicKey.fromBuffer(flipByte(ephPkBytes, index));

    expect(await computeHybridSharedSecret(kemSharedSecret, p521SharedSecret, other, recipientPublicKey)).not.toEqual(
      await hybridSharedSecret(),
    );
  });

  it.each([0, 30, 31, 61, 62, 66])('depends on byte %i of the recipient public key', async index => {
    const other = P521PublicKey.fromBuffer(flipByte(recipientPublicKeyBytes, index));

    expect(await computeHybridSharedSecret(kemSharedSecret, p521SharedSecret, ephPk, other)).not.toEqual(
      await hybridSharedSecret(),
    );
  });
});
