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
    const expected = { address: forwarder, isConfigured: true, rollup };
    checker = new RelayProofForwarderChecker(client, expected, createLogger('prover-node:test:checker'));
  });

  afterEach(async () => {
    await checker.stop();
    jest.useRealTimers();
  });

  const waitTenMinutes = () => jest.advanceTimersByTimeAsync(10 * 60_000);

  it('goes on checking a forwarder, whether it can be used or not', async () => {
    client.getCode.mockResolvedValue(undefined);
    await checker.start();
    await waitTenMinutes();
    expect(checker.wasVerified()).toBe(false);

    client.getCode.mockResolvedValue(code);
    await waitTenMinutes();
    expect(checker.wasVerified()).toBe(true);

    client.getCode.mockResolvedValue(undefined);
    await waitTenMinutes();
    expect(checker.wasVerified()).toBe(false);
  });

  it('still expects to use a forwarder that it cannot read for a while', async () => {
    client.getCode.mockResolvedValue(code);
    await checker.start();
    client.getCode.mockRejectedValue(new Error('No connection'));
    await waitTenMinutes();
    expect(checker.wasVerified()).toBe(true);
  });

  it('checks a forwarder again once it cannot be used any more', async () => {
    client.getCode.mockResolvedValue(code);
    await checker.start();
    client.getCode.mockResolvedValue(undefined);
    await expect(checker.check()).resolves.toHaveProperty('problem');
    expect(checker.wasVerified()).toBe(false);

    client.getCode.mockResolvedValue(code);
    await waitTenMinutes();
    expect(checker.wasVerified()).toBe(true);
  });

  it('does not use a forwarder that it cannot read now, but still expects to use it for the next proofs', async () => {
    client.getCode.mockResolvedValue(code);
    await checker.start();
    client.getCode.mockRejectedValueOnce(new Error('No connection'));
    await expect(checker.check()).resolves.toHaveProperty('problem');
    expect(checker.wasVerified()).toBe(true);
    await expect(checker.check()).resolves.toEqual({ forwarder });
  });
});
