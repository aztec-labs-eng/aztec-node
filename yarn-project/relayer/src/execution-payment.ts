import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { RelayTerms } from '@aztec-labs/relay-lib';

import { computeNetRelayTip } from './call-assembler.js';
import { aztecToWei } from './call-price.js';
import type { CanonicalL1State } from './l1-state.js';

/** What the vault pays for the execution of a request, once somebody settles it. */
export type ExecutionPayment = {
  payee: EthAddress;
  /** The payment for the gas, and the relay tip without the fee of the protocol, in wei. */
  amount: bigint;
};

/**
 * Returns what the execution of a request earned, or undefined if L1 does not have one.
 * @param ethPerFeeAsset - Price of the fee asset, if it is not the one of the state.
 */
export async function readExecutionPayment(
  id: Fr,
  terms: Pick<RelayTerms, 'executionAuthorityId' | 'relayTip' | 'deadline'>,
  state: Pick<CanonicalL1State, 'getExecutor' | 'getReceipt' | 'getTipFeeBps' | 'ethPerFeeAsset'>,
  ethPerFeeAsset = state.ethPerFeeAsset,
): Promise<ExecutionPayment | undefined> {
  const executor = await state.getExecutor(terms.executionAuthorityId);
  const receipt = executor && (await state.getReceipt(executor, id));
  if (!receipt) {
    return undefined;
  }
  const amount = receipt.gasPayment + (await computeNetRelayTip(terms, state));
  return { payee: receipt.payee, amount: aztecToWei(amount, ethPerFeeAsset) };
}
