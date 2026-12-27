import type { AztecNodeService } from '@aztec-labs/aztec-node';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { RelayFlag, type RelayTerms, computeReservation, relayTermsToNoir } from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';
import { getAddress, isAddressEqual } from 'viem';

import { type RelayerOperator, RelayerTest } from './relayer_test.js';

// Two nodes that do not know each other, both with a relayer and a prover, that get the same request from gossip, prove
// its epoch and try to execute it. Who wins each payment depends on time, so this checks what is true whoever wins:
// each is paid once, to one of them, and losing a race costs one failed transaction at most.
//
// RelayerTest: a sequencer without a relayer, and two nodes with a relayer and a fake prover. Mock gossip, interval
// mining, ethSlot=4s, aztecSlot=12s, epoch=8.
describe('single-node/relayer/competition', () => {
  jest.setTimeout(15 * 60 * 1000);

  let t: RelayerTest;

  beforeAll(async () => {
    t = await RelayerTest.setup({ aztecEpochDuration: 8 });
  });

  afterAll(async () => {
    await t?.teardown();
  });

  it('pays one relayer and one prover for a request, and the other relayer goes on', async () => {
    const { deposited } = t;
    const node = t.context.aztecNode;
    const operators = [t.operator, t.addOperator()];
    const relayers = new Map<RelayerOperator, AztecNodeService>();
    for (const operator of operators) {
      relayers.set(operator, await t.startRelayer({ relayerSettlementAmountWei: 0n }, operator));
    }

    // Before the protocol fee applies, and with a latency tip that is worth more than the gas to settle and collect it.
    const deadline = (await t.getAnchorTimestamp()) + 24n * 3600n;
    const terms: RelayTerms = {
      ...(await t.makeTerms({ fixedArgsLength: 96, flags: RelayFlag.WITNESSES, messageCount: 2 }, 300_000)),
      deadline,
      latencyTip: 10n ** 20n,
      latencyDeadline: deadline,
    };
    const reserved = computeReservation(terms);
    const contents = [Fr.random(), Fr.random()];
    const exit = t.app.methods.exit_and_request_relay(
      t.ledger.address,
      relayTermsToNoir(terms),
      Fr.random(),
      t.portal,
      contents,
    );
    const { txHash, blockNumber } = await t.sendInLastEpoch(exit);
    const request = await t.getRequest(txHash);
    await t.endEpochOf(blockNumber!, { leadSlots: 0 });

    const execution = await t.waitForExecution(request);
    const { gasPayment } = execution.args;
    const executionWinner = operators.find(({ payee }) => isAddressEqual(payee.toString(), execution.args.payee))!;
    const executionLoser = operators.find(operator => operator !== executionWinner)!;
    expect(executionWinner).toBeDefined();

    // Each prover collects its own tips once the request is settled, whoever settles it.
    const settlement = await t.waitForSettlement(request);
    const unused = reserved - gasPayment - terms.relayTip - terms.latencyTip;
    expect(settlement.args).toMatchObject({
      payee: getAddress(executionWinner.payee.toString()),
      gasPayment,
      netRelayTip: terms.relayTip,
      sponsorCredit: unused,
    });
    const { checkpointNumber } = (await node.getBlockData(blockNumber!))!;
    const { hash } = await t.l1Client.getBlock();
    const firstProver = await t.rollup.getFirstProvenBy(checkpointNumber, hash);
    const proofWinner = operators.find(({ proverId }) => firstProver?.equals(proverId))!;
    expect(proofWinner).toBeDefined();
    await retryUntil(async () => (await t.getTokens(proofWinner.proverId)) > 0n, 'latency tip is collected', 120, 0.5);

    // This takes some L2 blocks, during which both relayers go on.
    await t.sequencer.start();
    expect(await t.deliverCredit(await t.callVault('pushCredits', t.app.address))).toEqual(unused);

    // Everything that the app reserved is paid once or comes back.
    for (const operator of operators) {
      expect(await t.getTokens(operator.payee)).toEqual(
        operator === executionWinner ? gasPayment + terms.relayTip : 0n,
      );
      expect(await t.getTokens(operator.proverId)).toEqual(operator === proofWinner ? terms.latencyTip : 0n);
    }
    const balance = await t.getAppBalance();
    expect(balance).toEqual(deposited - reserved + unused);
    expect(await t.getTokens(t.deployment.vault)).toEqual(balance);
    expect(await t.getExecutions(request)).toHaveLength(1);
    expect(await t.getSettlements(request)).toHaveLength(1);

    // The loser of each race may have sent its transaction before it knew. It fails before it does anything.
    const isFor = (address: { toString(): string }) => {
      const checksummed = getAddress(address.toString());
      return ({ to }: { to: string | null }) => to !== null && getAddress(to) === checksummed;
    };
    const [won, lost] = [await t.getRelayerReceipts(executionWinner), await t.getRelayerReceipts(executionLoser)];
    const [wonExecutions, lostExecutions] = [won.filter(isFor(t.executor)), lost.filter(isFor(t.executor))];
    expect(wonExecutions.map(({ status }) => status)).toEqual(['success']);
    expect(lostExecutions.length).toBeLessThanOrEqual(1);
    for (const { status, gasUsed } of lostExecutions) {
      expect(status).toEqual('reverted');
      expect(gasUsed).toBeLessThan(wonExecutions[0].gasUsed);
    }
    for (const receipts of [won, lost]) {
      const failed = receipts.filter(isFor(t.deployment.vault)).filter(({ status }) => status === 'reverted');
      expect(failed.length).toBeLessThanOrEqual(1);
    }

    // Without the winner, the loser executes the next request, so it was not idle and is not stuck.
    await t.stopRelayer(relayers.get(executionWinner)!);
    const target = await t.deployTarget();
    const nextTerms = await t.makeTerms({ fixedArgsLength: 32, flags: 0, messageCount: 0 }, 100_000);
    const { receipt } = await t.app.methods
      .call_l1(t.ledger.address, relayTermsToNoir(nextTerms), Fr.random(), target, Fr.random())
      .send({ from: t.user });
    const next = await t.waitForExecution(await t.getRequest(receipt.txHash));
    expect(next.args.payee).toEqual(getAddress(executionLoser.payee.toString()));
  });
});
