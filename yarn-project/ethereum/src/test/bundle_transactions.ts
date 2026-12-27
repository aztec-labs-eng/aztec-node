import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';

import { type Hex, concat, getAbiItem, keccak256, toFunctionSelector } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

const selector = toFunctionSelector(getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' }));

/** Calldata that starts as that of an epoch proof does. */
export const TEST_PROOF_DATA: Hex = concat([selector, '0x0123']);
export const TEST_EXIT_DATA: Hex = '0xabcdef01';

/** Signs a transaction for a bundle. */
export async function signBundleTransaction(
  account: Pick<PrivateKeyAccount, 'signTransaction'>,
  overrides: { data: Hex; nonce: number } & Partial<Parameters<PrivateKeyAccount['signTransaction']>[0]>,
): Promise<{ hash: Hex; serializedTransaction: Hex }> {
  const serializedTransaction = await account.signTransaction({
    type: 'eip1559',
    chainId: foundry.id,
    to: '0x00000000000000000000000000000000000000aa',
    gas: 200_000n,
    maxFeePerGas: 10n ** 11n,
    maxPriorityFeePerGas: 1n,
    ...overrides,
  } as Parameters<PrivateKeyAccount['signTransaction']>[0]);
  return { hash: keccak256(serializedTransaction), serializedTransaction };
}
