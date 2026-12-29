import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { RelayClient } from '@aztec-labs/relay-client';
import { RelayFlag, type RelayTerms, computeReservation, relayTermsToNoir } from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';
import { concatHex, getAddress, zeroAddress } from 'viem';

import { waitForBlockNumber } from '../../fixtures/wait_helpers.js';
import { RelayerTest } from './relayer_test.js';

const HOUR = 3600n;

// A relayer in a node that does not prove, for an operator whose prover is in another node. The other cases go on
// with the nodes of the first.
//
// RelayerTest: a sequencer without a relayer, a node with only a relayer, and later one with only a fake prover. Mock
// gossip, interval mining, ethSlot=4s, aztecSlot=12s, epoch=8.
describe('single-node/relayer/standalone', () => {
  jest.setTimeout(15 * 60 * 1000);

  let t: RelayerTest;

  beforeAll(async () => {
    t = await RelayerTest.setup({ aztecEpochDuration: 8 });
  });

  afterAll(async () => {
    await t?.teardown();
  });

  it('settles the latency tip of a request whose transaction its node never saw, without executing it', async () => {
    const { deposited } = t;
    const proverId = EthAddress.random();
    const target = await t.deployTarget();
    // Before the protocol fee applies, and with a latency tip that is worth more than the gas to settle and collect it.
    const deadline = (await t.getAnchorTimestamp()) + HOUR;
    const terms: RelayTerms = {
      ...(await t.makeTerms({ fixedArgsLength: 32, flags: 0, messageCount: 0 }, 100_000)),
      deadline,
      latencyTip: 10n ** 21n,
      latencyDeadline: deadline,
    };
    const reserved = computeReservation(terms);
    // A relayer that knows this call executes it right away, since it does not wait for any proof.
    const call = t.app.methods.call_l1(t.ledger.address, relayTermsToNoir(terms), Fr.random(), target, Fr.random());
    const { txHash, blockNumber, epochNumber } = await t.sendInLastEpoch(call);
    const request = await t.getRequest(txHash);

    // Nodes ask their peers for the transactions of a block for some slots after it, so the relayer starts later.
    await t.warpToEpochStart(epochNumber! + 2, { leadSlots: 0 });
    const relayerNode = await t.startStandaloneRelayer({
      relayerProverIds: [proverId],
      relayerSettlementAmountWei: 0n,
    });
    await waitForBlockNumber(relayerNode, blockNumber!, { timeout: 120 });
    expect(await relayerNode.getTxByHash(txHash)).toBeUndefined();
    expect(await t.context.aztecNode.getTxByHash(txHash)).toBeDefined();

    // The prover tells the vault about its proof in time, since it knows the vault. The vault only settles once nobody can execute the request.
    // This prover starts with several epochs at once, and its broker rejects the jobs of those that are too old.
    await t.createProverNode({
      proverId,
      relayerVaultAddress: t.deployment.vault,
      proverBrokerMaxEpochsToKeepResultsFor: 10,
    });
    const { checkpointNumber } = (await relayerNode.getBlockData(blockNumber!))!;
    const { args: observation, transactionHash } = await t.waitForProofObservation(checkpointNumber);
    const { to } = await t.l1Client.getTransaction({ hash: transactionHash });
    expect(to).toEqual(t.proofForwarder.toString());
    expect(BigInt(observation.observedAt)).toBeLessThanOrEqual(deadline);
    expect(await t.getSettlements(request)).toEqual([]);
    await t.context.cheatCodes.eth.warp(Number(deadline) + 1, { resetBlockInterval: true });
    const settlement = await t.waitForSettlement(request);
    const unused = reserved - terms.latencyTip;
    expect(settlement.args).toMatchObject({
      payee: zeroAddress,
      gasPayment: 0n,
      netRelayTip: 0n,
      sponsorCredit: unused,
    });
    await retryUntil(async () => (await t.getTokens(proverId)) > 0n, 'latency tip is collected', 120, 0.5);

    await t.sequencer.start();
    expect(await t.deliverCredit(await t.callVault('pushCredits', t.app.address))).toEqual(unused);
    expect(await t.getExecutions(request)).toEqual([]);
    expect(await t.getTokens(t.payee)).toEqual(0n);
    expect(await t.getTokens(proverId)).toEqual(terms.latencyTip);
    expect(await t.getAppBalance()).toEqual(deposited - terms.latencyTip);
    expect(await t.getTokens(t.deployment.vault)).toEqual(deposited - terms.latencyTip);
  });

  it('executes the withdrawal of an app, whose recipient gets the tokens on L1', async () => {
    const { vault } = t.deployment;
    const recipient = EthAddress.random();
    const amount = 10n ** 19n;
    const balance = await t.getAppBalance();
    const terms: RelayTerms = {
      ...(await t.makeTerms({ fixedArgsLength: 160, flags: RelayFlag.WITNESSES, messageCount: 1 }, 200_000)),
      deadline: (await t.getAnchorTimestamp()) + 24n * HOUR,
    };
    const reserved = computeReservation(terms);
    const { receipt } = await t.app.methods
      .withdraw_and_request_relay(t.ledger.address, vault, relayTermsToNoir(terms), Fr.random(), amount, recipient)
      .send({ from: t.user });
    const request = await t.getRequest(receipt.txHash);
    expect(await t.getAppBalance()).toEqual(balance - amount - reserved);
    expect(await t.getTokens(recipient)).toEqual(0n);

    await t.endEpochOf(receipt.blockNumber!);
    const execution = await t.waitForExecution(request);
    const { gasPayment } = execution.args;
    expect(execution.args.payee).toEqual(getAddress(t.payee.toString()));
    expect(await t.getTokens(recipient)).toEqual(amount);

    const settlement = await t.waitForSettlement(request);
    const unused = reserved - gasPayment - terms.relayTip;
    expect(settlement.args).toMatchObject({ gasPayment, netRelayTip: terms.relayTip, sponsorCredit: unused });
    expect(await t.deliverCredit(await t.callVault('pushCredits', t.app.address))).toEqual(unused);
    expect(await t.getTokens(t.payee)).toEqual(gasPayment + terms.relayTip);
    expect(await t.getTokens(recipient)).toEqual(amount);
    const left = balance - amount - gasPayment - terms.relayTip;
    expect(await t.getAppBalance()).toEqual(left);
    expect(await t.getTokens(vault)).toEqual(left);
  });

  it('pays for a call of an app that only uses its client', async () => {
    const { wallet, aztecNode: node } = t.context;
    const app = await t.registerApp();
    const target = await t.deployTarget();
    const relay = await RelayClient.create({ node, l1Client: t.anyone, wallet, manifest: t.manifest });
    const amount = 10_000n * 10n ** 18n;
    const funded = await relay.fundApp(app.address, amount, { from: t.user });
    expect(funded).toMatchObject({ status: 'delivered', balance: amount });

    const arg = Fr.random();
    const request = await relay.buildVanillaRequest(
      app.address,
      { target, calldata: concatHex(['0x11223344', arg.toString()]) },
      { targetGas: 100_000, validForS: 24 * 3600, maxCost: amount },
    );
    const { noirTerms, salt } = request;
    const call = app.methods.call_l1(relay.deployment.ledger, noirTerms, salt, target, arg);
    const record = await relay.sendRequest(request, call, { from: t.user });

    const { outcome, status } = await relay.waitForExecution(record, { timeoutS: 240 });
    expect(outcome).toBe('executed');
    expect(status.execution).toMatchObject({ payee: t.payee });
    expect(await t.getExecutions(request)).toHaveLength(1);
    expect((await relay.getAppBalance(app.address)).spendable).toBe(amount - request.costs.reserved.total);
  });
});
