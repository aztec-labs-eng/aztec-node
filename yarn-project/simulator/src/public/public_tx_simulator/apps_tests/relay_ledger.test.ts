import { DomainSeparator } from '@aztec-labs/constants';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { readTestData } from '@aztec-labs/foundation/testing/files';
import { RelayLedgerContract, RelayLedgerContractArtifact } from '@aztec-labs/noir-contracts.js/RelayLedger';
import type { PublicTxResult } from '@aztec-labs/stdlib/avm';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeLogTag, computePublicDataTreeLeafSlot, deriveStorageSlotInMap } from '@aztec-labs/stdlib/hash';
import { L2ToL1Message, ScopedL2ToL1Message } from '@aztec-labs/stdlib/messaging';
import { NativeWorldStateService } from '@aztec-labs/world-state/native';

import { getFunctionSelector } from '../../avm/testing/utils.js';
import { PublicTxSimulationTester } from '../../fixtures/public_tx_simulation_tester.js';

// @dependency ../../../../../relay-lib/fixtures/v1/debit_calls.json
const FIXTURES = 'yarn-project/relay-lib/fixtures/v1/debit_calls.json';

type DebitCase = { name: string; expected: { args: string[] } };
const { calls }: { calls: DebitCase[] } = JSON.parse(readTestData(FIXTURES).toString());

const TX_NULLIFIER = new Fr(420000);
const LARGEST_PAYLOAD_FIELDS = 2048;

/** The nullifier and the message by which the private half of the ledger issues a request, next to its debit call. */
type Request = { nullifier: Fr; message: ScopedL2ToL1Message; debitArgs: Fr[] };

