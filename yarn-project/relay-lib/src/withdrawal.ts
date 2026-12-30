import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Hex, encodeFunctionData } from 'viem';

import { RELAY_VAULT_ABI } from './abi.js';
import {
  type RelayDeployment,
  type RelayWithdrawal,
  computeLedgerMessageLeaf,
  computeWithdrawalId,
} from './commitments.js';
import { RelayCodecError } from './errors.js';
import { assertUint } from './integers.js';
import type { OutboxWitness } from './witness.js';

/** Rejects a withdrawal that the ledger does not accept, whatever the balance of the app is. */
export function assertWithdrawal({ amount, recipient }: RelayWithdrawal, { vault }: RelayDeployment): void {
  assertUint(amount, 128, 'amount');
  if (amount === 0n) {
    throw new RelayCodecError('value_out_of_range', 'A withdrawal cannot have a zero amount');
  }
  if (recipient.isZero() || recipient.equals(vault)) {
    throw new RelayCodecError('invalid_recipient', `A withdrawal cannot have ${recipient} as its recipient`);
  }
}

/** Computes the hash of the message by which the ledger sends a withdrawal to the vault. */
export function computeWithdrawalMessage(withdrawal: RelayWithdrawal, deployment: RelayDeployment): Fr {
  return computeLedgerMessageLeaf(computeWithdrawalId(withdrawal, deployment), deployment);
}

/**
 * Encodes the call to the vault that pays a withdrawal to its recipient. Anyone can send it.
 * @param witnesses - Just the one of the withdrawal, or none for the call of a request, to which the executor adds it.
 */
export function encodeFinalizeWithdrawal(withdrawal: RelayWithdrawal, witnesses: OutboxWitness[]): Hex {
  const { app, salt, amount, recipient } = withdrawal;
  return encodeFunctionData({
    abi: RELAY_VAULT_ABI,
    functionName: 'finalizeWithdrawal',
    args: [app.toString(), salt.toString(), amount, recipient.toString(), witnesses],
  });
}
