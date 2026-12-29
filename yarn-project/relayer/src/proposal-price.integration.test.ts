import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RollupWithCheckpoints } from '@aztec-labs/prover-node/test';
import { jest } from '@jest/globals';

import { CanonicalL1State } from './l1-state.js';
import { ProofPricer } from './proof-pricer.js';
import { ANY_BASE_FEE } from './test/base_fees.js';
import { type RelayL1, addRelayToL1 } from './test/relay_l1.js';

const SLOT_S = 12;
/** Worth more than its settlement at any price. */
const TIP = 10n ** 30n;

jest.setTimeout(180_000);

describeWithAnvil('the price of AZTEC behind a checkpoint proposal', () => {
  let rollup: RollupWithCheckpoints;
  let l1: RelayL1;

  afterEach(() => rollup?.stop());

  const getState = () => CanonicalL1State.latest(l1.publicClient, l1.contracts, SLOT_S);

  /** Returns what a tip is worth for a proof. */
  const getIncome = async (state: CanonicalL1State, feeAssetPriceModifier?: bigint) => {
    const pricer = new ProofPricer({
      proverId: EthAddress.random(),
      isOurs: () => false,
      maxGasPrice: 1n,
      pool: {
        getFeeMarket: () => Promise.resolve({ fees: { maxFeePerGas: 1n, maxPriorityFeePerGas: 0n }, maxFeePerGas: 1n }),
      },
      baseFees: ANY_BASE_FEE,
    });
    const tip = {
      id: new Fr(1).toString(),
      checkpoint: CheckpointNumber(1),
      amount: TIP,
      deadline: state.nextBlock.timestamp,
      blockNumber: BlockNumber(1),
      blockHash: '0x' as const,
    };
    const { tips } = await pricer.price([tip], CheckpointNumber(0), state, feeAssetPriceModifier);
    return tips[0].income;
  };

  it.each([
    ['usual', 10n ** 7n, [100n, -100n, 0n], [10_100_000n, 9_999_000n, 9_999_000n]],
    ['lowest', 100n, [-100n, 100n, -100n], [100n, 101n, 100n]],
  ])(
    'is the one that the rollup has once the proposal lands, from the %s price',
    async (_, initial, modifiers, prices) => {
      rollup = await RollupWithCheckpoints.start(0, { initialEthPerFeeAsset: initial });
      const { anvil, rpcUrl, cheatCodes, client } = rollup;
      l1 = await addRelayToL1({ anvil, rpcUrl, cheatCodes }, await rollup.rollup.getRollupAddresses());
      for (const [i, feeAssetPriceModifier] of modifiers.entries()) {
        const { proposal } = await rollup.signProposal({ feeAssetPriceModifier });
        const state = await getState();
        const { block: parent, nextBlock } = state;
        const expected = {
          exits: state.forTarget({ ...nextBlock, parent }, proposal.feeAssetPriceModifier).ethPerFeeAsset,
          tip: await getIncome(state, proposal.feeAssetPriceModifier),
        };

        await cheatCodes.setNextBlockTimestamp(Number(nextBlock.timestamp));
        const { serializedTransaction } = proposal;
        await rollup.waitFor(await client.sendRawTransaction({ serializedTransaction }));
        const landed = await getState();
        expect(landed.ethPerFeeAsset).toEqual(prices[i]);
        expect(expected).toEqual({ exits: landed.ethPerFeeAsset, tip: await getIncome(landed) });
      }
    },
  );
});
