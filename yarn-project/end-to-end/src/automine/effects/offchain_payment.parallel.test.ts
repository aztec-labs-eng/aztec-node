/* eslint-disable camelcase */
import { type InitialAccountData, generateSchnorrAccounts } from '@aztec-labs/accounts/testing';
import type { AztecNodeService } from '@aztec-labs/aztec-node';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { type OffchainMessage, extractOffchainOutput } from '@aztec-labs/aztec.js/contracts';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import type { TxHash } from '@aztec-labs/aztec.js/tx';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { OffchainPaymentContract } from '@aztec-labs/noir-test-contracts.js/OffchainPayment';
import type { ClassicalDeliveryAuthorizationRequest } from '@aztec-labs/pxe/config';
import { DeliveryMode } from '@aztec-labs/stdlib/logs';
import { jest } from '@jest/globals';

import { COMPILED_WITH_6_3_OR_LATER, offchainMessagePayload } from '../../fixtures/contract_artifacts.js';
import { registerPostQuantumPublicKey } from '../../fixtures/post_quantum_public_key.js';
import { getLogger } from '../../fixtures/utils.js';
import type { TestWallet } from '../../test-wallet/test_wallet.js';
import { proveInteraction } from '../../test-wallet/utils.js';
import { AutomineTestContext } from '../automine_test_context.js';

const TIMEOUT = 300_000;

