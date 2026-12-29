import { readTestData } from '@aztec-labs/foundation/testing/files';
import { RelayLedgerContract } from '@aztec-labs/noir-contracts.js/RelayLedger';
import { EventSelector, FunctionSelector, decodeFunctionSignature } from '@aztec-labs/stdlib/abi';

import {
  RELAY_DEBIT_SELECTOR_V1,
  RELAY_LEDGER_BALANCES_SLOT,
  RELAY_REQUESTED_EVENT_SELECTOR_V1,
  RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1,
  RELAY_WITHDRAW_SELECTOR_V1,
} from './ledger.js';

const { entries }: { entries: { type: string; signature: string; selector: string }[] } = JSON.parse(
  readTestData('yarn-project/relay-lib/fixtures/v1/ledger_selectors.json').toString(),
);
const getEntry = (type: string, name: string) =>
  entries.find(entry => entry.type === type && entry.signature.startsWith(`${name}(`))!;

describe('ledger selectors', () => {
  it.each([
    ['_debit_v1', '_debit', RELAY_DEBIT_SELECTOR_V1],
    ['withdraw', 'withdraw', RELAY_WITHDRAW_SELECTOR_V1],
  ])('have the only version of the function %s of the compiled contract', async (name, prefix, constant) => {
    const { signature, selector } = getEntry('function', name);
    const functions = RelayLedgerContract.artifact.nonDispatchPublicFunctions.filter(fn => fn.name.startsWith(prefix));
    expect(functions.map(fn => decodeFunctionSignature(fn.name, fn.parameters))).toEqual([signature]);
    expect((await FunctionSelector.fromSignature(signature)).toString()).toEqual(selector);
    expect(constant.toString()).toEqual(selector);
  });

  it.each([
    ['RelayRequested' as const, RELAY_REQUESTED_EVENT_SELECTOR_V1],
    ['WithdrawalRequested' as const, RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1],
  ])('have the event %s of the compiled contract', async (name, constant) => {
    const { signature, selector } = getEntry('event', name);
    expect(RelayLedgerContract.events[name].eventSelector.toString()).toEqual(selector);
    expect((await EventSelector.fromSignature(signature)).toString()).toEqual(selector);
    expect(constant.toString()).toEqual(selector);
  });
});

describe('ledger storage', () => {
  it('has the balances where the compiled contract has them', () => {
    expect(RELAY_LEDGER_BALANCES_SLOT).toEqual(RelayLedgerContract.storage.balances.slot);
  });
});
