import { TestERC20Abi } from '@aztec-foundation/l1-artifacts';

import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { DEPLOYER_ADDRESS } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { type Anvil, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  RelayRollupMockAbi,
  RelayRollupMockBytecode,
  RelayTestAnswersAbi,
  RelayTestPortalAbi,
  RelayTestResolverAbi,
  RelayTestSweepAbi,
} from '@aztec-labs/l1-contracts.js';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type Hex, concatHex, padHex } from 'viem';
import { foundry } from 'viem/chains';

import { computeAnswer } from './answers.js';
import { type L1FixtureParams, type L1Fixtures, computeL1Fixtures, findL1FixtureProblems } from './l1_fixtures.js';

const MNEMONIC = 'test test test test test test test test test test test junk';
const BRIDGE = AztecAddress.fromBigIntUnsafe(0xb41d6en);

describe('L1 contracts of a test deployment', () => {
  let anvil: Anvil;
  let operator: ExtendedViemWalletClient;
  let stranger: ExtendedViemWalletClient;
  let params: L1FixtureParams;
  let fixtures: L1Fixtures;

  const wait = async (hash: Hex) => {
    const receipt = await operator.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe('success');
  };

  beforeAll(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    [operator, stranger] = [0, 1].map(index =>
      createExtendedL1Client([started.rpcUrl], MNEMONIC, foundry, undefined, index),
    );
    const hash = await operator.deployContract({
      abi: RelayRollupMockAbi,
      bytecode: RelayRollupMockBytecode,
      args: [6n, 1n],
    });
    const { contractAddress } = await operator.waitForTransactionReceipt({ hash });
    params = {
      operator: EthAddress.fromString(operator.account.address),
      recipient: EthAddress.fromNumber(0xb0b),
      rollup: EthAddress.fromString(contractAddress!),
      serverHost: 'relay.test',
      salt: '0x01',
    };
    fixtures = computeL1Fixtures(params);
    // As somebody who sees the first transaction and sends the rest.
    for (const { salt, initCode } of Object.values(fixtures)) {
      await wait(await stranger.sendTransaction({ to: DEPLOYER_ADDRESS, data: concatHex([salt, initCode]) }));
    }
  });

  afterAll(() => anvil?.stop());

  it('are at their addresses whoever deploys them, and only work for their operator', async () => {
    const missing = computeL1Fixtures({ ...params, salt: '0x02' });
    expect(await findL1FixtureProblems(operator, missing, BRIDGE)).toHaveLength(5);
    expect(await findL1FixtureProblems(operator, fixtures, BRIDGE)).toEqual([
      expect.stringContaining('The bridge of the portal is 0x00'),
    ]);

    const portal = { address: fixtures.portal.address.toString(), abi: RelayTestPortalAbi } as const;
    const initialize = { ...portal, functionName: 'initialize', args: [BRIDGE.toString()] } as const;
    await expect(stranger.simulateContract(initialize)).rejects.toThrow('RelayTestPortal__NotInitializer');
    await wait(await operator.writeContract(initialize));
    expect(await findL1FixtureProblems(operator, fixtures, BRIDGE)).toEqual([]);
    const other = AztecAddress.fromBigIntUnsafe(1n);
    expect(await findL1FixtureProblems(operator, fixtures, other)).toHaveLength(1);

    const token = { address: fixtures.token.address.toString(), abi: TestERC20Abi } as const;
    const sweep = { address: fixtures.sweep.address.toString(), abi: RelayTestSweepAbi } as const;
    const runId = padHex('0x02', { size: 32 });
    const mint = { ...token, functionName: 'mint', args: [operator.account.address, 5n] } as const;
    await expect(stranger.simulateContract(mint)).rejects.toThrow();
    await wait(await operator.writeContract(mint));
    await wait(await operator.writeContract({ ...token, functionName: 'approve', args: [sweep.address, 5n] }));
    await wait(await operator.writeContract({ ...sweep, functionName: 'deposit', args: [runId, 5n] }));
    await wait(await stranger.writeContract({ ...sweep, functionName: 'sweep', args: [runId, 5n] }));
    const balanceOf = { ...token, functionName: 'balanceOf', args: [params.recipient.toString()] } as const;
    expect(await operator.readContract(balanceOf)).toBe(5n);
  });

  it('accept the answer that is computed here', async () => {
    const question = padHex('0x07', { size: 32 });
    const answer = {
      address: fixtures.answers.address.toString(),
      abi: RelayTestAnswersAbi,
      functionName: 'answer',
    } as const;
    await operator.simulateContract({ ...answer, args: [question, question, computeAnswer(question)] });
    await expect(operator.simulateContract({ ...answer, args: [question, question, question] })).rejects.toThrow(
      'RelayTestAnswer__WrongAnswer',
    );
  });

  it('ask the server of the tests', async () => {
    const url = await operator.readContract({
      address: fixtures.resolver.address.toString(),
      abi: RelayTestResolverAbi,
      functionName: 'getGatewayUrl',
    });
    expect(url).toBe('https://relay.test/');
  });

  it('have other addresses with other parameters', () => {
    const someone = EthAddress.fromNumber(0xbad);
    for (const change of [{ operator: someone }, { recipient: someone }, { rollup: someone }]) {
      const changed = computeL1Fixtures({ ...params, ...change });
      expect(changed.portal.address).not.toEqual(fixtures.portal.address);
    }
    expect(computeL1Fixtures({ ...params, recipient: someone }).sweep.address).not.toEqual(fixtures.sweep.address);
    expect(computeL1Fixtures({ ...params, operator: someone }).sweep.address).not.toEqual(fixtures.sweep.address);
  });
});
