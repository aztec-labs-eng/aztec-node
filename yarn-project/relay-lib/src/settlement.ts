import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Hex, type Log, encodeFunctionData, isAddressEqual, parseEventLogs, zeroAddress } from 'viem';

import { RELAY_VAULT_ABI } from './abi.js';
import type { RelayDeployment } from './commitments.js';
import { type RelayCore, relayCoreToAbi } from './core.js';
import type { RelayOutcome } from './quotes.js';
import type { OutboxWitness } from './witness.js';

/** What the vault takes to settle a request. All of it is public, and none of it is the payload. */
export type SettlementItem = {
  readonly id: Fr;
  readonly core: RelayCore;
  /** Of the message by which the ledger sent the ID to the vault. */
  readonly witness: OutboxWitness;
};

/** How the vault split what the ledger took for a request. */
export type SettledRequest = RelayOutcome & {
  /** What goes back to the app, in AZTEC base units. */
  credit: bigint;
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

/** Finds how a request was settled in some L1 logs, such as the ones of a call to `settle`. */
export function findSettledRequest(logs: Log[], id: Fr, { vault }: RelayDeployment): SettledRequest | undefined {
  const events = parseEventLogs({
    abi: RELAY_VAULT_ABI,
    eventName: ['RequestSettled', 'LatencyTipAccrued'],
    args: { requestId: id.toString() },
    logs: logs.filter(log => isAddressEqual(log.address, vault.toString())),
  });
  const settled = events.find(event => event.eventName === 'RequestSettled');
  if (!settled) {
    return undefined;
  }
  const { payee, gasPayment, sponsorCredit } = settled.args;
  return {
    gasPayment: isAddressEqual(payee, zeroAddress) ? undefined : gasPayment,
    isLatencyTipEarned: events.some(event => event.eventName === 'LatencyTipAccrued'),
    credit: sponsorCredit,
  };
}
