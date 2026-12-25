import { DomainSeparator } from '@aztec-labs/constants';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { readTestData } from '@aztec-labs/foundation/testing/files';
import { RelayLedgerContract, RelayLedgerContractArtifact } from '@aztec-labs/noir-contracts.js/RelayLedger';
import type { PublicTxResult } from '@aztec-labs/stdlib/avm';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  computeLogTag,
  computePublicDataTreeLeafSlot,
  deriveStorageSlotInMap,
  siloNullifier,
} from '@aztec-labs/stdlib/hash';
import {
  L1Actor,
  L1ToL2Message,
  L2Actor,
  L2ToL1Message,
  ScopedL2ToL1Message,
  computeFeeJuiceMessageNullifier,
} from '@aztec-labs/stdlib/messaging';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import { NativeWorldStateService } from '@aztec-labs/world-state/native';

import { getFunctionSelector } from '../../avm/testing/utils.js';
import { PublicTxSimulationTester, defaultGlobals } from '../../fixtures/public_tx_simulation_tester.js';

// @dependency ../../../../../relay-lib/fixtures/v1/debit_calls.json
const FIXTURES = 'yarn-project/relay-lib/fixtures/v1/debit_calls.json';
// @dependency ../../../../../relay-lib/fixtures/v1/credits.json
const CREDIT_FIXTURES = 'yarn-project/relay-lib/fixtures/v1/credits.json';

type DebitCase = { name: string; expected: { args: string[] } };
const { calls }: { calls: DebitCase[] } = JSON.parse(readTestData(FIXTURES).toString());

type CreditFixtures = {
  secret: string;
  secretHash: string;
  credits: { app: string; amount: string; expected: { content: string } }[];
};
const { secret, secretHash, credits }: CreditFixtures = JSON.parse(readTestData(CREDIT_FIXTURES).toString());

