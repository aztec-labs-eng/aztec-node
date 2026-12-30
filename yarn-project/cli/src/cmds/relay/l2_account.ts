import type { InteractionFeeOptions } from '@aztec-labs/aztec.js/contracts';
import { SponsoredFeePaymentMethod } from '@aztec-labs/aztec.js/fee/testing';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { deriveMasterMessageSigningSecretKey } from '@aztec-labs/stdlib/keys';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { getSponsoredFPC } from '../../utils/setup_contracts.js';

/** The L2 account that pays for what a command sends, from its options. */
export type L2AccountOptions = {
  secretKey: string;
  /** Pays with the sponsored FPC, and not with the Fee Juice of the account. */
  sponsoredFpc?: boolean;
};

/** Runs something with a wallet that only has an account from its secret key, and nothing on disk. */
export async function withL2Account<T>(
  node: AztecNode,
  { secretKey, sponsoredFpc }: L2AccountOptions,
  run: (wallet: EmbeddedWallet, from: AztecAddress, fee: InteractionFeeOptions) => Promise<T>,
): Promise<T> {
  const secret = parseSecretKey(secretKey);
  const { realProofs } = await node.getNodeInfo();
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: realProofs } });
  try {
    const signingKey = deriveMasterMessageSigningSecretKey(secret);
    const { address: from } = await wallet.createSchnorrInitializerlessAccount(secret, Fr.ZERO, signingKey);
    const paymentMethod = sponsoredFpc ? await getSponsoredPayment(wallet) : undefined;
    if (!paymentMethod && (await getFeeJuiceBalance(from, node)) === 0n) {
      throw new Error(`Account ${from} has no Fee Juice. Send it some, and run this again.`);
    }
    return await run(wallet, from, { paymentMethod });
  } finally {
    await wallet.stop();
  }
}

async function getSponsoredPayment(wallet: EmbeddedWallet): Promise<SponsoredFeePaymentMethod> {
  const { instance, artifact } = await getSponsoredFPC();
  await wallet.registerContract(instance, artifact);
  return new SponsoredFeePaymentMethod(instance.address);
}

function parseSecretKey(secretKey: string): Fr {
  try {
    return Fr.fromHexString(secretKey);
  } catch {
    // The original error has the key.
    throw new Error('The secret key of the L2 account is not valid.');
  }
}
