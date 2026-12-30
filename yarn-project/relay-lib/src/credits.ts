import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type Hex, type Log, encodeFunctionData, isAddressEqual, parseEventLogs } from 'viem';

import { RELAY_VAULT_ABI } from './abi.js';
import type { RelayDeployment } from './commitments.js';

/**
 * AZTEC that the vault sent to an app on L2. Anyone can deliver it once the message is in the L2 chain, by calling
 * `credit_private` or `credit_public` in the ledger with the app, the amount and the leaf index.
 */
export type SentCredit = {
  app: AztecAddress;
  /** In AZTEC base units. */
  amount: bigint;
  /** Index of the message in the L1-to-L2 tree. */
  leafIndex: Fr;
  /** Hash of the message, by which a node tells whether it is in the L2 chain. */
  messageHash: Fr;
};

/** Encodes the call to the vault that sends to an app all the credits of its settled requests. Anyone can send it. */
export function encodePushCredits(app: AztecAddress): Hex {
  return encodeFunctionData({ abi: RELAY_VAULT_ABI, functionName: 'pushCredits', args: [app.toString()] });
}

/** Finds the credits that the vault sent to an app in some L1 logs, such as the ones of a deposit or of `pushCredits`. */
export function findSentCredits(logs: Log[], app: AztecAddress, { vault }: RelayDeployment): SentCredit[] {
  return parseEventLogs({
    abi: RELAY_VAULT_ABI,
    eventName: 'CreditSent',
    args: { app: app.toString() },
    logs: logs.filter(log => isAddressEqual(log.address, vault.toString())),
  }).map(({ args: { amount, messageIndex, messageHash } }) => ({
    app,
    amount,
    leafIndex: new Fr(messageIndex),
    messageHash: Fr.fromHexString(messageHash),
  }));
}
