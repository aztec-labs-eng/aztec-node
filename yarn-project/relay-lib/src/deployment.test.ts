import { type Anvil, startAnvil } from '@aztec-labs/ethereum/test';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  RelayDeployerAbi,
  RelayDeployerBytecode,
  RelayExecutorAbi,
  RelayRollupMockAbi,
  RelayRollupMockBytecode,
  RelayVaultAbi,
} from '@aztec-labs/l1-contracts.js';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type Hex, createTestClient, http, publicActions, walletActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { computeRelayDomain, computeWithdrawalDomain } from './commitments.js';
import { type RelayContractAddresses, computeRelayContractAddresses } from './deployment.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ROLLUP_VERSION = 6;
const LEDGER = AztecAddress.fromNumberUnsafe(0x1ed6e4);
const GOVERNANCE = EthAddress.fromNumber(0x90f);

describe.each(['prague', 'amsterdam'])('relay deployment with the rules of %s', hardfork => {
  const account = privateKeyToAccount(PRIVATE_KEY);
  let anvil: Anvil;
  let client: ReturnType<typeof createClient>;
  let rollup: Hex;

  const createClient = (url: string) =>
    createTestClient({ account, chain: foundry, mode: 'anvil', transport: http(url), pollingInterval: 50 })
      .extend(publicActions)
      .extend(walletActions);

  const predict = async () => {
    const nonce = await client.getTransactionCount({ address: account.address });
    return computeRelayContractAddresses(EthAddress.fromString(account.address), nonce);
  };

  /** Sends the transaction even if it is going to fail when `gas` is set, since then there is no estimate. */
  const deploy = async (expectedVault: EthAddress, gas?: bigint) => {
    const args = [rollup, LEDGER.toString(), GOVERNANCE.toString(), expectedVault.toString()] as const;
    const hash = await client.deployContract({ abi: RelayDeployerAbi, bytecode: RelayDeployerBytecode, args, gas });
    return client.waitForTransactionReceipt({ hash });
  };

  const checkDeployed = async ({ deployer, executor, vault }: RelayContractAddresses) => {
    const executorContract = { address: executor.toString(), abi: RelayExecutorAbi } as const;
    const vaultContract = { address: vault.toString(), abi: RelayVaultAbi } as const;
    const deployment = { l1ChainId: foundry.id, rollupVersion: ROLLUP_VERSION, ledger: LEDGER, vault };
    const requestDomain = computeRelayDomain(deployment).toString();
    expect(await client.readContract({ ...executorContract, functionName: 'DOMAIN' })).toEqual(requestDomain);
    expect(await client.readContract({ ...vaultContract, functionName: 'DOMAIN' })).toEqual(requestDomain);
    expect(await client.readContract({ ...vaultContract, functionName: 'WITHDRAWAL_DOMAIN' })).toEqual(
      computeWithdrawalDomain(deployment).toString(),
    );

    const deployerContract = { address: deployer.toString(), abi: RelayDeployerAbi } as const;
    const addresses = [
      await client.readContract({ ...deployerContract, functionName: 'EXECUTOR' }),
      await client.readContract({ ...deployerContract, functionName: 'VAULT' }),
      await client.readContract({ ...vaultContract, functionName: 'getExecutionAuthority', args: [0] }),
    ];
    expect(addresses.map(address => EthAddress.fromString(address))).toEqual([executor, vault, executor]);
  };

  beforeAll(async () => {
    const started = await startAnvil({ port: 0, hardfork });
    anvil = started.anvil;
    client = createClient(started.rpcUrl);
    const hash = await client.deployContract({
      abi: RelayRollupMockAbi,
      bytecode: RelayRollupMockBytecode,
      args: [BigInt(ROLLUP_VERSION), 1n],
    });
    rollup = (await client.waitForTransactionReceipt({ hash })).contractAddress!;
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  // The encoding of the nonce in an address changes at 128 and 256.
  it.each([undefined, 0x7f, 0x80, 0x100])('predicts the addresses of the contracts, with nonce %s', async nonce => {
    if (nonce !== undefined) {
      await client.setNonce({ address: account.address, nonce });
    }
    const addresses = await predict();
    const { contractAddress } = await deploy(addresses.vault);
    expect(EthAddress.fromString(contractAddress!)).toEqual(addresses.deployer);
    await checkDeployed(addresses);
  });

  it('needs new addresses after a failed deployment', async () => {
    const first = await predict();
    const { status } = await deploy(EthAddress.fromNumber(1), 5_000_000n);
    expect(status).toEqual('reverted');

    const second = await predict();
    expect(second.vault).not.toEqual(first.vault);
    await deploy(second.vault);
    await checkDeployed(second);
  });
});
