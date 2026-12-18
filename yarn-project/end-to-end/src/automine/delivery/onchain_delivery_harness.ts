import { type InitialAccountData, generateSchnorrAccounts } from '@aztec-labs/accounts/testing';
import type { FieldLike } from '@aztec-labs/aztec.js/abi';
import { NO_FROM } from '@aztec-labs/aztec.js/account';
import type { AztecAddress, CompleteAddress } from '@aztec-labs/aztec.js/addresses';
import {
  BatchCall,
  type ContractFunctionInteraction,
  type ContractInstanceWithAddress,
} from '@aztec-labs/aztec.js/contracts';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import type { AccountManager } from '@aztec-labs/aztec.js/wallet';
import { APP_MAX_CALLS } from '@aztec-labs/entrypoints/encoding';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import {
  type DeliveryEvent,
  OnchainDeliveryTestContract,
} from '@aztec-labs/noir-test-contracts.js/OnchainDeliveryTest';
import type { CustomRequest, ResolveCustomRequest, ResolveMessagingSecretStrategy } from '@aztec-labs/pxe/config';
import type { AztecNodeDebug } from '@aztec-labs/stdlib/interfaces/client';
import { jest } from '@jest/globals';

import { AUTOMINE_E2E_OPTS } from '../../fixtures/fixtures.js';
import { ensureHandshakeRegistryPublished, setup, setupPXEAndGetWallet } from '../../fixtures/setup.js';
import { TestWallet } from '../../test-wallet/test_wallet.js';

// Builds the hook serving custom requests issued during the sender's simulations. Installed on the sender PXE at
// creation but built only once the recipient exists, since serving typically needs the recipient's wallet and keys.
export type CustomRequestResponder = (
  recipient: TestWallet,
  recipientAccount: InitialAccountData,
  recipientCompleteAddress: CompleteAddress,
) => ResolveCustomRequest;

export type Mode = 'constrained' | 'unconstrained';

// A single mode applies to both the event and note sends; `{ events, notes }` sends each in its own mode, which
// exercises cross-mode handshake reuse: bootstrap in one mode, deliver in the other on the same handshake.
export type DeliveryMode = Mode | { events: Mode; notes: Mode };

// What a cell's additional tests can use.
export type DeliveryCell = {
  // Bound to the sender's wallet.
  contract: OnchainDeliveryTestContract;
  sender: AztecAddress;
  recipient: AztecAddress;
  // The recipient PXE.
  walletRecipient: TestWallet;
  // The values of the notes the baseline assertions expect the recipient to have.
  noteValues: bigint[];
  // Reads the values of the recipient's notes from a wallet that holds the recipient.
  readNoteValues: (wallet: TestWallet) => Promise<bigint[]>;
  // Creates a PXE that holds the recipient and nothing else, as if restored from their keys.
  restoreRecipientWallet: () => Promise<TestWallet>;
  // Builds the sender's call that sends the recipient a note of `value`, in the cell's note mode.
  sendNote: (value: bigint) => ContractFunctionInteraction;
};

const formatMode = (mode: DeliveryMode): string => (typeof mode === 'string' ? mode : `${mode.events}->${mode.notes}`);