// Tests the OffchainPayment contract's offchain message delivery mechanism. Uses a single node with the
// AutomineSequencer so each tx mines a block immediately. Also exercises the AutomineSequencer's
// revertToCheckpoint to simulate a reorg and verify that offchain-delivered notes are reprocessed correctly, and the
// authorizeClassicalDelivery hook. The accounts that setup creates have no post-quantum public key.
describe('automine/effects/offchain_payment', () => {
  let contract: OffchainPaymentContract;
  let aztecNode: AztecNode;
  let aztecNodeService: AztecNodeService;
  let wallet: TestWallet;
  let accounts: AztecAddress[];
  let postQuantumAccounts: InitialAccountData[];
  let teardown: () => Promise<void>;
  const logger = getLogger();

  // What the wallet answers when asked to authorize a classical delivery, and what it was asked.
  let authorizesClassicalDelivery: boolean;
  let classicalDeliveryRequests: ClassicalDeliveryAuthorizationRequest[];

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    postQuantumAccounts = await generateSchnorrAccounts(2);
    ({ teardown, wallet, accounts, aztecNode, aztecNodeService } = (
      await AutomineTestContext.setup({
        numberOfAccounts: 2,
        anvilSlotsInAnEpoch: 32,
        additionallyFundedAccounts: postQuantumAccounts,
        pxeCreationOptions: {
          hooks: {
            authorizeClassicalDelivery: request => {
              classicalDeliveryRequests.push(request);
              return Promise.resolve({ authorized: authorizesClassicalDelivery });
            },
          },
        },
      })
    ).context);
  });

  afterAll(() => teardown());

  beforeEach(async () => {
    authorizesClassicalDelivery = true;
    classicalDeliveryRequests = [];
    ({ contract } = await OffchainPaymentContract.deploy(wallet).send({ from: accounts[0] }));
  });

  // The reorg test pauses the AutomineSequencer to keep the poller from racing its post-reorg assertions;
  // resume here so a pause is never left dangling (resume is a no-op when not paused).
  afterEach(() => {
    aztecNodeService.getAutomineSequencer()?.resume();
  });

  async function forceEmptyBlock() {
    const blockBefore = await aztecNode.getBlockNumber();
    logger.info(`Forcing empty block. Current L2 block: ${blockBefore}`);
    await aztecNodeService.mineBlock();
    logger.info(`Empty block mined. New L2 block: ${await aztecNode.getBlockNumber()}`);
  }

  // Polls the PXE note view until `owner`'s balance equals `expected`. The PXE syncs asynchronously from the
  // archiver, so the balance may lag briefly after a block is mined.
  function waitForNoteBalance(owner: AztecAddress, expected: bigint) {
    return retryUntil(
      async () => {
        const { result } = await contract.methods.get_balance(owner).simulate({ from: owner });
        return result === expected;
      },
      `note balance of ${owner} to reach ${expected}`,
      30,
      0.1,
    );
  }

  async function createPostQuantumAccount(account: InitialAccountData): Promise<AztecAddress> {
    await wallet.createSchnorrInitializerlessAccount(account.secret, account.salt, account.signingKey);
    await registerPostQuantumPublicKey(wallet, account);
    return account.address;
  }

  // Delivers the message for `recipient` among the messages of a tx.
  async function receive(messages: OffchainMessage[], recipient: AztecAddress, txHash: TxHash) {
    const message = messages.find(msg => msg.recipient.equals(recipient));
    if (!message) {
      throw new Error(`Tx ${txHash} has no offchain message for ${recipient}`);
    }
    await contract.methods
      .offchain_receive([
        {
          ...offchainMessagePayload(message),
          recipient,
          tx_hash: txHash.hash,
          anchor_block_timestamp: message.anchorBlockTimestamp,
        },
      ])
      .simulate({ from: recipient });
  }

  // Reverts the chain to `checkpointBeforeTx`. Pauses the AutomineSequencer first: reverting restores the
  // un-mined transfer tx to the pending pool, and the sequencer's mempool poller would otherwise re-mine it
  // within ~50ms, racing the post-reorg balance assertions. Pausing only gates the poller; explicit ops
  // (revertToCheckpoint, the later forceEmptyBlock re-mine) still run. The sequencer stays paused until the
  // afterEach resume, so the explicit re-mine is the only thing that rebuilds the reverted block.
  async function forceReorg(checkpointBeforeTx: number) {
    const automine = aztecNodeService.getAutomineSequencer()!;
    automine.pause();
    await automine.revertToCheckpoint(checkpointBeforeTx);
    logger.info(`Reverted to checkpoint ${checkpointBeforeTx}`);
  }

  // Mints tokens to Alice on-chain, executes a private transfer that emits offchain messages, delivers
  // those messages to Bob and Alice via simulate(), then checks both balances are correct.
  it('processes an offchain-delivered private payment via QR-style handoff', async () => {
    const [alice, bob] = accounts;

    const mintAmount = 100n;
    const paymentAmount = 40n;

    // Mint to Alice using onchain delivery so she can spend the note.
    await contract.methods.mint(mintAmount, alice).send({ from: alice });

    // Alice sends the private transfer which emits offchain messages.
    const { receipt, offchainMessages } = await contract.methods
      .transfer_offchain(paymentAmount, bob)
      .send({ from: alice });
    expect(offchainMessages.length).toBeGreaterThan(0);

    // Deliver Bob's offchain message (the payment note).
    await receive(offchainMessages, bob, receipt.txHash);

    // TODO(F-324): until we implement F-324, we need Alice to self-deliver her own change note
    // Deliver Alice's offchain message (the change note).
    await receive(offchainMessages, alice, receipt.txHash);

    const { result: bobBalance } = await contract.methods.get_balance(bob).simulate({ from: bob });
    expect(bobBalance).toBe(paymentAmount);

    const { result: aliceBalance } = await contract.methods.get_balance(alice).simulate({ from: alice });
    expect(aliceBalance).toBe(mintAmount - paymentAmount);
  });

  // The wallet authorizes no classical delivery, so the payment only goes through if both messages (the payment to dave,
  // and carol's change) are post-quantum.
  it('processes a post-quantum payment between accounts with post-quantum public keys', async () => {
    // The contracts of earlier releases only deliver offchain messages classically.
    if (!COMPILED_WITH_6_3_OR_LATER) {
      return;
    }

    const carol = await createPostQuantumAccount(postQuantumAccounts[0]);
    const dave = await createPostQuantumAccount(postQuantumAccounts[1]);
    authorizesClassicalDelivery = false;

    const mintAmount = 100n;
    const paymentAmount = 40n;
    await contract.methods.mint(mintAmount, carol).send({ from: carol });

    const { receipt, offchainMessages } = await contract.methods
      .transfer_offchain(paymentAmount, dave)
      .send({ from: carol });
    await receive(offchainMessages, dave, receipt.txHash);
    await receive(offchainMessages, carol, receipt.txHash);

    const { result: daveBalance } = await contract.methods.get_balance(dave).simulate({ from: dave });
    expect(daveBalance).toBe(paymentAmount);
    const { result: carolBalance } = await contract.methods.get_balance(carol).simulate({ from: carol });
    expect(carolBalance).toBe(mintAmount - paymentAmount);
    expect(classicalDeliveryRequests).toEqual([]);
  });

  it('fails a payment whose classical delivery the wallet does not authorize', async () => {
    // The contracts of earlier releases do not ask the wallet to authorize classical deliveries.
    if (!COMPILED_WITH_6_3_OR_LATER) {
      return;
    }

    const [alice, bob] = accounts;
    await contract.methods.mint(100n, alice).send({ from: alice });
    authorizesClassicalDelivery = false;

    await expect(contract.methods.transfer_offchain(40n, bob).send({ from: alice })).rejects.toThrow(
      'Classical delivery denied',
    );

    // Alice's change is the first message of the payment, and they have no post-quantum public key either.
    expect(classicalDeliveryRequests[0]).toEqual({
      contractAddress: contract.address,
      contractClassId: expect.anything(),
      recipient: alice,
      deliveryMode: DeliveryMode.OFFCHAIN,
    });
  });

  // Proves a private transfer that emits offchain messages, delivers notes, performs a checkpoint
  // revert via AutomineSequencer.revertToCheckpoint(), then forces a block re-mine and polls until
  // the PXE reprocesses the re-mined offchain effects and restores Bob's balance.
  it('reprocesses an offchain-delivered payment after an L1 reorg', async () => {
    const [alice, bob] = accounts;
    const mintAmount = 100n;
    const paymentAmount = 40n;

    await contract.methods.mint(mintAmount, alice).send({ from: alice });

    // Capture the checkpoint tip before the transfer tx so we know where to revert to.
    const checkpointBeforeTx = (await aztecNode.getChainTips()).checkpointed.checkpoint.number;

    const provenTx = await proveInteraction(wallet, contract.methods.transfer_offchain(paymentAmount, bob), {
      from: alice,
    });

    const receipt = await provenTx.send();
    expect(receipt.blockNumber).toBeDefined();

    const txHash = provenTx.getTxHash();

    const txEffectBeforeReorg = await aztecNode.getTxEffect(txHash);
    expect(txEffectBeforeReorg).toBeTruthy();

    const { offchainMessages } = extractOffchainOutput(
      provenTx.offchainEffects,
      provenTx.data.constants.anchorBlockHeader.globalVariables.timestamp,
    );

    // Deliver Bob's offchain message (the payment note).
    await receive(offchainMessages, bob, txHash);

    // Deliver Alice's offchain message (the change note).
    await receive(offchainMessages, alice, txHash);

    // Check that Bob got the payment before a re-org
    const { result: bobBalance } = await contract.methods.get_balance(bob).simulate({ from: bob });
    expect(bobBalance).toBe(paymentAmount);

    const { result: aliceBalance } = await contract.methods.get_balance(alice).simulate({ from: alice });
    expect(aliceBalance).toBe(mintAmount - paymentAmount);

    await forceReorg(checkpointBeforeTx);

    // Verify that the payment TX is no longer present after the reorg
    const txEffectAfterRollback = await aztecNode.getTxEffect(txHash);
    expect(txEffectAfterRollback).toBeFalsy();

    // Verify that Bob's balance has rolled back to 0 (pre-payment value) after the reorg
    const { result: bobAfterRollback } = await contract.methods.get_balance(bob).simulate({ from: bob });
    expect(bobAfterRollback).toBe(0n);

    // Verify Alice's balance also rolled back to full mint amount (transfer was reverted)
    const { result: aliceAfterRollback } = await contract.methods.get_balance(alice).simulate({ from: alice });
    expect(aliceAfterRollback).toBe(mintAmount);

    // The reorg restored the transfer tx to the pending pool. With the sequencer still paused (so the
    // mempool poller cannot win the re-mine race), force a block build: `forceEmptyBlock` permits an empty
    // block but still drains the pending pool, so it re-mines the restored transfer deterministically. This
    // drives the PXE to re-sync and reprocess the offchain-delivered notes without re-enqueuing them.
    await forceEmptyBlock();

    // Wait for the PXE to process the re-mined block and update its note view.
    await waitForNoteBalance(bob, paymentAmount);

    // Check that the message was reprocessed and Bob has his payment again.
    // Notice what we want to test here is that the offchain effects don't need to be re-enqueued
    // for the system to re-process it.
    const { result: bobBalanceAfterResentTx } = await contract.methods.get_balance(bob).simulate({ from: bob });
    expect(bobBalanceAfterResentTx).toBe(paymentAmount);

    const { result: aliceBalanceAfterResentTx } = await contract.methods.get_balance(alice).simulate({ from: alice });
    expect(aliceBalanceAfterResentTx).toBe(mintAmount - paymentAmount);
  });
});
