import { type InitialAccountData, generateSchnorrAccounts } from '@aztec-labs/accounts/testing';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { OffchainEffectContract, type TestEvent } from '@aztec-labs/noir-test-contracts.js/OffchainEffect';
import { jest } from '@jest/globals';

import { COMPILED_WITH_6_3_OR_LATER, offchainMessagePayload } from '../../fixtures/contract_artifacts.js';
import { registerPostQuantumPublicKey } from '../../fixtures/post_quantum_public_key.js';
import type { TestWallet } from '../../test-wallet/test_wallet.js';
import { proveInteraction } from '../../test-wallet/utils.js';
import { AutomineTestContext } from '../automine_test_context.js';

const TIMEOUT = 300_000;

// Covers the offchain-effect mechanism: effects returned from send(), effects returned from
// proveInteraction, and the offchain-message delivery flow (emitting an event or note as an
// offchain message, then delivering it via offchain_receive and retrieving via getPrivateEvents).
// Single automine node, two funded accounts, two OffchainEffectContract instances.
describe('automine/effects/offchain_effect', () => {
  let contract1: OffchainEffectContract;
  let contract2: OffchainEffectContract;

  jest.setTimeout(TIMEOUT);

  let wallet: TestWallet;
  let defaultAccountAddress: AztecAddress;
  let postQuantumAccount: InitialAccountData;
  let teardown: () => Promise<void>;
  beforeAll(async () => {
    [postQuantumAccount] = await generateSchnorrAccounts(1);
    ({
      teardown,
      wallet,
      accounts: [defaultAccountAddress],
    } = (
      await AutomineTestContext.setup({ numberOfAccounts: 1, additionallyFundedAccounts: [postQuantumAccount] })
    ).context);
    ({ contract: contract1 } = await OffchainEffectContract.deploy(wallet).send({ from: defaultAccountAddress }));
    ({ contract: contract2 } = await OffchainEffectContract.deploy(wallet).send({ from: defaultAccountAddress }));
  });

  afterAll(() => teardown());

  // Sends emit_offchain_effects with 2 effects; asserts the returned offchainEffects array has
  // length 2, that effects are reversed (popped from BoundedVec end), and contractAddresses match.
  it('should return offchain effects from send', async () => {
    const effects = times(2, () => ({
      data: [Fr.random(), Fr.random(), Fr.random(), Fr.random(), Fr.random()],
      // eslint-disable-next-line camelcase
      next_contract: contract1.address,
    }));

    const { receipt, offchainEffects } = await contract1.methods
      .emit_offchain_effects(effects)
      .send({ from: defaultAccountAddress });

    expect(receipt.hasExecutionSucceeded()).toBe(true);
    // Effects are popped from the end of the BoundedVec, so they come out reversed
    expect(offchainEffects).toHaveLength(2);
    expect(offchainEffects[0].contractAddress).toEqual(contract1.address);
    expect(offchainEffects[0].data).toEqual(effects[1].data);
    expect(offchainEffects[1].contractAddress).toEqual(contract1.address);
    expect(offchainEffects[1].data).toEqual(effects[0].data);
  });

  // Proves emit_offchain_effects with 3 effects via proveInteraction; asserts that
  // provenTx.offchainEffects matches the expected reversed order with correct contractAddresses.
  it('should emit offchain effects', async () => {
    const effects = times(3, i => ({
      data: [Fr.random(), Fr.random(), Fr.random(), Fr.random(), Fr.random()],
      // eslint-disable-next-line camelcase
      next_contract: i % 2 === 0 ? contract2.address : contract1.address,
    }));

    const provenTx = await proveInteraction(wallet, contract1.methods.emit_offchain_effects(effects), {
      from: defaultAccountAddress,
    });

    // The expected order of offchain effects is the reverse because the messages are popped from the end of the input
    // BoundedVec.
    const expectedOffchainEffects = effects
      .map((effect, i) => ({
        data: effect.data,
        contractAddress: i % 2 == 0 ? contract1.address : contract2.address,
      }))
      .reverse();

    expect(provenTx.offchainEffects).toEqual(expectedOffchainEffects);
  });

  // Proves emit_offchain_effects with empty input; asserts provenTx.offchainEffects is empty.
  it('should not emit any offchain effects', async () => {
    const provenTx = await proveInteraction(wallet, contract1.methods.emit_offchain_effects([]), {
      from: defaultAccountAddress,
    });
    expect(provenTx.offchainEffects).toEqual([]);
  });

  // Sends emit_event_as_offchain_message_for_msg_sender, captures the offchain message, delivers
  // it via offchain_receive (simulated), and retrieves the event from PXE via getPrivateEvents.
  it('should emit event as offchain message and process it', async () => {
    const [a, b, c] = [1n, 2n, 3n];
    const recipient = defaultAccountAddress;

    const { receipt, offchainMessages } = await contract1.methods
      .emit_event_as_offchain_message_for_msg_sender(a, b, c)
      .send({ from: defaultAccountAddress });

    expect(offchainMessages).toHaveLength(1);
    const msg = offchainMessages[0];
    expect(msg.recipient).toEqual(recipient);

    // Deliver the offchain message via offchain_receive
    await contract1.methods
      .offchain_receive([
        {
          ...offchainMessagePayload(msg),
          recipient,
          // eslint-disable-next-line camelcase
          tx_hash: receipt.txHash.hash,
          // eslint-disable-next-line camelcase
          anchor_block_timestamp: msg.anchorBlockTimestamp,
        },
      ])
      .simulate({ from: recipient });

    // Get the event from PXE
    const events = await wallet.getPrivateEvents<TestEvent>(OffchainEffectContract.events.TestEvent, {
      contractAddress: contract1.address,
      fromBlock: BlockNumber(receipt.blockNumber!),
      toBlock: BlockNumber(receipt.blockNumber! + 1),
      scopes: [recipient],
    });

    expect(events.length).toBe(1);
    expect(events[0]).toEqual({
      event: {
        a,
        b,
        c,
      },
      metadata: {
        l2BlockNumber: receipt.blockNumber,
        l2BlockHash: receipt.blockHash,
        txHash: receipt.txHash,
      },
    });
  });

  // Sends emit_event_as_offchain_message to an account that registered its post-quantum public key, so that the message
  // is encrypted with a hybrid secret, delivers it via offchain_receive, and retrieves the event from PXE via
  // getPrivateEvents.
  it('should emit event as offchain message to a post-quantum recipient and process it', async () => {
    // The contracts of earlier releases do not have the function this calls.
    if (!COMPILED_WITH_6_3_OR_LATER) {
      return;
    }

    const { secret, salt, signingKey, address: recipient } = postQuantumAccount;
    await wallet.createSchnorrInitializerlessAccount(secret, salt, signingKey);
    await registerPostQuantumPublicKey(wallet, postQuantumAccount);

    const [a, b, c] = [4n, 5n, 6n];
    const { receipt, offchainMessages } = await contract1.methods
      .emit_event_as_offchain_message(a, b, c, recipient)
      .send({ from: defaultAccountAddress });

    expect(offchainMessages).toHaveLength(1);
    const msg = offchainMessages[0];
    expect(msg.recipient).toEqual(recipient);

    await contract1.methods
      .offchain_receive([
        {
          ...offchainMessagePayload(msg),
          recipient,
          // eslint-disable-next-line camelcase
          tx_hash: receipt.txHash.hash,
          // eslint-disable-next-line camelcase
          anchor_block_timestamp: msg.anchorBlockTimestamp,
        },
      ])
      .simulate({ from: recipient });

    const events = await wallet.getPrivateEvents<TestEvent>(OffchainEffectContract.events.TestEvent, {
      contractAddress: contract1.address,
      fromBlock: BlockNumber(receipt.blockNumber!),
      toBlock: BlockNumber(receipt.blockNumber! + 1),
      scopes: [recipient],
    });
    expect(events.map(({ event }) => event)).toEqual([{ a, b, c }]);
  });

  // Sends emit_note_as_offchain_message, delivers it via offchain_receive, and reads the note
  // value back via get_note_value to verify the note was properly committed.
  it('should emit note as offchain message and process it', async () => {
    const value = 123n;
    const owner = defaultAccountAddress;
    const recipient = defaultAccountAddress;

    const { receipt, offchainMessages } = await contract1.methods
      .emit_note_as_offchain_message(value, owner)
      .send({ from: defaultAccountAddress });

    expect(offchainMessages).toHaveLength(1);
    const msg = offchainMessages[0];
    expect(msg.recipient).toEqual(recipient);

    // Deliver the offchain message via offchain_receive
    await contract1.methods
      .offchain_receive([
        {
          ...offchainMessagePayload(msg),
          recipient,
          // eslint-disable-next-line camelcase
          tx_hash: receipt.txHash.hash,
          // eslint-disable-next-line camelcase
          anchor_block_timestamp: msg.anchorBlockTimestamp,
        },
      ])
      .simulate({ from: recipient });

    // Get the note value
    const { result: noteValue } = await contract1.methods
      .get_note_value(owner)
      .simulate({ from: defaultAccountAddress });
    expect(noteValue).toBe(value);
  });
});
