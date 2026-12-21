import { randomBytes } from '@aztec-labs/foundation/crypto/random';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { GrumpkinScalar } from '@aztec-labs/foundation/curves/grumpkin';
import { updateInlineFndTestData } from '@aztec-labs/foundation/testing/files';
import { ml_kem768 as mlKem768 } from '@noble/post-quantum/ml-kem.js';
import { Buffer } from 'buffer';

import { computeAddress, computePreaddress, derivePostQuantumKeyPair } from './derivation.js';
import { P521_ECDH_SEED_SIZE_IN_BYTES, deriveP521SharedSecret, p521Ecdh } from './p521.js';
import { PublicKey, hashPublicKey } from './public_key.js';
import { PublicKeys } from './public_keys.js';

describe('🔑', () => {
  it('computing public keys hash matches Noir', async () => {
    const publicKeysHash = await new PublicKeys(
      new Fr(11n),
      new PublicKey(new Fr(3n), new Fr(4n)),
      new Fr(22n),
      new Fr(33n),
      new Fr(44n),
      new Fr(55n),
    ).hash();
    expect(publicKeysHash.toString()).toMatchInlineSnapshot(
      `"0x1e57c605207e2b607720b8e3023f69f5af25683277db5ff3b99f7948213c7878"`,
    );

    // Run with AZTEC_GENERATE_TEST_DATA=1 to update noir test data
    updateInlineFndTestData(
      'noir-projects/fnd/noir-protocol-circuits/crates/types/src/public_keys.nr',
      'expected_public_keys_hash',
      publicKeysHash.toString(),
    );
  });
  it('Pre address from partial matches Noir', async () => {
    const publicKeysHash = new Fr(1n);
    const partialAddress = new Fr(2n);
    const address = await computePreaddress(publicKeysHash, partialAddress);
    expect(address.toString()).toMatchInlineSnapshot(
      `"0x2e0787752b82b3ab9c28d67b48f24f8a3dac253023bf5136bbcb8ddbf4b1381c"`,
    );

    // Run with AZTEC_GENERATE_TEST_DATA=1 to update noir test data
    updateInlineFndTestData(
      'noir-projects/fnd/noir-protocol-circuits/crates/types/src/address/aztec_address.nr',
      'expected_computed_preaddress_from_partial_and_pubkey',
      address.toString(),
    );
  });
  it('Address matches Noir', async () => {
    const npkM = PublicKey.fromString(
      '0x22f7fcddfa3ce3e8f0cc8e82d7b94cdd740afa3e77f8e4a63ea78a239432dcab0471657de2b6216ade6c506d28fbc22ba8b8ed95c871ad9f3e3984e90d9723a7',
    );
    const ivpkM = PublicKey.fromString(
      '0x111223493147f6785514b1c195bb37a2589f22a6596d30bb2bb145fdc9ca8f1e273bbffd678edce8fe30e0deafc4f66d58357c06fd4a820285294b9746c3be95',
    );
    const ovpkM = PublicKey.fromString(
      '0x09115c96e962322ffed6522f57194627136b8d03ac7469109707f5e44190c4840c49773308a13d740a7f0d4f0e6163b02c5a408b6f965856b6a491002d073d5b',
    );
    const tpkM = PublicKey.fromString(
      '0x00d3d81beb009873eb7116327cf47c612d5758ef083d4fda78e9b63980b2a7622f567d22d2b02fe1f4ad42db9d58a36afd1983e7e2909d1cab61cafedad6193a',
    );
    const mspkM = PublicKey.fromString(
      '0x1bd6cb13e0bc8c6e0c1a8b2c5d7f9e0a4b6c8d0e2f4a6c8e0a2c4e6f8a0b2c4d0a032ec7b21c2bdb35f8a13e594764e39ee786c4b275eef3f0435bf6ab2b9822',
    );
    const fbpkM = PublicKey.fromString(
      '0x2c8e0a2c4e6f8b0d2f4a6c8e0a2c4e6f8b0d2f4a6c8e0a2c4e6f8b0d2f4a6c902ef338da3a77e65f90b6d48ac686fc9ff3a95de0c39e0426fc443377425e6634',
    );
    const publicKeys = new PublicKeys(
      await hashPublicKey(npkM),
      ivpkM,
      await hashPublicKey(ovpkM),
      await hashPublicKey(tpkM),
      await hashPublicKey(mspkM),
      await hashPublicKey(fbpkM),
    );
    const partialAddress = Fr.fromHexString('0x0a7c585381b10f4666044266a02405bf6e01fa564c8517d4ad5823493abd31de');
    const address = (await computeAddress(publicKeys, partialAddress)).toString();
    expect(address).toMatchInlineSnapshot(`"0x23877639c7424d1d2a9f514e59ee662b3154a730b783caf822d196b625ba4355"`);

    // Run with AZTEC_GENERATE_TEST_DATA=1 to update noir test data
    updateInlineFndTestData(
      'noir-projects/fnd/noir-protocol-circuits/crates/types/src/address/aztec_address.nr',
      'expected_computed_address_from_partial_and_pubkeys',
      address.toString(),
    );
  });
});

describe('derivePostQuantumKeyPair', () => {
  it('derives an ML-KEM-768 pair whose secret key decapsulates what is encapsulated to its public key', () => {
    const { publicKey, kemSecretKey } = derivePostQuantumKeyPair(GrumpkinScalar.random());

    const { cipherText, sharedSecret } = mlKem768.encapsulate(publicKey.kemPublicKey.toBuffer());

    expect(Buffer.from(mlKem768.decapsulate(cipherText, kemSecretKey))).toEqual(Buffer.from(sharedSecret));
  });

  it('derives a P-521 pair whose secret key recovers the shared secret of an exchange with its public key', () => {
    const { publicKey, p521SecretKey } = derivePostQuantumKeyPair(GrumpkinScalar.random());

    const { sharedSecret, ephPk } = p521Ecdh(publicKey.p521PublicKey, randomBytes(P521_ECDH_SEED_SIZE_IN_BYTES))!;

    expect(deriveP521SharedSecret(p521SecretKey, ephPk)).toEqual(sharedSecret);
  });

  it('derives the fixed public key for a fixed tagging key', () => {
    const { publicKey } = derivePostQuantumKeyPair(new GrumpkinScalar(1n));

    // The KEM public key is 1184 bytes long, so this pins its hash.
    expect(sha256(publicKey.kemPublicKey.toBuffer()).toString('hex')).toMatchInlineSnapshot(
      `"b715101242b2f87c320944c7c65eedb402bd69354fa72b8e24c98eca8723b77c"`,
    );
    expect(publicKey.p521PublicKey.toBuffer().toString('hex')).toMatchInlineSnapshot(
      `"03004fe94d97146c322c1c178ea6774f55a5f1cf3345543f685bbbf2b1c50ab8f70ebd1919a2be191b80fc8a50f70c088f0809daf0e488d657e40adfb0cb8f6954c28d"`,
    );
  });

  it('derives a different pair from each tagging key', () => {
    const a = derivePostQuantumKeyPair(GrumpkinScalar.random());
    const b = derivePostQuantumKeyPair(GrumpkinScalar.random());

    expect(b.publicKey.kemPublicKey.toBuffer()).not.toEqual(a.publicKey.kemPublicKey.toBuffer());
    expect(b.publicKey.p521PublicKey.toBuffer()).not.toEqual(a.publicKey.p521PublicKey.toBuffer());
  });
});