// Onchain private delivery has two orthogonal axes: the delivery MODE (constrained = nullifier-chained sequence;
// unconstrained = no nullifier, windowed scan) and the messaging-secret SOURCE, which the wallet's
// `resolveMessagingSecretStrategy` hook selects. This harness exercises (strategy, mode) cells end to end across two
// PXEs that share only a node: the sender PXE sends, the recipient PXE discovers purely from onchain logs plus the
// HandshakeRegistry.
//
// Cross-PXE is the meaningful setup: the recipient PXE holds no sender state, so a cell only "discovers" a message if
// the source truly reached it.
export function buildMessageDeliveryTest(opts: {
  // Names the messaging-secret source, e.g. 'non-interactive handshake' or 'arbitrary secret'. The describe title is
  // derived as `${strategy} x ${mode}`, followed by ` in one tx` when `txs` is 'one for all sends'.
  strategy: string;
  mode: DeliveryMode;
  // Required: every cell states its source explicitly rather than leaning on the PXE default (covered by unit tests).
  senderHook: ResolveMessagingSecretStrategy;
  // Recipient-side setup the source requires (e.g. registering a raw arbitrary secret); runs once after deployment.
  recipientRegistration?: (
    recipient: TestWallet,
    recipientAddress: AztecAddress,
    sender: AztecAddress,
    recipientAccount: InitialAccountData,
  ) => Promise<void>;
  // Serves the custom requests issued during the sender's simulations (e.g. the registry's interactive-handshake
  // signature request).
  customRequestResponder?: CustomRequestResponder;
  // Who receives the deliveries:
  // - 'recipient-pxe' (the default): an account only the recipient PXE holds.
  // - 'recipient-and-sender-pxes': that account, also registered on the sender PXE and added to the scopes of each
  //   send. The recipient PXE still holds no sender state.
  // - 'sender': the recipient is the sender itself, and so the sender PXE acts as the recipient PXE.
  recipientSetup?: 'recipient-pxe' | 'recipient-and-sender-pxes' | 'sender';
  // How the sends are grouped into txs:
  // - 'one per send' (the default): each send is its own tx.
  // - 'one for all sends': every send goes in one tx, so each later send sees the earlier ones only as the tx's
  //   pending state.
  txs?: 'one per send' | 'one for all sends';
  // Extra `it()`s to register in this cell's suite, e.g. assertions against state a custom `senderHook` recorded.
  // Called inside the same `describe`, after the two baseline assertions below, so it shares their `beforeAll`
  // instead of depending on Jest's cross-`describe` execution order. `getCell` can only be called from within a test,
  // as the `beforeAll` sets the cell up.
  additionalTests?: (getCell: () => DeliveryCell) => void;
}) {
  const {
    strategy,
    mode,
    senderHook,
    recipientRegistration,
    customRequestResponder,
    recipientSetup = 'recipient-pxe',
    txs = 'one per send',
    additionalTests,
  } = opts;
  const description = `${strategy} x ${formatMode(mode)}${txs === 'one for all sends' ? ' in one tx' : ''}`;

  describe(description, () => {
    jest.setTimeout(300_000);

    // A tx holds at most APP_MAX_CALLS calls, which a single-tx cell splits between its events and its notes.
    const maxSendsPerKind = txs === 'one for all sends' ? Math.floor(APP_MAX_CALLS / 2) : Infinity;
    const eventValues = [10n, 20n, 30n].slice(0, maxSendsPerKind);
    const noteValues = [40n, 50n, 60n].slice(0, maxSendsPerKind);

    let aztecNode: AztecNode & AztecNodeDebug;
    let walletSender: TestWallet;
    let walletRecipient: TestWallet;
    let sender: AztecAddress;
    let recipient: AztecAddress;
    let contractSender: OnchainDeliveryTestContract;
    let contractInstance: ContractInstanceWithAddress;
    let teardownSender: () => Promise<void>;
    let teardownRecipient: () => Promise<void>;
    const teardownsOfRestoredRecipients: (() => Promise<void>)[] = [];
    // Discovery results captured in beforeAll, so the assertions in the actual tests below stay pure.
    // A failure during delivery fails beforeAll loudly instead of being swallowed as an expected red.
    let discoveredEvents: FieldLike[];
    let readNotes: bigint[];

    const { events: eventMode, notes: noteMode } = typeof mode === 'string' ? { events: mode, notes: mode } : mode;
    const sendEvent = (value: bigint) =>
      eventMode === 'constrained'
        ? contractSender.methods.emit_event(recipient, value)
        : contractSender.methods.emit_event_unconstrained(recipient, value);
    const sendNote = (value: bigint) =>
      noteMode === 'constrained'
        ? contractSender.methods.emit_note(recipient, value)
        : contractSender.methods.emit_note_unconstrained(recipient, value);

    let additionallyFundedAccounts: InitialAccountData[];
    let recipientAccount: AccountManager | undefined;
    let customRequestCount = 0;

    const createRecipientAccount = (wallet: TestWallet) =>
      wallet.createSchnorrAccount(
        additionallyFundedAccounts[0].secret,
        additionallyFundedAccounts[0].salt,
        additionallyFundedAccounts[0].signingKey,
      );

    const readNoteValues = async (wallet: TestWallet): Promise<bigint[]> => {
      const contract = OnchainDeliveryTestContract.at(contractSender.address, wallet);
      const { result } = await contract.methods.get_note_values(recipient).simulate({ from: recipient });
      return result.storage.slice(0, Number(result.len));
    };

    const restoreRecipientWallet = async (): Promise<TestWallet> => {
      const { wallet, teardown } = await setupPXEAndGetWallet(
        aztecNode,
        aztecNode,
        {},
        undefined,
        'pxe-restored-recipient',
      );
      teardownsOfRestoredRecipients.push(teardown);
      await createRecipientAccount(wallet);
      await wallet.registerContract(contractInstance, OnchainDeliveryTestContract.artifact);
      return wallet;
    };

    beforeAll(async () => {
      // The sender PXE holds the sender and carries this cell's messaging-secret-strategy hook. The recipient is funded
      // at genesis here but created and deployed on the isolated recipient PXE below, so it carries no sender state
      // from other cells.
      ({
        aztecNode,
        additionallyFundedAccounts,
        wallet: walletSender,
        accounts: [sender],
        teardown: teardownSender,
      } = await setup(1, {
        ...AUTOMINE_E2E_OPTS,
        additionallyFundedAccounts: await generateSchnorrAccounts(1, 'schnorr'),
        pxeCreationOptions: {
          hooks: {
            resolveMessagingSecretStrategy: senderHook,
            resolveCustomRequest: async (request: CustomRequest) => {
              if (!customRequestResponder) {
                throw new Error('A custom request arrived but this test cell has no customRequestResponder configured');
              }
              if (!recipientAccount) {
                throw new Error('A custom request arrived before the recipient wallet was created');
              }
              customRequestCount++;
              const respond = customRequestResponder(
                walletRecipient,
                additionallyFundedAccounts[0],
                await recipientAccount.getCompleteAddress(),
              );
              return respond(request);
            },
          },
        },
      }));

      if (recipientSetup === 'sender') {
        walletRecipient = walletSender;
        teardownRecipient = () => Promise.resolve();
        recipient = sender;
      } else {
        ({ wallet: walletRecipient, teardown: teardownRecipient } = await setupPXEAndGetWallet(
          aztecNode,
          aztecNode,
          {},
          undefined,
          'pxe-recipient',
        ));
        recipientAccount = await createRecipientAccount(walletRecipient);
        await (await recipientAccount.getDeployMethod()).send({ from: NO_FROM });
        recipient = recipientAccount.address;
      }

      await ensureHandshakeRegistryPublished(walletSender, sender);
      ({ contract: contractSender, instance: contractInstance } = await OnchainDeliveryTestContract.deploy(
        walletSender,
      ).send({ from: sender }));

      await ensureHandshakeRegistryPublished(walletRecipient, recipient);
      await walletRecipient.registerContract(contractInstance, OnchainDeliveryTestContract.artifact);

      await recipientRegistration?.(walletRecipient, recipient, sender, additionallyFundedAccounts[0]);

      if (recipientSetup === 'recipient-and-sender-pxes') {
        await createRecipientAccount(walletSender);
      }
      const sendOpts = {
        from: sender,
        additionalScopes: recipientSetup === 'recipient-and-sender-pxes' ? [recipient] : [],
      };

      // Constrained sends to one pair are strictly ordered, so separate txs are delivered one at a time. The first send
      // bootstraps the handshake (when the source is a handshake); the rest reuse it.
      const blockNumbers: number[] = [];
      if (txs === 'one for all sends') {
        const { receipt } = await new BatchCall(walletSender, [
          ...eventValues.map(sendEvent),
          ...noteValues.map(sendNote),
        ]).send(sendOpts);
        blockNumbers.push(receipt.blockNumber!);
      } else {
        for (const value of eventValues) {
          const { receipt } = await sendEvent(value).send(sendOpts);
          blockNumbers.push(receipt.blockNumber!);
        }
        for (const value of noteValues) {
          await sendNote(value).send(sendOpts);
        }
      }

      await walletRecipient.sync();

      const events = await walletRecipient.getPrivateEvents<DeliveryEvent>(
        OnchainDeliveryTestContract.events.DeliveryEvent,
        {
          contractAddress: contractSender.address,
          fromBlock: BlockNumber(Math.min(...blockNumbers)),
          toBlock: BlockNumber(Math.max(...blockNumbers) + 1),
          scopes: [recipient],
        },
      );
      discoveredEvents = events.map(e => e.event.value);

      readNotes = await readNoteValues(walletRecipient);
    });

    afterAll(async () => {
      await Promise.all(teardownsOfRestoredRecipients.map(teardown => teardown()));
      await teardownRecipient();
      await teardownSender();
    });

    it('the recipient PXE discovers the events delivered by the sender PXE', () => {
      expect(discoveredEvents.length).toBe(eventValues.length);
      for (const value of eventValues) {
        expect(discoveredEvents).toContainEqual(value);
      }
    });

    it('the recipient PXE reads back the notes delivered by the sender PXE', () => {
      expect(readNotes).toEqual(noteValues);
    });

    if (customRequestResponder) {
      it('the custom request hook fires exactly once, on the send that bootstraps the messaging secret', () => {
        expect(customRequestCount).toBe(1);
      });
    }

    additionalTests?.(() => ({
      contract: contractSender,
      sender,
      recipient,
      walletRecipient,
      noteValues,
      readNoteValues,
      restoreRecipientWallet,
      sendNote,
    }));
  });
}
