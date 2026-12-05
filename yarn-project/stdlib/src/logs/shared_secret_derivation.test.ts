import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';
import { Buffer } from 'buffer';

import { KemSharedSecret } from '../keys/kem_shared_secret.js';
import { computeHybridSharedSecret } from './shared_secret_derivation.js';

describe('computeHybridSharedSecret', () => {
  const kemSharedSecretBytes = Buffer.from(times(KemSharedSecret.SIZE_IN_BYTES, i => i + 1));
  const kemSharedSecret = KemSharedSecret.fromBuffer(kemSharedSecretBytes);
  const ecdhSharedSecret = new Point(
    Fr.fromString('0x2688431c705a5ff3e6c6f2573c9e3ba1c1026d2251d0dbbf2d810aa53fd1d186'),
    Fr.fromString('0x1e96887b117afca01c00468264f4f80b5bb16d94c1808a448595f115556e5c8e'),
  );
  const ephPk = new Point(
    Fr.fromString('0x2941b0928df1b9480273773b36397da3e495430a2a7a3857661bc7a446c94f4d'),
    Fr.fromString('0x13ae7e938c892308bef0f45ee7386daa2d3b447349a7d0a11b5aa4cfbe69072c'),
  );
  const recipientPoint = new Point(
    Fr.fromString('0x0e602b9dd6a3e8d039a17f069add3f9c2a187a8f629a1de60a33a8067b9b2842'),
    Fr.fromString('0x14cc8e83df1b5cbb163bd2c94005cb0707fe570def5a165242b1c1419cb014cb'),
  );

  // aztec-nr derives the sender's side in Noir, whose tests pin the same value for the same inputs.
  it('matches the aztec-nr derivation', async () => {
    expect(await computeHybridSharedSecret(kemSharedSecret, ecdhSharedSecret, ephPk, recipientPoint)).toEqual(
      Fr.fromString('0x1309e38992ff8d7ddefcc7ec81a923f6566b6862d360ed6f821a83a7849f3bc7'),
    );
  });

  // The first 31 bytes and the last byte are hashed as separate fields.
  it.each([0, 30, 31])('depends on byte %i of the KEM shared secret', async index => {
    const otherKemSharedSecretBytes = Buffer.from(kemSharedSecretBytes);
    otherKemSharedSecretBytes[index] ^= 1;

    expect(
      await computeHybridSharedSecret(
        KemSharedSecret.fromBuffer(otherKemSharedSecretBytes),
        ecdhSharedSecret,
        ephPk,
        recipientPoint,
      ),
    ).not.toEqual(await computeHybridSharedSecret(kemSharedSecret, ecdhSharedSecret, ephPk, recipientPoint));
  });
});
