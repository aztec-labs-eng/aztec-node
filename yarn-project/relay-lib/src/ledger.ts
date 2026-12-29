import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EventSelector, FunctionSelector } from '@aztec-labs/stdlib/abi';

import type { RelayTerms } from './core.js';

/**
 * Selector of the public function by which the ledger debits an app: `_debit_v1((Field),u128,Field,Field,Field,Field)`.
 * It is the same for payloads of all sizes, and for proof-only requests.
 */
export const RELAY_DEBIT_SELECTOR_V1 = FunctionSelector.fromString('0x5f8a33cb');

/** Selector of the event that the debit call emits: `RelayRequested((Field),Field,Field,Field,Field)`. */
export const RELAY_REQUESTED_EVENT_SELECTOR_V1 = EventSelector.fromString('0xa30b9db8');

/** Selector of the public function by which an app withdraws from its balance: `withdraw(u128,(Field),Field)`. */
export const RELAY_WITHDRAW_SELECTOR_V1 = FunctionSelector.fromString('0x962a919d');

/** Selector of the event that a withdrawal emits: `WithdrawalRequested((Field),Field,u128,(Field))`. */
export const RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1 = EventSelector.fromString('0x769ba89c');

/** Slot in the storage of the ledger of the map with the balance of each app. */
export const RELAY_LEDGER_BALANCES_SLOT = new Fr(1);

/** Converts terms to the `RelayTerms` struct of the Noir library, as the functions of a contract take it. */
export function relayTermsToNoir(terms: RelayTerms) {
  /* eslint-disable camelcase */
  return {
    max_total_gas_limit: terms.maxTotalGasLimit,
    max_args_len: terms.maxArgsLen,
    max_aztec_per_gas: terms.maxAztecPerGas,
    max_priority_aztec_per_gas: terms.maxPriorityAztecPerGas,
    execution_authority_id: terms.executionAuthorityId,
    relay_tip: terms.relayTip,
    deadline: terms.deadline,
    latency_tip: terms.latencyTip,
    latency_deadline: terms.latencyDeadline,
  };
  /* eslint-enable camelcase */
}
