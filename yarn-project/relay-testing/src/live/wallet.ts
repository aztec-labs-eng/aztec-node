import { deriveSecretKeyFromSigningKey } from '@aztec-labs/accounts/utils';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { GrumpkinScalar } from '@aztec-labs/foundation/curves/grumpkin';
import type { Logger } from '@aztec-labs/foundation/log';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { LiveTestError } from './errors.js';

/** The types of account that a test can use, of those that `aztec-wallet` creates. */
export const LIVE_ACCOUNT_TYPES = ['schnorr', 'schnorr_initializerless'] as const;

export type LiveAccountType = (typeof LIVE_ACCOUNT_TYPES)[number];

/** A wallet with the only account that a test uses. */
export type LiveWallet = { wallet: Wallet; account: AztecAddress; stop: () => Promise<void> };

/**
 * Opens a wallet with the account that `aztec-wallet create-account` makes from the same signing key, with its default
 * salt. **The address depends on the type of the account**, so compare it before sending anything to it. The wallet
 * keeps its keys and its data only while it is open.
 */
export async function openLiveWallet(
  node: AztecNode,
  signingKey: string,
  type: LiveAccountType,
  logger?: Logger,
): Promise<LiveWallet> {
  const key = parseSigningKey(signingKey);
  const secret = await deriveSecretKeyFromSigningKey(key);
  const { realProofs } = await node.getNodeInfo();
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, logger, pxe: { proverEnabled: realProofs } });
  try {
    const { address } =
      type === 'schnorr'
        ? await wallet.createSchnorrAccount(secret, Fr.ZERO, key)
        : await wallet.createSchnorrInitializerlessAccount(secret, Fr.ZERO, key);
    return { wallet, account: address, stop: () => wallet.stop() };
  } catch (err) {
    await wallet.stop();
    throw err;
  }
}

function parseSigningKey(signingKey: string): GrumpkinScalar {
  try {
    return GrumpkinScalar.fromHexString(signingKey.trim());
  } catch {
    // The original error can have the key.
    throw new LiveTestError('refused', 'The signing key of the L2 account is not valid.');
  }
}
