import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayFlag, type RelayTerms, computeMaxTotalGasLimit, computeRequiredGasLimit } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { ETH_PER_FEE_ASSET_PRECISION } from '@aztec-labs/stdlib/gas';

import { computeProfit } from './call-price.js';
import { TestExits } from './test/exits.js';
import { makeExecutionPayload } from './test/requests.js';
import { WaitingExits, estimateExitPrice } from './waiting-exits.js';

const GWEI = 10n ** 9n;
const [BASE_FEE, PRIORITY_FEE] = [10n * GWEI, GWEI];
const FEES = { maxFeePerGas: BASE_FEE + PRIORITY_FEE, maxPriorityFeePerGas: PRIORITY_FEE };
const TARGET_GAS = 300_000;

/** AZTEC and ETH are worth the same here. */
describe('the price of an exit before a simulation', () => {
  const small = { maxArgsLen: 1000, flags: RelayFlag.REQUIRE_PROVEN, messageCount: 0 };
  const large = {
    maxArgsLen: 16_384,
    flags: RelayFlag.WITNESSES | RelayFlag.RESOLVED_ARGS | RelayFlag.EXPOSE_CONTEXT | RelayFlag.REQUIRE_PROVEN,
    messageCount: 8,
  };

  const priceExit = async ({ maxArgsLen, flags, messageCount }: typeof small, terms: Partial<RelayTerms>) => {
    const payload = { ...makeExecutionPayload(), flags, messages: times(messageCount, () => ({ hash: new Fr(7n) })) };
    const params = { maxArgsLen, fixedArgsLength: payload.fixedArgs.length, flags, messageCount };
    const maxTotalGasLimit = computeMaxTotalGasLimit(params, TARGET_GAS);
    const exits = new TestExits({
      ...{ l1ChainId: 31337, rollupVersion: 7 },
      ...{ ledger: AztecAddress.fromNumberUnsafe(2), vault: EthAddress.random() },
    });
    exits.add(1, 0n, BASE_FEE, { payload, maxArgsLen, maxTotalGasLimit, ...terms });
    const [exit] = await new WaitingExits(exits).getAll();
    const state = {
      block: { number: 1n, hash: '0x01' as const },
      nextBlock: { number: 2n, timestamp: 1000n, baseFee: BASE_FEE },
      ethPerFeeAsset: ETH_PER_FEE_ASSET_PRECISION,
    };
    const earnings = computeProfit(estimateExitPrice(exit, 0, state, FEES), { cost: 0n });
    return { earnings, gas: BigInt(maxTotalGasLimit), gasLimit: computeRequiredGasLimit(params, maxTotalGasLimit) };
  };

  it.each([
    ['more', small],
    ['less', large],
  ])('has only the tip, or what is missing, if its transaction needs %s gas than its request pays', async (_, size) => {
    const uncapped = { maxAztecPerGas: 100n * GWEI, maxPriorityAztecPerGas: 100n * GWEI };
    const capped = { ...uncapped, maxAztecPerGas: 7n * GWEI };
    const withoutPriority = { ...uncapped, maxPriorityAztecPerGas: 0n };
    const { gas, gasLimit } = await priceExit(size, uncapped);
    expect(gasLimit > gas).toBe(size === small);
    for (const relayTip of [0n, 5n * GWEI]) {
      const getEarnings = async (caps: typeof uncapped) => (await priceExit(size, { ...caps, relayTip })).earnings;
      await expect(getEarnings(uncapped)).resolves.toEqual(relayTip);
      await expect(getEarnings(capped)).resolves.toEqual(relayTip - gas * 4n * GWEI);
      await expect(getEarnings(withoutPriority)).resolves.toEqual(relayTip - gas * PRIORITY_FEE);
    }
  });
});