describe('Public TX simulator apps tests: RelayLedger contract', () => {
  const sender = AztecAddress.fromNumberUnsafe(42);
  const vault = EthAddress.fromNumber(0x1234);

  let worldStateService: NativeWorldStateService;
  let tester: PublicTxSimulationTester;
  let ledger: AztecAddress;
  let debitSelector: Fr;

  beforeEach(async () => {
    worldStateService = await NativeWorldStateService.tmp();
    tester = await PublicTxSimulationTester.create(worldStateService);
    ({ address: ledger } = await tester.registerAndDeployContract([], sender, RelayLedgerContractArtifact));
    debitSelector = (await getFunctionSelector('_debit_v1', RelayLedgerContractArtifact)).toField();
  });

  afterEach(async () => {
    await tester.close();
    await worldStateService.close();
  });

  const makeRequest = (debitArgs: Fr[], seed = 1): Request => ({
    nullifier: new Fr(1000 + seed),
    message: new ScopedL2ToL1Message(new L2ToL1Message(vault, new Fr(2000 + seed)), ledger),
    debitArgs,
  });

  const getBalanceSlot = (app: Fr) =>
    deriveStorageSlotInMap(RelayLedgerContract.storage.balances.slot, AztecAddress.fromFieldUnsafe(app));

  const setBalance = async (app: Fr, balance: bigint) =>
    tester.setPublicStorage(ledger, await getBalanceSlot(app), new Fr(balance));

  /** Returns the last value that the transaction writes to the balance of an app, if it writes any. */
  const getWrittenBalance = async (app: Fr, { publicTxEffect }: PublicTxResult) => {
    const leafSlot = await computePublicDataTreeLeafSlot(ledger, await getBalanceSlot(app));
    return publicTxEffect.publicDataWrites.findLast(write => write.leafSlot.equals(leafSlot))?.value.toBigInt();
  };

  // Without a function name, the arguments are the raw calldata.
  const getDebitCall = ({ debitArgs }: Request) => ({
    sender: ledger,
    address: ledger,
    args: [debitSelector, ...debitArgs],
  });

  const simulate = (requests: Request[], setupRequests: Request[] = []) =>
    tester.simulateTx(
      sender,
      setupRequests.map(getDebitCall),
      requests.map(getDebitCall),
      /*teardownCall=*/ undefined,
      /*feePayer=*/ sender,
      {
        nonRevertible: {
          nullifiers: [TX_NULLIFIER, ...setupRequests.map(r => r.nullifier)],
          l2ToL1Msgs: setupRequests.map(r => r.message),
        },
        revertible: { nullifiers: requests.map(r => r.nullifier), l2ToL1Msgs: requests.map(r => r.message) },
      },
    );

  const expectRequested = async (request: Request) => {
    const [app, reservation, ...rest] = request.debitArgs.slice(0, 6);
    await setBalance(app, reservation.toBigInt() + 7n);

    const result = await simulate([request]);

    expect(result.revertCode.isOK()).toBe(true);
    const { nullifiers, l2ToL1Msgs, publicLogs } = result.publicTxEffect;
    expect(nullifiers).toEqual([TX_NULLIFIER, request.nullifier]);
    expect(l2ToL1Msgs).toEqual([request.message]);
    expect(publicLogs).toHaveLength(1);
    expect(publicLogs[0].contractAddress).toEqual(ledger);
    const { eventSelector } = RelayLedgerContract.events.RelayRequested;
    const tag = await computeLogTag(eventSelector.toField(), DomainSeparator.EVENT_LOG_TAG);
    expect(publicLogs[0].getEmittedFields()).toEqual([tag, app, ...rest]);
    expect(await getWrittenBalance(app, result)).toEqual(7n);
  };

  const expectNothingRequested = async (apps: Fr[], result: PublicTxResult) => {
    expect(result.revertCode.isOK()).toBe(false);
    const { nullifiers, l2ToL1Msgs, publicLogs } = result.publicTxEffect;
    expect(nullifiers).toEqual([TX_NULLIFIER]);
    expect(l2ToL1Msgs).toEqual([]);
    expect(publicLogs).toEqual([]);
    for (const app of apps) {
      expect(await getWrittenBalance(app, result)).toBeUndefined();
    }
  };

  const getDebitArgs = (name: string) => calls.find(call => call.name === name)!.expected.args.map(Fr.fromHexString);

  it.each(calls.map(call => call.name))('debits the app when its payload follows the arguments: %s', async name => {
    await expectRequested(makeRequest(getDebitArgs(name)));
  });

  it('debits the app when the largest payload follows the arguments', async () => {
    const payload = times(LARGEST_PAYLOAD_FIELDS, i => new Fr(i + 1));
    await expectRequested(makeRequest([...getDebitArgs('vanilla').slice(0, 6), ...payload]));
  });

  it('leaves nothing of a request that the balance does not cover', async () => {
    const debitArgs = getDebitArgs('vanilla');
    const [app, reservation] = debitArgs;
    await setBalance(app, reservation.toBigInt() - 1n);

    await expectNothingRequested([app], await simulate([makeRequest(debitArgs)]));
  });

  it('leaves nothing of a request if a later public call reverts', async () => {
    const debitArgs = getDebitArgs('vanilla');
    const [app, reservation] = debitArgs;
    const otherApp = new Fr(77);
    await setBalance(app, reservation.toBigInt());

    // The other app has no balance.
    const requests = [makeRequest(debitArgs), makeRequest([otherApp, ...debitArgs.slice(1)], 2)];
    await expectNothingRequested([app, otherApp], await simulate(requests));
  });

  it('rejects a transaction whose setup makes a request that the balance does not cover', async () => {
    const debitArgs = getDebitArgs('vanilla');
    await setBalance(debitArgs[0], debitArgs[1].toBigInt() - 1n);

    await expect(simulate([], [makeRequest(debitArgs)])).rejects.toThrow(
      `[SETUP] UNRECOVERABLE ERROR! Enqueued call to ${ledger}`,
    );
  });

  it('keeps a request made in setup, and its payment, if a later public call reverts', async () => {
    const debitArgs = getDebitArgs('vanilla');
    const [app, reservation] = debitArgs;
    await setBalance(app, reservation.toBigInt() + 7n);
    const request = makeRequest(debitArgs);

    const result = await simulate([makeRequest([new Fr(77), ...debitArgs.slice(1)], 2)], [request]);

    expect(result.revertCode.isOK()).toBe(false);
    const { nullifiers, l2ToL1Msgs, publicLogs } = result.publicTxEffect;
    expect(nullifiers).toEqual([TX_NULLIFIER, request.nullifier]);
    expect(l2ToL1Msgs).toEqual([request.message]);
    expect(publicLogs).toHaveLength(1);
    expect(await getWrittenBalance(app, result)).toEqual(7n);
  });
});
