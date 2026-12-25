import { Fr } from '@aztec-labs/aztec.js/fields';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { RelayPortalMockAbi } from '@aztec-labs/l1-contracts.js';
import { RelayFlag, computeReservation } from '@aztec-labs/relay-lib';
import { getEpochAtSlot } from '@aztec-labs/stdlib/epoch-helpers';
import { jest } from '@jest/globals';
import { getAddress, parseEventLogs } from 'viem';

import { waitForBlockNumber } from '../../fixtures/wait_helpers.js';
import { RELAY_FEE_BPS, RelayerTest } from './relayer_test.js';

// The whole life of a relay request in real nodes: an app makes it in private execution, a node with a relayer finds it
// in the L2 chain, executes it on L1 once its epoch is proven, restarts, and settles it.
//
// RelayerTest: a sequencer without a relayer, and a node with a relayer and a fake prover. Mock gossip, interval
// mining, ethSlot=4s, aztecSlot=12s, epoch=4.
describe('single-node/relayer/private_exit', () => {
  jest.setTimeout(15 * 60 * 1000);

  let t: RelayerTest;

  beforeAll(async () => {
    t = await RelayerTest.setup();
  });

  afterAll(async () => {
    await t?.teardown();
  });

  it('executes a private exit, and gets paid for it after a restart', async () => {
    const { deposited, payee, feeRecipient } = t;
    const sequencerNode = t.context.aztecNodeService;
    const relayerNode = await t.startRelayer({ relayerSettlementAmountWei: 10n ** 30n });
    await expect(t.getRelayerStatus(relayerNode)).resolves.toMatchObject({
      state: 'running',
      deployment: t.deployment,
      publishers: t.relayerAccounts,
      payee,
    });
    await expect(t.getRelayerStatus(sequencerNode)).rejects.toThrow('Method not found');
    expect(await t.getAppBalance()).toEqual(deposited);

    // The app sends the two messages of an exit, and requests the L1 call that consumes them.
    const terms = await t.makeTerms({ fixedArgsLength: 96, flags: RelayFlag.WITNESSES, messageCount: 2 }, 300_000);
    const reserved = computeReservation(terms);
    const contents = [Fr.random(), Fr.random()];
    const receipt = await t.exitAndRequestRelay(contents, terms);
    const request = await t.getRequest(receipt.txHash);
    expect(await t.getAppBalance()).toEqual(deposited - reserved);

    // The messages can be consumed once the epoch is proven.
    const block = await sequencerNode.getBlockData(receipt.blockNumber!);
    const epoch = getEpochAtSlot(block!.header.globalVariables.slotNumber, t.constants);
    await t.warpToEpochStart(epoch + 1);
    const [execution] = await retryUntil(
      async () => {
        const executions = await t.getExecutions(request);
        return executions.length > 0 ? executions : undefined;
      },
      'request is executed',
      240,
      0.5,
    );
    const { gasPayment } = execution.args;
    expect(gasPayment).toBeGreaterThan(0n);
    expect(execution.args.payee).toEqual(getAddress(payee.toString()));
    const executionReceipt = await t.l1Client.getTransactionReceipt({ hash: execution.transactionHash });
    expect(t.relayerAccounts.map(account => getAddress(account.toString()))).toContain(
      getAddress(executionReceipt.from),
    );
    const [exit] = parseEventLogs({ abi: RelayPortalMockAbi, logs: executionReceipt.logs });
    expect(getAddress(exit.address)).toEqual(getAddress(t.portal.toString()));
    expect(exit.args).toEqual({
      caller: getAddress(t.executor.toString()),
      contents: contents.map(content => content.toString()),
    });

    // The relayer stops with its payment still in the vault, and the other node goes on without it.
    await t.stopRelayer(relayerNode);
    await waitForBlockNumber(sequencerNode, (await sequencerNode.getBlockNumber()) + 1, { tag: 'checkpointed' });
    expect(await t.getSettlements(request)).toEqual([]);
    expect(await t.getTokens(payee)).toEqual(0n);
    expect(await t.getRelayerTxCount()).toEqual(1);

    // A relayer only settles the requests that its own data says it tried to execute, so this needs what the first one
    // stored.
    await t.startRelayer({ relayerSettlementAmountWei: 0n });
    const [settlement] = await retryUntil(
      async () => {
        const settlements = await t.getSettlements(request);
        return settlements.length > 0 ? settlements : undefined;
      },
      'request is settled',
      120,
      0.5,
    );
    const fee = (terms.relayTip * RELAY_FEE_BPS) / 10_000n;
    const unused = reserved - gasPayment - terms.relayTip;
    expect(settlement.args).toMatchObject({
      payee: getAddress(payee.toString()),
      gasPayment,
      netRelayTip: terms.relayTip - fee,
      sponsorCredit: unused,
    });
    const settlementReceipt = await t.l1Client.getTransactionReceipt({ hash: settlement.transactionHash });
    expect(t.relayerAccounts.map(account => getAddress(account.toString()))).toContain(
      getAddress(settlementReceipt.from),
    );
    expect(await t.getTokens(payee)).toEqual(gasPayment + terms.relayTip - fee);

    // Everything that the app paid for the request goes to the relayer, to the protocol, or back to the app.
    await t.callVault('collect', feeRecipient);
    expect(await t.getTokens(feeRecipient)).toEqual(fee);
    const credited = await t.deliverCredit(await t.callVault('pushCredits', t.app.address));
    expect(credited).toEqual(unused);
    expect((await t.getTokens(payee)) + (await t.getTokens(feeRecipient)) + credited).toEqual(reserved);
    const balance = await t.getAppBalance();
    expect(balance).toEqual(deposited - reserved + credited);
    expect(await t.getTokens(t.deployment.vault)).toEqual(balance);
    // One execution and one settlement.
    expect(await t.getRelayerTxCount()).toEqual(2);
  });
});