const MAX_BALANCE = 2n ** 128n - 1n;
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
  let ledgerVault: EthAddress;
  let debitSelector: Fr;

  beforeEach(async () => {
    worldStateService = await NativeWorldStateService.tmp();
    tester = await PublicTxSimulationTester.create(worldStateService);
    const instance = await tester.registerAndDeployContract([], sender, RelayLedgerContractArtifact);
    ledger = instance.address;
    ledgerVault = EthAddress.fromField(instance.immutablesHash);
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

  describe('withdrawals', () => {
    const app = AztecAddress.fromNumberUnsafe(77);
    const recipient = EthAddress.fromNumber(0xbeef);

    const withdraw = (...withdrawals: { amount: bigint; salt: number }[]) =>
      tester.simulateTx(
        sender,
        /*setupCalls=*/ [],
        withdrawals.map(({ amount, salt }) => ({
          sender: app,
          address: ledger,
          fnName: 'withdraw',
          args: [amount, recipient, salt],
        })),
        /*teardownCall=*/ undefined,
        /*feePayer=*/ sender,
        { nonRevertible: { nullifiers: [TX_NULLIFIER] } },
      );

    it('debit the app, and send a message to the vault next to the nullifier of its content', async () => {
      await setBalance(app.toField(), 1000n);

      const result = await withdraw({ amount: 300n, salt: 1 }, { amount: 300n, salt: 2 });

      expect(result.revertCode.isOK()).toBe(true);
      const { nullifiers, l2ToL1Msgs, publicLogs } = result.publicTxEffect;
      expect(l2ToL1Msgs).toHaveLength(2);
      const ids = l2ToL1Msgs.map(({ message }) => message.content);
      expect(ids[0]).not.toEqual(ids[1]);
      expect(l2ToL1Msgs).toEqual(ids.map(id => new ScopedL2ToL1Message(new L2ToL1Message(ledgerVault, id), ledger)));
      expect(nullifiers).toEqual([TX_NULLIFIER, ...(await Promise.all(ids.map(id => siloNullifier(ledger, id))))]);
      const { eventSelector } = RelayLedgerContract.events.WithdrawalRequested;
      const tag = await computeLogTag(eventSelector.toField(), DomainSeparator.EVENT_LOG_TAG);
      expect(publicLogs.map(log => log.getEmittedFields())).toEqual(
        [1, 2].map(salt => [tag, app.toField(), new Fr(salt), new Fr(300), recipient.toField()]),
      );
      expect(await getWrittenBalance(app.toField(), result)).toEqual(400n);
    });

    it.each([
      ['the balance does not cover it', { amount: 401n, salt: 2 }],
      ['a later one repeats it', { amount: 600n, salt: 1 }],
    ])('leave nothing if %s', async (_, second) => {
      await setBalance(app.toField(), second.salt === 1 ? 1200n : 1000n);
      await expectNothingRequested([app.toField()], await withdraw({ amount: 600n, salt: 1 }, second));
    });
  });

  describe('when a credit overflows the balance', () => {
    const app = Fr.fromHexString(credits[0].app);
    const amount = Fr.fromString(credits[0].amount);

    /** Adds the message of the credit to the message tree, and returns its index and its nullifier. */
    const sendCredit = async () => {
      const { size } = await tester.merkleTrees.getTreeInfo(MerkleTreeId.L1_TO_L2_MESSAGE_TREE);
      const index = new Fr(size);
      const messageHash = new L1ToL2Message(
        new L1Actor(ledgerVault, defaultGlobals().chainId.toNumber()),
        new L2Actor(ledger, defaultGlobals().version.toNumber()),
        Fr.fromHexString(credits[0].expected.content),
        Fr.fromHexString(secretHash),
        index,
      ).hash();
      await tester.merkleTrees.appendLeaves(MerkleTreeId.L1_TO_L2_MESSAGE_TREE, [messageHash]);
      const nullifier = await computeFeeJuiceMessageNullifier(messageHash, Fr.fromHexString(secret));
      return { index, nullifier: await siloNullifier(ledger, nullifier) };
    };

    const getPublicCredit = (index: Fr) => ({ address: ledger, fnName: 'credit_public', args: [app, amount, index] });
    const privateCredit = () => ({ sender: ledger, address: ledger, fnName: '_credit', args: [app, amount] });

    const creditInPublic = (index: Fr, txNullifier: Fr) =>
      tester.simulateTx(
        sender,
        /*setupCalls=*/ [],
        [getPublicCredit(index)],
        /*teardownCall=*/ undefined,
        /*feePayer=*/ sender,
        { nonRevertible: { nullifiers: [txNullifier] } },
      );

    /** Runs the public half of a private delivery, next to the nullifier that the private half emits. */
    const creditInPrivate = (messageNullifier: Fr, txNullifier: Fr) =>
      tester.simulateTx(
        sender,
        /*setupCalls=*/ [],
        [privateCredit()],
        /*teardownCall=*/ undefined,
        /*feePayer=*/ sender,
        { nonRevertible: { nullifiers: [txNullifier] }, revertible: { nullifiers: [messageNullifier] } },
      );

    const expectNotCredited = async (result: PublicTxResult) => {
      expect(result.revertCode.isOK()).toBe(false);
      expect(result.publicTxEffect.nullifiers).toEqual([TX_NULLIFIER]);
      expect(await getWrittenBalance(app, result)).toBeUndefined();
    };

    const expectCredited = async (result: PublicTxResult, txNullifier: Fr, messageNullifier: Fr) => {
      expect(result.revertCode.isOK()).toBe(true);
      expect(result.publicTxEffect.nullifiers).toEqual([txNullifier, messageNullifier]);
      expect(await getWrittenBalance(app, result)).toEqual(MAX_BALANCE);
    };

    const retryNullifier = new Fr(420001);

    it.each(['public', 'private'])('keeps the message for a retry if it is delivered in %s', async mode => {
      const { index, nullifier } = await sendCredit();
      await setBalance(app, MAX_BALANCE - amount.toBigInt() + 1n);
      const isPublic = mode === 'public';
      await expectNotCredited(
        await (isPublic ? creditInPublic(index, TX_NULLIFIER) : creditInPrivate(nullifier, TX_NULLIFIER)),
      );

      // The app spends just enough for the credit to fit.
      await setBalance(app, MAX_BALANCE - amount.toBigInt());
      // The retry in public also checks that the message is still in the tree and not nullified.
      await expectCredited(await creditInPublic(index, retryNullifier), retryNullifier, nullifier);
    });

    it.each(['public', 'private'])(
      'rejects the transaction if it is delivered in %s in the setup phase',
      async mode => {
        const { index, nullifier } = await sendCredit();
        await setBalance(app, MAX_BALANCE - amount.toBigInt() + 1n);
        const isPublic = mode === 'public';

        await expect(
          tester.simulateTx(
            sender,
            /*setupCalls=*/ [isPublic ? getPublicCredit(index) : privateCredit()],
            /*appCalls=*/ [],
            /*teardownCall=*/ undefined,
            /*feePayer=*/ sender,
            { nonRevertible: { nullifiers: isPublic ? [TX_NULLIFIER] : [TX_NULLIFIER, nullifier] } },
          ),
        ).rejects.toThrow(`[SETUP] UNRECOVERABLE ERROR! Enqueued call to ${ledger}`);
      },
    );
  });
});
