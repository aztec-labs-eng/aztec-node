import { Blob } from '@aztec-labs/blob-lib';
import { type Hex, concat, keccak256 } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { computeSignedTransactionHash, serializeSignedTransaction } from '../blob_tx.js';
import {
  CHECK_GUARDED_PLAN_SELECTOR,
  SUBMIT_GUARDED_PLAN_SELECTOR,
  SUBMIT_PROOF_SELECTORS,
} from '../contracts/guarded_proof.js';

/** Calldata that starts as that of an epoch proof does: alone, with a minimum of new checkpoints, and with a plan. */
export const [TEST_PROOF_DATA, TEST_GUARDED_PROOF_DATA, TEST_PLANNED_PROOF_DATA] = [
  ...SUBMIT_PROOF_SELECTORS,
  SUBMIT_GUARDED_PLAN_SELECTOR,
].map(selector => concat([selector, '0x0123']));
/** Calldata that starts as that of the check of a plan does. */
export const TEST_CHECK_DATA = concat([CHECK_GUARDED_PLAN_SELECTOR, '0x0123']);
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

/** Signs a blob transaction as a proposer would, with its blobs, or without them as a mined block has it. */
export async function signProposal(
  account: PrivateKeyAccount,
  { withBlobs = true, nonce = 0, blob = new Uint8Array(131072).fill(1) } = {},
): Promise<{ hash: Hex; serializedTransaction: Hex }> {
  const kzg = Blob.getViemKzgInstance();
  const transaction = {
    type: 'eip4844' as const,
    chainId: foundry.id,
    nonce,
    to: '0x00000000000000000000000000000000000000aa' as const,
    gas: 200_000n,
    maxFeePerGas: 10n ** 11n,
    maxPriorityFeePerGas: 1n,
    maxFeePerBlobGas: 10n,
    blobs: [blob],
    kzg,
    ...(withBlobs ? {} : { sidecars: false as const }),
  };
  const serializedTransaction = await account.signTransaction(transaction, {
    serializer: serializeSignedTransaction,
  });
  return { hash: computeSignedTransactionHash(serializedTransaction), serializedTransaction };
}
