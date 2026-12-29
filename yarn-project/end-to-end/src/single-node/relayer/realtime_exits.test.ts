import type { AztecNodeService } from '@aztec-labs/aztec-node';
import { NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { waitForTx } from '@aztec-labs/aztec.js/node';
import { type TxHash, TxStatus } from '@aztec-labs/aztec.js/tx';
import {
  computeSignedTransactionHash,
  parseSignedTransaction,
  recoverSignedTransactionAddress,
} from '@aztec-labs/ethereum/blob-tx';
import { getPublicClient } from '@aztec-labs/ethereum/client';
import { type EthCheatCodes, FakeBundleBuilder, type ReceivedBundle } from '@aztec-labs/ethereum/test';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { type CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, timesAsync } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { RelayFlag, type RelayTerms, relayTermsToNoir } from '@aztec-labs/relay-lib';
import { getEpochNumberAtTimestamp, getTimestampForSlot } from '@aztec-labs/stdlib/epoch-helpers';
import { jest } from '@jest/globals';
import { type Hex, getAddress } from 'viem';

import { getPrivateKeyFromIndex } from '../../fixtures/utils.js';
import { RELAY_FEE_BPS, type RelayerOperator, RelayerTest } from './relayer_test.js';

const CASES = 4;

/** Far more than what a proof costs at the prices of the test. */
const TIP = 20_000n * 10n ** 18n;

/** Least that the relayer has to earn with a proof, in wei. */
const MIN_PROFIT = 10n ** 15n;

/** As many as a bundle can have, each from its own account. */
const MAX_EXITS = 8;

/** Index of an account that no node uses. */
const SECOND_PROVER_ACCOUNT_INDEX = 9;

// Exits, and the proof that they need, in the same L1 block as the proposal of their checkpoint. The sequencer sends
// its own blob transaction to the mempool. The node of the relayer finds it there, and puts its transactions behind it
// in a bundle for two builders. Both accept the bundle, and one of them mines.
//
// While a proposal waits, the test does not let L1 mine, and holds the clock of the nodes, so the bundle is always for
// the next block however slow they are. The sequencer is paused after each proposal, so that there is only one.
//
// RelayerTest: a sequencer without a relayer, and a node with a relayer that has eight L1 accounts and a fake prover
// that has two. Mock gossip, interval mining, ethSlot=12s, aztecSlot=24s, epoch=32.
describe('single-node/relayer/realtime_exits', () => {
  jest.setTimeout(20 * 60 * 1000);

  let t: RelayerTest;
  let eth: EthCheatCodes;
  let operator: RelayerOperator;
  let relayerNode: AztecNodeService;
  let miner: FakeBundleBuilder;
  let otherBuilder: FakeBundleBuilder;
  let heldClock: RunningPromise | undefined;

  beforeAll(async () => {
    t = await RelayerTest.setup({
      ethereumSlotDuration: 12,
      aztecSlotDuration: 24,
      blockDurationMs: 4000,
      aztecEpochDuration: 32,
      // Anvil sorts a block by fee cap, and then by arrival. The proposal arrives first, so it needs as much as the proof
      // or more. The proof offers what the mempool does, and exits always less than their proof.
      minimumPriorityFeePerGas: 2,
    });
    const { config, cheatCodes } = t.context;
    eth = cheatCodes.eth;
    miner = await FakeBundleBuilder.start({ client: getPublicClient(config), cheatCodes: eth });
    otherBuilder = await FakeBundleBuilder.start();
    operator = t.addOperator(MAX_EXITS);

    await t.deliverCredit(await t.deposit(t.app.address, BigInt(CASES) * TIP));
    // The epoch starts before the relayer, so that its prover skips the blocks of the setup.
    await startEpoch();
    relayerNode = await t.startRelayer(
      {
        minimumPriorityFeePerGas: 1,
        proverNodeDisableFullEpochProving: true,
        proverNodeEarlyBlockProving: true,
        proverNodeProofRoute: 'builders',
        proverNodeFastProofRoute: 'builders',
        proverNodeSameBlockPublish: 'on',
        proverPublisherPrivateKeys: [
          new SecretValue(bufferToHex(getPrivateKeyFromIndex(SECOND_PROVER_ACCOUNT_INDEX)!)),
        ],
        l1Builders: [miner.getSettings({ id: 'MINER' }), otherBuilder.getSettings({ id: 'OTHER' })],
        relayerMode: 'both',
        relayerPartialProofsMinProfitWei: MIN_PROFIT,
        relayerProofBundlesEnabled: true,
        // It only settles when the test asks for it, so its accounts are free for the executions.
        relayerSettlementAmountWei: 10n ** 30n,
      },
      operator,
    );
  });

  afterEach(async () => {
    await resumeL1();
  });

  afterAll(async () => {
    await t?.teardown();
    await Promise.all([miner?.stop(), otherBuilder?.stop()]);
  });

  /** Makes L1 take all blocks as proven, and goes to the next epoch with the sequencer paused. */
  const startEpoch = async () => {
    await t.skipProofs(compactArray([relayerNode]));
    const epoch = EpochNumber(t.epochCache.getEpochAndSlotNow().epoch + 1);
    await t.warpToEpochStart(epoch, { leadSlots: 0 });
    return epoch;
  };

  /** Lets the sequencer propose until L1 has a checkpoint of an epoch, and pauses it. */
  const waitForFirstCheckpoint = async (epoch: EpochNumber) => {
    await t.sequencer.start();
    const hasCheckpoint = async () => getEpochNumberAtTimestamp(await t.getAnchorTimestamp(), t.constants) === epoch;
    await retryUntil(hasCheckpoint, `L1 has a checkpoint of epoch ${epoch}`, 180, 0.25);
    // Without the last block, the node of the relayer would not take the transactions.
    await t.pauseSequencer([relayerNode]);
  };

  /** Keeps the clock of the nodes one second after the last L1 block, which has to be the last until the test mines. */
  const holdClock = async () => {
    const { dateProvider } = t.context;
    const timestamp = await eth.lastBlockTimestamp();
    await eth.setNextBlockTimestamp(timestamp + t.L1_BLOCK_TIME_IN_S);
    const heldAtMs = (timestamp + 1) * 1000;
    heldClock = new RunningPromise(
      () => dateProvider.advanceTime((heldAtMs - dateProvider.now()) / 1000),
      t.logger,
      100,
    );
    heldClock.start();
  };

  const releaseClock = async () => {
    await heldClock?.stop();
    heldClock = undefined;
  };

  const resumeL1 = async () => {
    await releaseClock();
    if (!(await eth.getIntervalMining())) {
      await eth.setIntervalMining(t.L1_BLOCK_TIME_IN_S);
    }
  };

  const getPublicHashes = async () => (await eth.getTxPoolContents()).map(({ hash }) => hash);

  /** Waits until both builders have the bundle after some others, and returns it. */
  const waitForBundle = async (index: number): Promise<ReceivedBundle> => {
    const hasBundle = () => [miner, otherBuilder].every(({ bundles }) => bundles.length > index);
    await retryUntil(hasBundle, 'both builders have the bundle', 180, 0.1);
    expect(otherBuilder.bundles[index].txs).toEqual(miner.bundles[index].txs);
    return miner.bundles[index];
  };

  /**
   * Sends requests of exits, and one that offers a latency tip, while the sequencer is paused. Then lets it propose one
   * checkpoint with all of them, and waits until the builders have a bundle for the L1 block after that. L1 stays as it
   * is until the test mines.
   */
  const offerExits = async (count: number) => {
    const { aztecNode } = t.context;
    // The prover only starts before L1 has a checkpoint if L1 has an earlier one of the same epoch.
    await waitForFirstCheckpoint(await startEpoch());
    // Without the second flag, the relayer waits until L1 has the checkpoint.
    const flags = RelayFlag.WITNESSES | RelayFlag.REQUIRE_PROVEN;
    const terms = await t.makeTerms({ fixedArgsLength: 96, flags, messageCount: 2 }, 300_000);
    const { address: ledger } = t.ledger;
    const exits: TxHash[] = await timesAsync(count, async () => {
      const { txHash } = await t.app.methods
        .exit_and_request_proven_relay(ledger, relayTermsToNoir(terms), Fr.random(), t.portal, [
          Fr.random(),
          Fr.random(),
        ])
        .send({ from: t.user, wait: NO_WAIT });
      return txHash;
    });
    const deadline = (await t.getAnchorTimestamp()) + 12n * 3600n;
    const tip = await t.app.methods
      .request_fast_proof(ledger, Fr.random(), TIP, deadline)
      .send({ from: t.user, wait: NO_WAIT });
    const requests = await Promise.all(exits.map(txHash => t.getPendingRequest(txHash)));

    const index = miner.bundles.length;
    await t.sequencer.start();
    const included = await waitForTx(aztecNode, tip.txHash, { waitForStatus: TxStatus.PROPOSED });
    const { checkpointNumber, header } = (await aztecNode.getBlockData(included.blockNumber!))!;
    // The sequencer sends the proposal once L1 has the block right before the slot. The next one could take it.
    const slotStart = Number(getTimestampForSlot(header.globalVariables.slotNumber, t.constants));
    const isLastBlock = async () => (await eth.lastBlockTimestamp()) >= slotStart - t.L1_BLOCK_TIME_IN_S;
    await retryUntil(isLastBlock, 'last L1 block before the slot', 60, 0.05);
    await eth.setIntervalMining(0);
    const [proposal] = await retryUntil(
      async () => {
        const hashes = await getPublicHashes();
        return hashes.length > 0 ? hashes : undefined;
      },
      'proposal is in the mempool',
      60,
      0.1,
    );
    // Only ends once L1 has the proposal.
    const paused = t.sequencer.pause();
    await holdClock();

    const bundle = await waitForBundle(index);
    const hashes = bundle.txs.map(tx => computeSignedTransactionHash(tx));
    expect(hashes).toHaveLength(2 + count);
    expect(hashes[0]).toEqual(proposal);
    // Nobody but the builders can see the proof or the exits.
    expect(await getPublicHashes()).toEqual([proposal]);
    const checkpoints = await Promise.all(
      exits.map(async txHash => {
        const { blockNumber } = await aztecNode.getTxReceipt(txHash);
        return (await aztecNode.getBlockData(blockNumber!))!.checkpointNumber;
      }),
    );
    expect(new Set(checkpoints)).toEqual(new Set([checkpointNumber]));
    return { bundle, hashes, requests, terms, checkpointNumber, paused, nextIndex: index + 1 };
  };

  /** Checks that some transactions worked in the next L1 block, one after the other from its start. */
  const expectInBlock = async (hashes: Hex[]) => {
    const receipts = await Promise.all(hashes.map(hash => t.l1Client.getTransactionReceipt({ hash })));
    const { blockNumber } = receipts[0];
    expect(receipts.map(receipt => [receipt.status, receipt.blockNumber, receipt.transactionIndex])).toEqual(
      hashes.map((_, i) => ['success', blockNumber, i]),
    );
    return blockNumber;
  };

  type Requests = Awaited<ReturnType<typeof offerExits>>['requests'];

  /** Checks that the vault saw the proof of a checkpoint in an L1 block, and that the rollup has it as the operator's. */
  const expectProofInBlock = async (checkpointNumber: CheckpointNumber, block: bigint) => {
    const { args, blockNumber } = await t.waitForProofObservation(checkpointNumber);
    expect(args.lastNewCheckpoint).toEqual(BigInt(checkpointNumber));
    expect(blockNumber).toEqual(block);
    const { hash } = await t.l1Client.getBlock();
    expect(await t.rollup.getFirstProvenBy(checkpointNumber, hash)).toEqual(operator.proverId);
  };

  /**
   * Returns the hashes of the transactions that executed some requests, each of them at most once. Checks that the vault
   * has to pay the operator for all of them.
   */
  const getExecutionHashes = async (requests: Requests): Promise<(Hex | undefined)[]> => {
    const executions = await Promise.all(requests.map(request => t.getExecutions(request)));
    expect(executions.filter(({ length }) => length > 1)).toEqual([]);
    const payee = getAddress(operator.payee.toString());
    expect(executions.flat().filter(({ args }) => args.payee !== payee)).toEqual([]);
    return executions.map(events => events.at(0)?.transactionHash);
  };

  /** Asks the relayer to settle and collect, and checks what its operator gets for some requests and a latency tip. */
  const expectPayment = async (requests: Requests, { relayTip }: Pick<RelayTerms, 'relayTip'>) => {
    const executions = await Promise.all(requests.map(request => t.waitForExecution(request)));
    const netRelayTip = relayTip - (relayTip * RELAY_FEE_BPS) / 10_000n;
    const earned = sumBigint(executions.map(({ args }) => args.gasPayment + netRelayTip));
    await retryUntil(
      async () => {
        // Each time only takes what the relayer knows by then that it is owed.
        await relayerNode.getRelayer()!.collectPending();
        const balances = await Promise.all([operator.payee, operator.proverId].map(owner => t.getTokens(owner)));
        return balances.every(balance => balance > 0n) && balances[0] >= earned;
      },
      'operator is paid',
      300,
      1,
    );
    expect(await t.getTokens(operator.payee)).toEqual(earned);
    expect(await t.getTokens(operator.proverId)).toEqual(TIP);
  };

  /** Checks that no account of the relayer paid for a transaction that did not work. */
  const expectNoFailures = async () => {
    const receipts = await t.getRelayerReceipts(operator);
    expect(receipts.filter(({ status }) => status !== 'success')).toEqual([]);
  };

  it('puts the proposal, its proof and eight exits in one block, and gets paid for them', async () => {
    const { bundle, hashes, requests, terms, checkpointNumber, paused } = await offerExits(MAX_EXITS);
    // The builder only has the proposal from the bundle.
    await eth.dropTransaction(hashes[0]);
    await releaseClock();
    expect(await miner.mineHonestly(bundle)).toEqual(hashes);

    const block = await expectInBlock(hashes);
    await expectProofInBlock(checkpointNumber, block);
    expect((await getExecutionHashes(requests)).toSorted()).toEqual(hashes.slice(2).toSorted());
    await resumeL1();
    await paused;
    await expectPayment(requests, terms);
    await expectNoFailures();
  });

  it('works for a builder that has the proposal in its block already', async () => {
    const { bundle, hashes, requests, checkpointNumber, paused } = await offerExits(2);
    expect(bundle.droppingTxHashes).toContain(hashes[0]);
    await releaseClock();
    expect(await miner.mine(...bundle.txs.slice(1))).toEqual(['success', 'success', 'success']);

    const block = await expectInBlock(hashes);
    await expectProofInBlock(checkpointNumber, block);
    expect((await getExecutionHashes(requests)).toSorted()).toEqual(hashes.slice(2).toSorted());
    await resumeL1();
    await paused;
    await expectNoFailures();
  });

  it('executes an exit later if the builder leaves it out', async () => {
    const { bundle, hashes, requests, checkpointNumber, paused } = await offerExits(3);
    const [proposal, proof, leftOut, ...others] = hashes;
    expect(bundle.droppingTxHashes).toContain(leftOut);
    await releaseClock();
    const mined = bundle.txs.filter(tx => computeSignedTransactionHash(tx) !== leftOut);
    expect(await miner.mine(...mined)).toEqual(mined.map(() => 'success'));

    const block = await expectInBlock([proposal, proof, ...others]);
    await expectProofInBlock(checkpointNumber, block);
    const executed = await getExecutionHashes(requests);
    expect(compactArray(executed).toSorted()).toEqual(others.toSorted());
    await resumeL1();
    await paused;

    const { blockNumber, transactionHash } = await t.waitForExecution(requests[executed.indexOf(undefined)]);
    expect(blockNumber).toBeGreaterThan(block);
    // Through the mempool, and not with what the builders had.
    expect(hashes).not.toContain(transactionHash);
    expect(miner.bundles.at(-1)).toEqual(bundle);
    expect(compactArray(await getExecutionHashes(requests))).toHaveLength(requests.length);
    await expectNoFailures();
  });

  it('offers the proof again if L1 only has the proposal', async () => {
    const { bundle, hashes, requests, checkpointNumber, paused, nextIndex } = await offerExits(2);
    await releaseClock();
    expect(await miner.mine(bundle.txs[0])).toEqual(['success']);
    await expectInBlock(hashes.slice(0, 1));
    await holdClock();

    // The proof takes the place of the one before, so L1 can never have both.
    const next = await waitForBundle(nextIndex);
    const nextHashes = next.txs.map(tx => computeSignedTransactionHash(tx));
    expect(nextHashes).not.toContain(hashes[0]);
    const getSlot = async (tx: Hex) => ({
      sender: await recoverSignedTransactionAddress(tx),
      nonce: parseSignedTransaction(tx).nonce,
    });
    expect(await getSlot(next.txs[0])).toEqual(await getSlot(bundle.txs[1]));
    const publicHashes = await getPublicHashes();
    expect([...hashes, ...nextHashes].filter(hash => publicHashes.includes(hash))).toEqual([]);

    await releaseClock();
    expect(await miner.mineHonestly(next)).toEqual(nextHashes);
    const block = await expectInBlock(nextHashes);
    await expectProofInBlock(checkpointNumber, block);
    await resumeL1();
    await paused;
    await Promise.all(requests.map(request => t.waitForExecution(request)));
    expect(compactArray(await getExecutionHashes(requests))).toHaveLength(requests.length);
    await expectNoFailures();
  });
});
