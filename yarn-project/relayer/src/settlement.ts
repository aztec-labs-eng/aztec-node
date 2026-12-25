import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type OutboxWitness, RELAY_VAULT_ABI, type RelayCore, relayCoreToAbi } from '@aztec-labs/relay-lib';
import {
  type Hex,
  type Log,
  decodeErrorResult,
  encodeFunctionData,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  size,
  slice,
} from 'viem';

import type { CanonicalL1State } from './l1-state.js';

/** What the vault takes to settle a request. All of it is public, and none of it is the payload. */
export type SettlementItem = { readonly id: Fr; readonly core: RelayCore; readonly witness: OutboxWitness };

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
  'error ProofObservation__Unresolved(uint256 epoch, uint256 index)',
  'error Outbox__AlreadyNullified(uint256 epoch, uint256 leafId)',
  'error Outbox__NothingToConsumeAtEpoch(uint256 epoch)',
]);

export function encodeSettle(items: Pick<SettlementItem, 'core' | 'witness'>[]): Hex {
  return encodeFunctionData({
    abi: RELAY_VAULT_ABI,
    functionName: 'settle',
    args: [items.map(({ core, witness }) => ({ request: relayCoreToAbi(core), paymentWitness: witness }))],
  });
}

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
  return items.map((item, i) => {
    if (areConsumed[i]) {
      return { status: 'settled' };
    }
    const { status, gasUsed, data, logs } = results[open.indexOf(item)];
    return status === 'failure'
      ? { status: 'refused', reason: describeVaultError(data) }
      : { status: 'ready', payments: getPayments(logs, [item], vault), gasUsed };
  });
}

/**
 * Returns who the vault pays for some requests, according to the events of the transaction that settles them.
 * @throws If the vault did not settle one of them.
 */
export function getPayments(logs: Log[], items: Pick<SettlementItem, 'id'>[], vault: EthAddress): SettlementPayment[] {
  const events = parseEventLogs({
    abi: RELAY_VAULT_ABI,
    eventName: ['RequestSettled', 'LatencyTipAccrued'],
    logs: logs.filter(log => isAddressEqual(log.address, vault.toString())),
  });
  return items.flatMap(({ id }) => {
    const own = events.filter(({ args }) => args.requestId === id.toString());
    if (!own.some(({ eventName }) => eventName === 'RequestSettled')) {
      throw new Error(`The vault did not say that it settled relay request ${id}`);
    }
    return own
      .map(
        ({ eventName, args }): SettlementPayment =>
          eventName === 'RequestSettled'
            ? {
                role: 'payee',
                beneficiary: EthAddress.fromString(args.payee),
                amount: args.gasPayment + args.netRelayTip,
              }
            : { role: 'prover', beneficiary: EthAddress.fromString(args.prover), amount: args.netTip },
      )
      .filter(({ amount }) => amount > 0n);
  });
}

/** Names the error with which the vault reverted. */
export function describeVaultError(data: Hex): string {
  try {
    return decodeErrorResult({ abi: EXPECTED_ERRORS_ABI, data }).errorName;
  } catch {
    return size(data) >= 4 ? `error ${slice(data, 0, 4)}` : 'no data';
  }
}
