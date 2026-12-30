import type { AztecNodeService } from '@aztec-labs/aztec-node';
import type { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { type ContractFunctionInteraction, NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { waitForTx } from '@aztec-labs/aztec.js/node';
import { TxStatus } from '@aztec-labs/aztec.js/tx';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { RelayFlag, type RelayTerms, computeReservation, relayTermsToNoir } from '@aztec-labs/relay-lib';
import { getProofSubmissionDeadlineTimestamp } from '@aztec-labs/stdlib/epoch-helpers';
import { GasFees } from '@aztec-labs/stdlib/gas';
import { jest } from '@jest/globals';
import { getAddress } from 'viem';

import { RelayerTest } from './relayer_test.js';

const DAY = 24n * 3600n;

// Two requests in blocks that no proof reaches in time, so they are pruned. One was executed before, and comes back in
// another transaction. The other one waits for its proof, and comes back in the same transaction.
//
// The blocks of the setup are marked as proven, so the prune ends there. The L1 clock moves past the time to prove the
// others while the sequencer is paused. The nodes drop them then, and L1 does with the next checkpoint. The prover
// starts once the requests are back.
//
// RelayerTest: a sequencer without a relayer, a node with only a relayer, and later one with only a fake prover. Mock
// gossip, interval mining, ethSlot=4s, aztecSlot=12s, epoch=4, 20 epochs to submit a proof, more than the setup takes.
describe('single-node/relayer/reorg', () => {
  jest.setTimeout(15 * 60 * 1000);

  let t: RelayerTest;
  let target: EthAddress;
  let relayerNode: AztecNodeService;

  beforeAll(async () => {
    t = await RelayerTest.setup({ aztecProofSubmissionEpochs: 20 });
    target = await t.deployTarget();
    relayerNode = await t.startStandaloneRelayer({ relayerSettlementAmountWei: 0n });
  });

  afterAll(async () => {
    await t?.teardown();
  });

  const makeTerms = async (...params: Parameters<RelayerTest['makeTerms']>): Promise<RelayTerms> => ({
    ...(await t.makeTerms(...params)),
    // Before the protocol fee applies.
    deadline: (await t.getAnchorTimestamp()) + DAY,
  });

  const send = async (interaction: ContractFunctionInteraction, maxPriorityFeesPerGas?: GasFees) => {
    const { txHash } = await interaction.send({
      from: t.user,
      fee: { gasSettings: { maxPriorityFeesPerGas } },
      wait: NO_WAIT,
    });
    return txHash;
  };

  it('executes and settles once each request whose block is pruned, in the same transaction or in another', async () => {
    const node = t.context.aztecNode;
    const nodes = [t.context.aztecNodeService, relayerNode];
    const balance = await t.getAppBalance();
    const callTerms = await makeTerms({ fixedArgsLength: 32, flags: 0, messageCount: 0 }, 100_000);
    const exitTerms = await makeTerms({ fixedArgsLength: 96, flags: RelayFlag.WITNESSES, messageCount: 2 }, 300_000);
    const reserved = computeReservation(callTerms) + computeReservation(exitTerms);
    // The same request each time, since it has the same salt.
    const callArgs = [t.ledger.address, relayTermsToNoir(callTerms), Fr.random(), target, Fr.random()] as const;
    const call = () => t.app.methods.call_l1(...callArgs);

    // Both transactions are built on a proven block, so they are still valid after the prune.
    const provenBlock = await t.skipProofs([relayerNode]);
    const exitTx = await send(
      t.app.methods.exit_and_request_relay(t.ledger.address, relayTermsToNoir(exitTerms), Fr.random(), t.portal, [
        Fr.random(),
        Fr.random(),
      ]),
    );
    const callTx = await send(call());
    await t.sequencer.start();
    const { epochNumber } = await waitForTx(node, callTx);
    const prunedExit = await waitForTx(node, exitTx);
    const [callRequest, exitRequest] = [await t.getRequest(callTx), await t.getRequest(exitTx)];
    const { args: callExecution } = await t.waitForExecution(callRequest);
    await t.pauseSequencer([relayerNode]);
    expect(await t.getAppBalance()).toEqual(balance - reserved);

    // The nodes drop the blocks, and both transactions wait for another one.
    const deadline = getProofSubmissionDeadlineTimestamp(epochNumber!, t.constants);
    await t.context.cheatCodes.eth.warp(Number(deadline), { resetBlockInterval: true });
    await t.waitForLastBlock(nodes, provenBlock);
    await retryUntil(
      async () => (await Promise.all(nodes.map(n => n.getPendingTxCount()))).every(count => count === 2),
      'pruned transactions are pending again',
      120,
      0.25,
    );
    expect(await t.getAppBalance()).toEqual(balance);
    expect(await t.getExecutions(exitRequest)).toEqual([]);
    expect(await t.getSettlements(callRequest)).toEqual([]);

    // Only one of the two transactions with the same request can be in the chain, and this one pays more.
    const otherCallTx = await send(call(), new GasFees(10n, 10n));
    expect(otherCallTx.equals(callTx)).toBe(false);
    await t.sequencer.start();
    const [otherCall, otherExit] = await Promise.all([waitForTx(node, otherCallTx), waitForTx(node, exitTx)]);
    await t.pauseSequencer();
    expect((await node.getTxReceipt(callTx)).status).toEqual(TxStatus.DROPPED);
    expect((await t.getRequest(otherCallTx)).id).toEqual(callRequest.id);
    expect(otherExit.epochNumber).toBeGreaterThan(prunedExit.epochNumber!);
    // The app pays for each request once.
    expect(await t.getAppBalance()).toEqual(balance - reserved);

    // The exit needs the proof of its new block.
    await t.createProverNode({ proverBrokerMaxEpochsToKeepResultsFor: 10 });
    await t.endEpochOf(BlockNumber(Math.max(otherCall.blockNumber!, otherExit.blockNumber!)), { leadSlots: 0 });
    const { args: exitExecution } = await t.waitForExecution(exitRequest);
    const paid = [
      { request: callRequest, terms: callTerms, execution: callExecution },
      { request: exitRequest, terms: exitTerms, execution: exitExecution },
    ];
    for (const { request, terms, execution } of paid) {
      const { gasPayment } = execution;
      expect((await t.waitForSettlement(request)).args).toMatchObject({
        payee: getAddress(t.payee.toString()),
        gasPayment,
        netRelayTip: terms.relayTip,
        sponsorCredit: computeReservation(terms) - gasPayment - terms.relayTip,
      });
    }

    for (const { request } of paid) {
      expect(await t.getExecutions(request)).toHaveLength(1);
      expect(await t.getSettlements(request)).toHaveLength(1);
    }
    // Nor did the relayer pay for a transaction that failed.
    const receipts = await t.getRelayerReceipts(t.operator);
    expect(receipts.filter(({ status }) => status !== 'success')).toEqual([]);
    const earned = callExecution.gasPayment + callTerms.relayTip + exitExecution.gasPayment + exitTerms.relayTip;
    expect(await t.getTokens(t.payee)).toEqual(earned);
    expect(await t.getAppBalance()).toEqual(balance - reserved);
    expect(await t.getTokens(t.deployment.vault)).toEqual(balance - earned);
  });
});
