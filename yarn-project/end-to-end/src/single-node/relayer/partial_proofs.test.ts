import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';

import type { AztecNodeService } from '@aztec-labs/aztec-node';
import { NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { waitForTx } from '@aztec-labs/aztec.js/node';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { SecretValue } from '@aztec-labs/foundation/config';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { bufferToHex } from '@aztec-labs/foundation/string';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { getAddress, zeroAddress } from 'viem';

import { getPrivateKeyFromIndex } from '../../fixtures/utils.js';
import { RelayerTest } from './relayer_test.js';

/** Far more than what a proof costs at the prices of the test. */
const TIP = 20_000n * 10n ** 18n;

/** Least that the relayer has to earn with a proof, in wei. */
const MIN_PROFIT = 10n ** 15n;

/** Index of an account that no node uses. */
const SECOND_PROVER_ACCOUNT_INDEX = 9;

// Latency tips that pay for proofs of the first checkpoints of an epoch. The prover makes no proofs of whole epochs, so
// the only ones can be those that the relayer asks for. The blocks before each case are marked as proven, since a proof
// has to follow the last one. The second case goes on with the nodes of the first one.
//
// RelayerTest: a sequencer without a relayer, and a node with a relayer and a fake prover that has two L1 accounts.
// Mock gossip, interval mining, ethSlot=4s, aztecSlot=12s, epoch=32, so that the epoch goes on after the proof.
describe('single-node/relayer/partial_proofs', () => {
  jest.setTimeout(15 * 60 * 1000);

  let t: RelayerTest;
  let relayerNode: AztecNodeService;

  beforeAll(async () => {
    t = await RelayerTest.setup({ aztecEpochDuration: 32 });
  });

  afterAll(async () => {
    await t?.teardown();
  });

  /** Sends a transaction that offers a tip for its proof. Does not wait for it. */
  const offerTip = async (deadline: bigint) => {
    const { txHash } = await t.app.methods
      .request_fast_proof(t.ledger.address, Fr.random(), TIP, deadline)
      .send({ from: t.user, wait: NO_WAIT });
    return txHash;
  };

  /** Returns the checkpoint of a transaction once it is in a block, and its request. */
  const waitForTip = async (txHash: TxHash) => {
    const { blockNumber } = await waitForTx(t.context.aztecNode, txHash);
    const { checkpointNumber } = (await t.context.aztecNode.getBlockData(blockNumber!))!;
    return { checkpointNumber, request: await t.getRequest(txHash) };
  };

  /** Returns the proofs that the rollup took for checkpoints after one. */
  const getProofs = async (after = CheckpointNumber(0)) => {
    const proofs = await t.l1Client.getContractEvents({
      address: getAddress(t.rollup.address),
      abi: RollupAbi,
      eventName: 'L2ProofVerified',
      fromBlock: 0n,
      strict: true,
    });
    return proofs.filter(({ args }) => args.checkpointNumber > BigInt(after));
  };

  it('proves part of an epoch for a latency tip that pays for it, and collects the tip', async () => {
    const { proverId } = t.operator;
    const deposited = t.deposited + (await t.deliverCredit(await t.deposit(t.app.address, 2n * TIP)));
    // The epoch starts before the relayer, so that its prover skips the blocks of the setup.
    const last = await t.skipProofs();
    const epoch = EpochNumber(t.epochCache.getEpochAndSlotNow().epoch + 1);
    await t.warpToEpochStart(epoch, { leadSlots: 0 });
    relayerNode = await t.startRelayer({
      proverNodeDisableFullEpochProving: true,
      proverNodeFastProofRoute: 'public',
      proverPublisherPrivateKeys: [new SecretValue(bufferToHex(getPrivateKeyFromIndex(SECOND_PROVER_ACCOUNT_INDEX)!))],
      relayerMode: 'both',
      relayerPartialProofsMinProfitWei: MIN_PROFIT,
      relayerSettlementAmountWei: 0n,
    });

    // Without the last block, that node would not take the transaction.
    await t.waitForLastBlock([relayerNode], last);
    const deadline = (await t.getAnchorTimestamp()) + 12n * 3600n;
    const txHash = await offerTip(deadline);
    await t.sequencer.start();
    const { checkpointNumber, request } = await waitForTip(txHash);

    // The proof ends at the checkpoint of the request, although the epoch has more.
    const { args: observation } = await t.waitForProofObservation(checkpointNumber);
    expect(observation).toMatchObject({ epoch: BigInt(epoch), lastNewCheckpoint: BigInt(checkpointNumber) });
    const nextCheckpoint = CheckpointNumber(checkpointNumber + 1);
    await t.waitUntilCheckpointNumber(nextCheckpoint);
    expect(await t.rollup.getEpochNumberForCheckpoint(nextCheckpoint)).toEqual(epoch);

    const settlement = await t.waitForSettlement(request);
    expect(settlement.args).toMatchObject({ payee: zeroAddress, gasPayment: 0n, netRelayTip: 0n, sponsorCredit: 0n });
    await retryUntil(async () => (await t.getTokens(proverId)) > 0n, 'latency tip is collected', 120, 0.5);
    expect(await t.getTokens(proverId)).toEqual(TIP);
    expect(await t.getAppBalance()).toEqual(deposited - TIP);
    expect(await t.getTokens(t.deployment.vault)).toEqual(deposited - TIP);

    // There was only one proof, and the tip pays for it and for everything that the relayer did.
    const proofs = await getProofs();
    expect(proofs.map(({ args }) => args)).toEqual([
      { checkpointNumber: BigInt(checkpointNumber), proverId: getAddress(proverId.toString()) },
    ]);
    const receipts = [
      await t.l1Client.getTransactionReceipt({ hash: proofs[0].transactionHash }),
      ...(await t.getRelayerReceipts(t.operator)),
    ];
    expect(receipts.filter(({ status }) => status !== 'success')).toEqual([]);
    const cost = sumBigint(receipts.map(({ gasUsed, effectiveGasPrice }) => gasUsed * effectiveGasPrice));
    const income = (TIP * (await t.rollup.getEthPerFeeAsset())) / 10n ** 12n;
    expect(income - cost).toBeGreaterThanOrEqual(MIN_PROFIT);
  });

  it('makes a proof for each of two tips in different checkpoints of an epoch, and collects both', async () => {
    const { proverId } = t.operator;
    const collected = await t.getTokens(proverId);
    await t.deliverCredit(await t.deposit(t.app.address, 2n * TIP));
    const last = await t.skipProofs([relayerNode]);
    const skipped = (await t.context.aztecNode.getBlockData(last))!.checkpointNumber;
    await t.warpToEpochStart(EpochNumber(t.epochCache.getEpochAndSlotNow().epoch + 1), { leadSlots: 0 });
    const deadline = (await t.getAnchorTimestamp()) + 3n * 3600n;

    const firstTxHash = await offerTip(deadline);
    await t.sequencer.start();
    const first = await waitForTip(firstTxHash);
    // The relayer sees each L1 block, so it asks for the first proof before the second tip gets there.
    const second = await waitForTip(await offerTip(deadline));
    expect(second.checkpointNumber).toBeGreaterThan(first.checkpointNumber);

    await Promise.all([first, second].map(({ request }) => t.waitForSettlement(request)));
    await retryUntil(async () => (await t.getTokens(proverId)) >= collected + 2n * TIP, 'both are collected', 120, 0.5);
    expect(await t.getTokens(proverId)).toEqual(collected + 2n * TIP);
    const proofs = await getProofs(skipped);
    expect(proofs.map(({ args }) => args.checkpointNumber)).toEqual(
      [first, second].map(({ checkpointNumber }) => BigInt(checkpointNumber)),
    );
    for (const { transactionHash } of proofs) {
      const { status } = await t.l1Client.getTransactionReceipt({ hash: transactionHash });
      expect(status).toEqual('success');
    }
  });
});
