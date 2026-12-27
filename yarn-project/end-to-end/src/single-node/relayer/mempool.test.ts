import type { AztecNodeService } from '@aztec-labs/aztec-node';
import type { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall, type ContractFunctionInteraction, NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { waitForTx } from '@aztec-labs/aztec.js/node';
import { TxStatus } from '@aztec-labs/aztec.js/tx';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { RelayTargetMockAbi } from '@aztec-labs/l1-contracts.js';
import { type RelayTerms, computeReservation, relayTermsToNoir } from '@aztec-labs/relay-lib';
import { GasFees } from '@aztec-labs/stdlib/gas';
import { Attributes, Metrics } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { jest } from '@jest/globals';
import { formatEther, getAddress, parseEventLogs } from 'viem';

import { waitForProvenBlock } from '../../fixtures/wait_helpers.js';
import { RELAY_FEE_BPS, RelayerTest } from './relayer_test.js';

/** Most that the relayer can lose, in wei. */
const LIMIT = 10n ** 18n;

const HOUR = 3600n;

// Executions of requests that no block has yet, with what only a real node has: a mempool with gossip, and a simulation
// of the transaction in the next L2 block. The sequencer is paused while the relayer executes them, so no block can
// have them first however slow the nodes are.
//
// RelayerTest: a sequencer without a relayer, and a node with a relayer and a fake prover. Mock gossip, interval
// mining, ethSlot=4s, aztecSlot=12s, epoch=4.
describe('single-node/relayer/mempool', () => {
  jest.setTimeout(15 * 60 * 1000);

  let t: RelayerTest;
  let target: EthAddress;
  let telemetry: InMemoryMetrics;
  let relayerNode: AztecNodeService;

  beforeAll(async () => {
    t = await RelayerTest.setup();
    target = await t.deployTarget();
    telemetry = new InMemoryMetrics();
    relayerNode = await t.startRelayer({
      relayerExecutionTiming: 'mempool',
      relayerMaxExposureWei: LIMIT,
      relayerSettlementAmountWei: 0n,
      telemetry,
    });
  });

  afterAll(async () => {
    await t?.teardown();
  });

  const makeTerms = () => t.makeTerms({ fixedArgsLength: 32, flags: 0, messageCount: 0 }, 100_000);

  /** Returns a request for a call that does not wait for a proof. */
  const callL1 = (terms: RelayTerms, arg: Fr): ContractFunctionInteraction =>
    t.app.methods.call_l1(t.ledger.address, relayTermsToNoir(terms), Fr.random(), target, arg);

  const toEth = (wei: bigint) => parseFloat(formatEther(wei));

  /** Returns what the relayer says in its metrics that it can lose. */
  const getExposure = async () => {
    const points = (await telemetry.collect())[Metrics.RELAYER_EXPOSURE_AMOUNT.name] ?? [];
    return Object.fromEntries(points.map(({ attributes, value }) => [attributes[Attributes.STATUS], value]));
  };

  /** Waits until the relayer has some amounts at risk and lost, and checks that the rest of the limit is free. */
  const waitForExposure = async ({ open = 0n, lost = 0n }) => {
    const expected = { open: toEth(open), lost: toEth(lost), free: toEth(LIMIT - open - lost) };
    const isExpected = async () => {
      const exposure = await getExposure();
      return exposure.open === expected.open && exposure.lost === expected.lost;
    };
    await retryUntil(isExpected, `${open} wei at risk and ${lost} lost`, 240, 0.5);
    expect(await getExposure()).toEqual(expected);
  };

  /** Pauses the sequencer once the node of the relayer has all its blocks, without which it rejects transactions. */
  const pauseSequencer = async () => {
    await t.sequencer.pause();
    const last = await t.context.aztecNode.getBlockNumber();
    await retryUntil(
      async () => (await relayerNode.getWorldStateSyncStatus()).latestBlockNumber >= last,
      `node of the relayer has block ${last}`,
      120,
      0.25,
    );
  };

  /**
   * Sends a transaction with a request while the sequencer is paused, waits until L1 has the execution in a final
   * block, and checks that it costs what the relayer says that it can lose.
   */
  const executeWhilePending = async (interaction: ContractFunctionInteraction | BatchCall) => {
    const { txHash } = await interaction.send({ from: t.user, wait: NO_WAIT });
    const request = await t.getPendingRequest(txHash);
    const { args, transactionHash } = await t.waitForExecution(request);
    expect(args.payee).toEqual(getAddress(t.payee.toString()));
    const receipt = await t.l1Client.getTransactionReceipt({ hash: transactionHash });
    const cost = receipt.gasUsed * receipt.effectiveGasPrice;
    await waitForExposure({ open: cost });
    expect((await t.context.aztecNode.getTxReceipt(txHash)).status).toEqual(TxStatus.PENDING);
    return { txHash, request, receipt, cost, gasPayment: args.gasPayment };
  };

  it('gets paid for a request that it executed before any block had it', async () => {
    const { payee, feeRecipient } = t;
    const balance = await t.getAppBalance();
    const terms = await makeTerms();
    const reserved = computeReservation(terms);
    const arg = Fr.random();

    await pauseSequencer();
    const { txHash, request, receipt, gasPayment } = await executeWhilePending(callL1(terms, arg));
    const [call] = parseEventLogs({ abi: RelayTargetMockAbi, logs: receipt.logs, eventName: 'Called' });
    expect(getAddress(call.address)).toEqual(getAddress(target.toString()));
    expect(call.args.sender).toEqual(getAddress(t.executor.toString()));
    expect(call.args.data.endsWith(arg.toString().slice(2))).toBe(true);
    expect(await t.getSettlements(request)).toEqual([]);

    await t.sequencer.start();
    const { blockNumber } = await waitForTx(t.context.aztecNode, txHash);
    expect((await t.getRequest(txHash)).id).toEqual(request.id);
    await t.endEpochOf(blockNumber!);

    // Once the payment is proven for good, nothing is at risk any more.
    const settlement = await t.waitForSettlement(request);
    await waitForExposure({});
    const fee = (terms.relayTip * RELAY_FEE_BPS) / 10_000n;
    const unused = reserved - gasPayment - terms.relayTip;
    expect(settlement.args).toMatchObject({
      payee: getAddress(payee.toString()),
      gasPayment,
      netRelayTip: terms.relayTip - fee,
      sponsorCredit: unused,
    });
    expect(await t.getTokens(payee)).toEqual(gasPayment + terms.relayTip - fee);
    await t.callVault('collect', feeRecipient);
    expect(await t.getTokens(feeRecipient)).toEqual(fee);
    expect(await t.deliverCredit(await t.callVault('pushCredits', t.app.address))).toEqual(unused);
    expect(await t.getAppBalance()).toEqual(balance - reserved + unused);
    expect(await t.getTokens(t.deployment.vault)).toEqual(balance - reserved + unused);
    // One execution and one settlement.
    expect(await t.getRelayerTxCount()).toEqual(2);
  });

  it('loses what the execution cost, and nothing else, if the transaction never lands', async () => {
    const node = t.context.aztecNode;
    const amount = 10n ** 18n;
    const credit = await t.waitForCredit(await t.deposit(t.app.address, amount));
    const deliver = () => t.ledger.methods.credit_private(credit.app, credit.amount, credit.leafIndex);
    const terms = { ...(await makeTerms()), deadline: (await t.getAnchorTimestamp()) + HOUR };
    const getState = async () => ({
      eth: await t.getRelayerEth(),
      txCount: await t.getRelayerTxCount(),
      paid: await t.getTokens(t.payee),
      vault: await t.getTokens(t.deployment.vault),
      balance: await t.getAppBalance(),
    });
    const before = await getState();

    // The transaction with the request also delivers a credit. Another one that pays more delivers the same credit, so
    // no block can ever have the first.
    await pauseSequencer();
    const { txHash, request, cost } = await executeWhilePending(
      new BatchCall(t.context.wallet, [deliver(), callL1(terms, Fr.random())]),
    );
    const { txHash: winner } = await deliver().send({
      from: t.user,
      fee: { gasSettings: { maxPriorityFeesPerGas: new GasFees(10n, 10n) } },
      wait: NO_WAIT,
    });
    await t.sequencer.start();
    await waitForTx(node, winner);
    expect((await node.getTxReceipt(txHash)).status).toEqual(TxStatus.DROPPED);

    // The relayer gives up once a final block says that no other can have the request, a day after its deadline. That
    // is longer than a block can wait for its proof, so all are proven first.
    await t.sequencer.pause();
    const last = await retryUntil(
      async () => {
        const [proposed, checkpointed] = await Promise.all([
          node.getBlockNumber(),
          node.getBlockNumber('checkpointed'),
        ]);
        return proposed === checkpointed ? checkpointed : undefined;
      },
      'node has all the checkpoints',
      120,
      0.25,
    );
    await t.endEpochOf(last, { leadSlots: 0 });
    await waitForProvenBlock(node, last, { timeout: 240 });
    const lastInclusion = terms.deadline + 24n * HOUR;
    await t.context.cheatCodes.eth.warp(Number(lastInclusion) + 1, { resetBlockInterval: true });
    await t.sequencer.start();
    const isLater = async () => (await t.getAnchorTimestamp()) > lastInclusion;
    await retryUntil(isLater, 'block a day after the deadline', 180, 0.5);
    await t.endEpochOf(await node.getBlockNumber('checkpointed'));
    await waitForExposure({ lost: cost });
    expect(await t.getExecutions(request)).toHaveLength(1);
    expect(await t.getSettlements(request)).toEqual([]);
    expect(await getState()).toEqual({
      ...before,
      eth: before.eth - cost,
      txCount: before.txCount + 1,
      balance: before.balance + amount,
    });
  });
});
