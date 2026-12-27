import { BatchCall, type ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxExecutionResult, type TxHash } from '@aztec-labs/aztec.js/tx';
import { RelayFlag, computeReservation, relayTermsToNoir } from '@aztec-labs/relay-lib';
import { siloNullifier } from '@aztec-labs/stdlib/hash';
import type { TxEffect } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';

import { U128_OVERFLOW_ERROR } from '../../fixtures/fixtures.js';
import { RelayerTest } from './relayer_test.js';

// The ledger in blocks of a real sequencer, when the public part of a transaction reverts. The kernel has to discard
// the nullifier and the messages of a request, or the nullifier of a credit, together with the change of the balance.
// Otherwise an app could request without paying, or lose a credit. Transactions are sent without simulating their
// public part, as anyone can do, so that the reverted ones are mined.
//
// RelayerTest: a sequencer without a relayer or a prover. Interval mining, ethSlot=4s, aztecSlot=12s, epoch=4.
describe('single-node/relayer/ledger', () => {
  jest.setTimeout(15 * 60 * 1000);

  let t: RelayerTest;

  beforeAll(async () => {
    t = await RelayerTest.setup();
  });

  afterAll(async () => {
    await t?.teardown();
  });

  /** Returns the effects of a transaction in the L2 chain. */
  const getEffect = async (txHash: TxHash): Promise<TxEffect> => {
    const effect = await t.context.aztecNode.getTxEffect(txHash);
    expect(effect).toBeDefined();
    return effect!.data;
  };

  /** Checks why a transaction would revert, sends it anyway, and returns its effects once it is mined. */
  const sendReverting = async (
    interaction: ContractFunctionInteraction | BatchCall,
    reason: string,
  ): Promise<TxEffect> => {
    await expect(interaction.simulate({ from: t.user })).rejects.toThrow(reason);
    const { receipt } = await interaction.send({ from: t.user, wait: { dontThrowOnRevert: true } });
    expect(receipt.executionResult).toEqual(TxExecutionResult.REVERTED);
    return await getEffect(receipt.txHash);
  };

  /** Checks that a transaction that reverted left nothing in L2 but the nullifier that identifies it. */
  const expectNothingLeft = (effect: TxEffect) => {
    expect(effect.nullifiers).toHaveLength(1);
    expect(effect.l2ToL1Msgs).toEqual([]);
    expect(effect.publicLogs).toEqual([]);
  };

  /** Sends a request that goes well, and checks its nullifier, its messages and its event. */
  const sendRequest = async (interaction: ContractFunctionInteraction, messageCount: number): Promise<TxEffect> => {
    const { receipt } = await interaction.send({ from: t.user });
    // Finds the event, and the message to the vault with the same ID.
    const { id } = await t.getRequest(receipt.txHash);
    const effect = await getEffect(receipt.txHash);
    expect(effect.nullifiers).toContainEqual(await siloNullifier(t.ledger.address, id));
    expect(effect.l2ToL1Msgs).toHaveLength(messageCount + 1);
    return effect;
  };

  /** Returns the terms and the call of an exit with two messages that pays for its request. */
  const makeExit = async (app = t.app) => {
    const terms = await t.makeTerms({ fixedArgsLength: 96, flags: RelayFlag.WITNESSES, messageCount: 2 }, 300_000);
    const contents = [Fr.random(), Fr.random()];
    const exit = app.methods.exit_and_request_relay(
      t.ledger.address,
      relayTermsToNoir(terms),
      Fr.random(),
      t.portal,
      contents,
    );
    return { exit, reserved: computeReservation(terms) };
  };

  it('leaves nothing of a request that the app cannot pay for, which it can repeat once it has a credit', async () => {
    const app = await t.registerApp();
    const { exit, reserved } = await makeExit(app);

    expectNothingLeft(await sendReverting(exit, 'Insufficient balance for the request'));
    expect(await t.getAppBalance(app.address)).toEqual(0n);

    await t.deliverCredit(await t.deposit(app.address, reserved));
    expect(await t.getAppBalance(app.address)).toEqual(reserved);
    await sendRequest(exit, 2);
    expect(await t.getAppBalance(app.address)).toEqual(0n);
  });

  it('returns the payment of a request if a later call of the transaction reverts', async () => {
    const { exit, reserved } = await makeExit();
    const balance = await t.getAppBalance();
    expect(balance).toBeGreaterThan(reserved);

    // The account of the user has no balance in the ledger. This call runs after the one that pays for the request.
    const withdrawal = t.ledger.methods.withdraw(1n, t.payee, Fr.random());
    const batch = new BatchCall(t.context.wallet, [exit, withdrawal]);
    expectNothingLeft(await sendReverting(batch, 'Insufficient balance for the withdrawal'));
    expect(await t.getAppBalance()).toEqual(balance);

    await sendRequest(exit, 2);
    expect(await t.getAppBalance()).toEqual(balance - reserved);
  });

  it('keeps a private credit that overflows the balance, which can be delivered once the app spends', async () => {
    const balance = await t.getAppBalance();
    expect(balance).toBeGreaterThan(0n);

    // One more than what fits.
    const credit = await t.waitForCredit(await t.deposit(t.app.address, 2n ** 128n - balance));
    const delivery = t.ledger.methods.credit_private(credit.app, credit.amount, credit.leafIndex);
    expectNothingLeft(await sendReverting(delivery, U128_OVERFLOW_ERROR));
    expect(await t.getAppBalance()).toEqual(balance);

    const deadline = (await t.getAnchorTimestamp()) + 12n * 3600n;
    await sendRequest(t.app.methods.request_fast_proof(t.ledger.address, Fr.random(), 1n, deadline), 0);
    expect(await t.getAppBalance()).toEqual(balance - 1n);

    const { receipt } = await delivery.send({ from: t.user });
    // The nullifier of the message, next to the one of the transaction.
    expect((await getEffect(receipt.txHash)).nullifiers).toHaveLength(2);
    expect(await t.getAppBalance()).toEqual(2n ** 128n - 1n);
  });
});
