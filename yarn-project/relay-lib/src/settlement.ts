import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Hex, type Log, encodeFunctionData, isAddressEqual, parseEventLogs } from 'viem';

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

/** Events that the vault emitted when it settled a request. */
export type DecodedSettlement = {
  /** Payee from `RequestSettled`, or zero if nobody executed the request. */
  readonly payee: EthAddress;
  readonly gasPayment: bigint;
  readonly netRelayTip: bigint;
  /** What goes back to the app, in AZTEC base units. */
  readonly credit: bigint;
  /** Set if the vault emitted `LatencyTipAccrued`, even when net proceeds are zero. */
  readonly latencyTip?: {
    readonly prover: EthAddress;
    readonly netTip: bigint;
  };
};

/** Decodes `RequestSettled` and `LatencyTipAccrued` events of one vault from L1 logs, indexed by request ID. */
export function decodeSettlementLogs(
  logs: Log[],
  { vault }: Pick<RelayDeployment, 'vault'>,
): Map<string, DecodedSettlement> {
  const events = parseEventLogs({
    abi: RELAY_VAULT_ABI,
    eventName: ['RequestSettled', 'LatencyTipAccrued'],
    logs: logs.filter(log => isAddressEqual(log.address, vault.toString())),
  });
  const settled = new Map<string, DecodedSettlement>();
  for (const event of events) {
    if (event.eventName !== 'RequestSettled') {
      continue;
    }
    const { requestId, payee, gasPayment, netRelayTip, sponsorCredit } = event.args;
    const id = requestId.toLowerCase();
    if (!settled.has(id)) {
      settled.set(id, { payee: EthAddress.fromString(payee), gasPayment, netRelayTip, credit: sponsorCredit });
    }
  }
  for (const event of events) {
    if (event.eventName !== 'LatencyTipAccrued') {
      continue;
    }
    const { requestId, prover, netTip } = event.args;
    const id = requestId.toLowerCase();
    const settlement = settled.get(id);
    if (settlement && !settlement.latencyTip) {
      settled.set(id, { ...settlement, latencyTip: { prover: EthAddress.fromString(prover), netTip } });
    }
  }
  return settled;
}

/** Derives the app's settlement outcome from the decoded vault events of a request. */
export function toSettledRequest({ payee, gasPayment, credit, latencyTip }: DecodedSettlement): SettledRequest {
  return {
    gasPayment: payee.isZero() ? undefined : gasPayment,
    isLatencyTipEarned: latencyTip !== undefined,
    credit,
  };
}

/** Finds how a request was settled in some L1 logs, such as the ones of a call to `settle`. */
export function findSettledRequest(logs: Log[], id: Fr, deployment: RelayDeployment): SettledRequest | undefined {
  const decoded = decodeSettlementLogs(logs, deployment).get(id.toString());
  return decoded && toSettledRequest(decoded);
}
