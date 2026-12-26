import { RollupAbi } from '@aztec-foundation/l1-artifacts';

import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { jest } from '@jest/globals';
import { type MockProxy, mock } from 'jest-mock-extended';
import { type Hex, getAbiItem, toFunctionSelector } from 'viem';

import { RelayProofForwarderChecker } from './relay-proof-forwarder.js';

describe('RelayProofForwarderChecker', () => {
  const code = toFunctionSelector(getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' })) as Hex;
  const forwarder = EthAddress.random();
  const rollup = EthAddress.random();

  let client: MockProxy<ViemPublicClient>;
  let checker: RelayProofForwarderChecker;

  beforeEach(() => {
    jest.useFakeTimers();
    client = mock<ViemPublicClient>();
    client.readContract.mockResolvedValue(rollup.toString());
    checker = new RelayProofForwarderChecker(client, forwarder, { rollup }, createLogger('prover-node:test:checker'));
  });

  afterEach(async () => {
    await checker.stop();
    jest.useRealTimers();
  });

  it('goes on checking a forwarder until it can be used', async () => {
    client.getCode.mockResolvedValue(undefined);
    await checker.start();
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(checker.getVerified()).toBeUndefined();
    expect(jest.getTimerCount()).toBeGreaterThan(0);

    client.getCode.mockResolvedValue(code);
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(checker.getVerified()).toEqual(forwarder);
    expect(jest.getTimerCount()).toBe(0);
  });
});
