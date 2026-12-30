import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type DecodedSettlement, type SettlementItem, decodeSettlementLogs, encodeSettle } from '@aztec-labs/relay-lib';
import { type Hex, decodeErrorResult, parseAbi, size, slice } from 'viem';

import type { CanonicalL1State } from './l1-state.js';

/** An amount of AZTEC, in its base units, that an address receives. */
export type SettlementPayment = {
  /** `payee` gets it at once, and `prover` has to collect it from the vault. */
  readonly role: 'payee' | 'prover';
  readonly beneficiary: EthAddress;
  readonly amount: bigint;
};

/** What the vault does with a request in the next L1 block. */
export type SettlementOutcome =
  /** It was settled before. */
  | { status: 'settled' }
  /** It can be settled. Without payments, everything goes back to the app. */
  | { status: 'ready'; payments: SettlementPayment[]; gasUsed: bigint }
  /** The vault does not settle it now. The reason is for logs, since only the vault knows when that changes. */
  | { status: 'refused'; reason: string };

/** Most requests to simulate at once, so that together they stay below the gas that an RPC gives to a request. */
const MAX_SIMULATED_ITEMS = 20;
/** Several times what the most expensive settlement needs. */
const MAX_ITEM_GAS = 2_000_000n;

/** Errors that a settlement can end with if nothing is wrong. */
const EXPECTED_ERRORS_ABI = parseAbi([
  'error RelayVault__OutcomePending(bytes32 requestId, uint40 deadline)',
  'error Outbox__AlreadyNullified(uint256 epoch, uint256 leafId)',
  'error Outbox__NothingToConsumeAtEpoch(uint256 epoch)',
]);

/**
 * Asks the vault what it would do with each request, in a transaction after those of the previous ones. Does not know the
 * rules of the vault, so whatever they are, it says what a transaction would do. A batch in another order can still fail.
 * @throws If L1 cannot be read, in which case nothing is known about any of them.
 */
export async function evaluateSettlements(
  items: SettlementItem[],
  state: Pick<CanonicalL1State, 'isConsumed' | 'simulateCalls'>,
  vault: EthAddress,
): Promise<SettlementOutcome[]> {
  if (items.length > MAX_SIMULATED_ITEMS) {
    const first = await evaluateSettlements(items.slice(0, MAX_SIMULATED_ITEMS), state, vault);
    return [...first, ...(await evaluateSettlements(items.slice(MAX_SIMULATED_ITEMS), state, vault))];
  }
  const areConsumed = await Promise.all(items.map(({ witness }) => state.isConsumed(witness)));
  const open = items.filter((_, i) => !areConsumed[i]);
  const calls = open.map(item => ({ to: vault.toString(), data: encodeSettle([item]), gasLimit: MAX_ITEM_GAS }));
  const results = calls.length > 0 ? await state.simulateCalls(calls) : [];
  let next = 0;
  return items.map((item, i) => {
    if (areConsumed[i]) {
      return { status: 'settled' };
    }
    const { status, gasUsed, data, logs } = results[next++];
    return status === 'failure'
      ? { status: 'refused', reason: describeVaultError(data) }
      : { status: 'ready', payments: getSettlementPayments(decodeSettlementLogs(logs, { vault }), item.id), gasUsed };
  });
}

/** Returns who the vault pays for a settled request. Throws if its settlement event is missing. */
export function getSettlementPayments(
  settlements: ReadonlyMap<string, DecodedSettlement>,
  id: Fr,
): SettlementPayment[] {
  const settlement = settlements.get(id.toString());
  if (!settlement) {
    throw new Error(`The vault did not say that it settled relay request ${id}`);
  }
  const { payee, gasPayment, netRelayTip, latencyTip } = settlement;
  const payments: SettlementPayment[] = [];
  const payeeAmount = gasPayment + netRelayTip;
  if (payeeAmount > 0n) {
    payments.push({ role: 'payee', beneficiary: payee, amount: payeeAmount });
  }
  if (latencyTip && latencyTip.netTip > 0n) {
    payments.push({ role: 'prover', beneficiary: latencyTip.prover, amount: latencyTip.netTip });
  }
  return payments;
}

/** Names the error with which the vault reverted. */
export function describeVaultError(data: Hex): string {
  try {
    return decodeErrorResult({ abi: EXPECTED_ERRORS_ABI, data }).errorName;
  } catch {
    return size(data) >= 4 ? `error ${slice(data, 0, 4)}` : 'no data';
  }
}
