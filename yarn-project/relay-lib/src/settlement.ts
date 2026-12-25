import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Hex, encodeFunctionData } from 'viem';

import { RELAY_VAULT_ABI } from './abi.js';
import { type RelayCore, relayCoreToAbi } from './core.js';
import type { OutboxWitness } from './witness.js';

/** What the vault takes to settle a request. All of it is public, and none of it is the payload. */
export type SettlementItem = {
  readonly id: Fr;
  readonly core: RelayCore;
  /** Of the message by which the ledger sent the ID to the vault. */
  readonly witness: OutboxWitness;
};

/**
 * Encodes the call to the vault that settles requests, which anyone can send. It fails if one of them was settled before or
 * cannot be settled yet.
 */
export function encodeSettle(items: Pick<SettlementItem, 'core' | 'witness'>[]): Hex {
  return encodeFunctionData({
    abi: RELAY_VAULT_ABI,
    functionName: 'settle',
    args: [items.map(({ core, witness }) => ({ request: relayCoreToAbi(core), paymentWitness: witness }))],
  });
}
