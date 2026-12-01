import type { InitialAccountData } from '@aztec-labs/accounts/testing';
import {
  RegisterPostQuantumPublicKeyInteraction,
  deriveKeys,
  derivePostQuantumKeyPair,
} from '@aztec-labs/aztec.js/keys';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';

/** Registers the post-quantum public key derived from the keys of an account of the wallet. */
export async function registerPostQuantumPublicKey(
  wallet: Wallet,
  { secret, address }: Pick<InitialAccountData, 'secret' | 'address'>,
): Promise<void> {
  const { masterTaggingSecretKey } = await deriveKeys(secret);
  const { publicKey } = derivePostQuantumKeyPair(masterTaggingSecretKey);
  await new RegisterPostQuantumPublicKeyInteraction(wallet, address, publicKey).send();
}
