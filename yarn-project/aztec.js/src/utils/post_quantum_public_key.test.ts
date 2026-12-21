import { randomBytes } from '@aztec-labs/foundation/crypto/random';
import { LatestStandardContractAddress } from '@aztec-labs/standard-contracts/data';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { KemPublicKey, P521PublicKey, type PostQuantumPublicKey } from '@aztec-labs/stdlib/keys';
import { mock } from 'jest-mock-extended';

import type { Wallet } from '../wallet/wallet.js';
import { RegisterPostQuantumPublicKeyInteraction } from './post_quantum_public_key.js';

describe('RegisterPostQuantumPublicKeyInteraction', () => {
  let account: AztecAddress;
  let publicKey: PostQuantumPublicKey;

  beforeEach(async () => {
    account = await AztecAddress.random();
    publicKey = {
      kemPublicKey: KemPublicKey.fromBuffer(randomBytes(KemPublicKey.SIZE_IN_BYTES)),
      p521PublicKey: P521PublicKey.fromBuffer(randomBytes(P521PublicKey.SIZE_IN_BYTES)),
    };
  });

  it('registers the key in the registry that contracts compiled with this release read', async () => {
    const interaction = new RegisterPostQuantumPublicKeyInteraction(mock<Wallet>(), account, publicKey);

    const { calls } = await interaction.request();
    expect(calls.map(call => call.to)).toEqual([LatestStandardContractAddress.PostQuantumPublicKeyRegistry]);
  });

  it('registers the key in the registry it is given', async () => {
    const registry = await AztecAddress.random();
    const interaction = new RegisterPostQuantumPublicKeyInteraction(mock<Wallet>(), account, publicKey, registry);

    const { calls } = await interaction.request();
    expect(calls.map(call => call.to)).toEqual([registry]);
  });
});
