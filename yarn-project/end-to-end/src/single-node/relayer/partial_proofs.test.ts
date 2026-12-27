import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';

import { NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { waitForTx } from '@aztec-labs/aztec.js/node';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { SecretValue } from '@aztec-labs/foundation/config';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { bufferToHex } from '@aztec-labs/foundation/string';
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

// A latency tip that pays for the proof of the first checkpoints of an epoch. The prover makes no proofs of whole
// epochs, so the only one can be the one that the relayer asks for. The blocks of the setup are marked as proven, since
// a proof has to follow the last one.
//
// RelayerTest: a sequencer without a relayer, and a node with a relayer and a fake prover that has two L1 accounts.
// Mock gossip, interval mining, ethSlot=4s, aztecSlot=12s, epoch=32, so that the epoch goes on after the proof.
describe('single-node/relayer/partial_proofs', () => {
  jest.setTimeout(15 * 60 * 1000);

  let t: RelayerTest;

  beforeAll(async () => {
    t = await RelayerTest.setup({ aztecEpochDuration: 32 });
  });

  afterAll(async () => {
    await t?.teardown();
  });

  it('proves part of an epoch for a latency tip that pays for it, and collects the tip', async () => {
    const { proverId } = t.operator;
    const deposited = t.deposited + (await t.deliverCredit(await t.deposit(t.app.address, 2n * TIP)));
    // The epoch starts before the relayer, so that its prover skips the blocks of the setup.
    const last = await t.skipProofs();
    const epoch = EpochNumber(t.epochCache.getEpochAndSlotNow().epoch + 1);
    await t.warpToEpochStart(epoch, { leadSlots: 0 });
    const relayerNode = await t.startRelayer({
      proverNodeDisableFullEpochProving: true,
      proverPublisherPrivateKeys: [new SecretValue(bufferToHex(getPrivateKeyFromIndex(SECOND_PROVER_ACCOUNT_INDEX)!))],
      relayerPartialProofsEnabled: true,
      relayerPartialProofsMinProfitWei: MIN_PROFIT,
      relayerSettlementAmountWei: 0n,
    });

    // Without the last block, that node would not take the transaction.
    await t.waitForLastBlock([relayerNode], last);
    const deadline = (await t.getAnchorTimestamp()) + 12n * 3600n;
    const { txHash } = await t.app.methods
      .request_fast_proof(t.ledger.address, Fr.random(), TIP, deadline)
      .send({ from: t.user, wait: NO_WAIT });
    await t.sequencer.start();
    const { blockNumber } = await waitForTx(t.context.aztecNode, txHash);
    const { checkpointNumber } = (await t.context.aztecNode.getBlockData(blockNumber!))!;
    const request = await t.getRequest(txHash);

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
    const proofs = await t.l1Client.getContractEvents({
      address: getAddress(t.rollup.address),
      abi: RollupAbi,
      eventName: 'L2ProofVerified',
      fromBlock: 0n,
      strict: true,
    });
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
});
