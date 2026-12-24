import { readTestData } from '@aztec-labs/foundation/testing/files';
import { RelayLedgerContract } from '@aztec-labs/noir-contracts.js/RelayLedger';
import { EventSelector, FunctionSelector, decodeFunctionSignature } from '@aztec-labs/stdlib/abi';

import { RELAY_DEBIT_SELECTOR_V1, RELAY_REQUESTED_EVENT_SELECTOR_V1 } from './ledger.js';

const { entries }: { entries: { type: string; signature: string; selector: string }[] } = JSON.parse(
  readTestData('yarn-project/relay-lib/fixtures/v1/ledger_selectors.json').toString(),
);
const getEntry = (type: string) => entries.find(entry => entry.type === type)!;

describe('ledger selectors', () => {
  it('have the debit function of the compiled contract', async () => {
    const { signature, selector } = getEntry('function');
    const debits = RelayLedgerContract.artifact.nonDispatchPublicFunctions.filter(fn => fn.name.startsWith('_debit'));
    expect(debits.map(fn => decodeFunctionSignature(fn.name, fn.parameters))).toEqual([signature]);
    expect((await FunctionSelector.fromSignature(signature)).toString()).toEqual(selector);
    expect(RELAY_DEBIT_SELECTOR_V1.toString()).toEqual(selector);
  });

  it('have the event of the compiled contract', async () => {
    const { signature, selector } = getEntry('event');
    expect(RelayLedgerContract.events.RelayRequested.eventSelector.toString()).toEqual(selector);
    expect((await EventSelector.fromSignature(signature)).toString()).toEqual(selector);
    expect(RELAY_REQUESTED_EVENT_SELECTOR_V1.toString()).toEqual(selector);
  });
});
