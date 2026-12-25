import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { OutboxWitness } from '@aztec-labs/relay-lib';
import { type Hex, encodeErrorResult, parseAbi } from 'viem';

import type { SimulatedCall, SimulatedTransaction } from './l1-state.js';
import { type SettlementItem, evaluateSettlements } from './settlement.js';
import { makeRelayCore } from './test/requests.js';

describe('evaluateSettlements', () => {
  const vault = EthAddress.random();
  const pending = encodeErrorResult({
    abi: parseAbi(['error RelayVault__OutcomePending(bytes32 requestId, uint40 deadline)']),
    args: [Fr.random().toString(), 1],
  });

  let consumed: Set<bigint>;
  let simulatedCalls: SimulatedCall[][];
  let revertData: Hex;

  const state = {
    isConsumed: ({ leafIndex }: OutboxWitness) => Promise.resolve(consumed.has(leafIndex)),
    simulateCalls: (calls: SimulatedCall[]): Promise<SimulatedTransaction[]> => {
      simulatedCalls.push(calls);
      return Promise.resolve(calls.map(() => ({ status: 'failure', gasUsed: 1n, data: revertData, logs: [] })));
    },
  };

  const makeItems = (count: number): SettlementItem[] =>
    times(count, i => ({
      id: Fr.random(),
      core: makeRelayCore(undefined, {}),
      witness: { epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex: BigInt(i), path: [] },
    }));

  beforeEach(() => {
    consumed = new Set();
    simulatedCalls = [];
    revertData = pending;
  });

  it('does not ask the vault about what is settled', async () => {
    consumed.add(0n).add(2n);
    const outcomes = await evaluateSettlements(makeItems(3), state, vault);
    expect(outcomes).toEqual([
      { status: 'settled' },
      { status: 'refused', reason: 'RelayVault__OutcomePending' },
      { status: 'settled' },
    ]);
    expect(simulatedCalls.map(calls => calls.length)).toEqual([1]);
  });

  it.each<Hex>(['0x', '0x01', '0x12345678'])('takes a revert with %s as a refusal', async data => {
    revertData = data;
    await expect(evaluateSettlements(makeItems(1), state, vault)).resolves.toMatchObject([{ status: 'refused' }]);
  });

  it('answers for many requests without a simulation that is too large', async () => {
    await expect(evaluateSettlements(makeItems(75), state, vault)).resolves.toHaveLength(75);
    expect(simulatedCalls.flat()).toHaveLength(75);
    expect(Math.max(...simulatedCalls.map(calls => calls.length))).toBeLessThan(40);
  });

  it('says nothing if a read of L1 fails', async () => {
    const down = () => Promise.reject(new Error('The RPC is down'));
    await expect(evaluateSettlements(makeItems(2), { ...state, isConsumed: down }, vault)).rejects.toThrow(/down/);
    await expect(evaluateSettlements(makeItems(2), { ...state, simulateCalls: down }, vault)).rejects.toThrow(/down/);
  });
});
