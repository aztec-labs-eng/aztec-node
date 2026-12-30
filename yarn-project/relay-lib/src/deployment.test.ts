import { type Anvil, startAnvil } from '@aztec-labs/ethereum/test';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  OxideWithdrawalAdapterBytecode,
  RelayExecutorAbi,
  RelayExecutorBytecode,
  RelayFactoryAbi,
  RelayFactoryBytecode,
  RelayRollupMockAbi,
  RelayRollupMockBytecode,
  RelayVaultAbi,
  RelayVaultBytecode,
} from '@aztec-labs/l1-contracts.js';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type Hex,
  concat,
  createTestClient,
  http,
  keccak256,
  numberToHex,
  publicActions,
  toFunctionSelector,
  walletActions,
  zeroHash,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { computeRelayDomain, computeWithdrawalDomain } from './commitments.js';
import {
  OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
  RELAY_FACTORY_CODE_HASH,
  RELAY_FACTORY_KINDS,
  type RelayContractAddresses,
  computeRelayContractAddresses,
  computeRelayFactoryAddress,
  getRelayFactorySalt,
} from './deployment.js';
import { RelayCodecError } from './errors.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const DETERMINISTIC_DEPLOYMENT_PROXY = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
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

  const factory = computeRelayFactoryAddress('production');
  const factoryContract = { address: factory.toString(), abi: RelayFactoryAbi } as const;

  const deployWithProxy = async (salt: Hex, bytecode: Hex) => {
    const data = concat([salt, bytecode]);
    const hash = await client.sendTransaction({ to: DETERMINISTIC_DEPLOYMENT_PROXY, data });
    await client.waitForTransactionReceipt({ hash });
  };

  const getDeploymentCount = async () => ((await client.getTransactionCount({ address: factory.toString() })) - 1) / 2;

  /** Makes the factory look as if it had made some deployments, whose number is the only value that it stores. */
  const setDeploymentCount = async (count: number) => {
    await client.setNonce({ address: factory.toString(), nonce: 1 + 2 * count });
    const value = numberToHex(count, { size: 32 });
    await client.setStorageAt({ address: factory.toString(), index: 0, value });
  };

  /** Sends the transaction even if it is going to fail when `gas` is set, since then there is no estimate. */
  const deploy = async (expectedVault: EthAddress, gas?: bigint) => {
    const addresses = [rollup, LEDGER.toString(), GOVERNANCE.toString(), expectedVault.toString()] as const;
    const args = [...addresses, RelayExecutorBytecode, RelayVaultBytecode] as const;
    const hash = await client.writeContract({ ...factoryContract, functionName: 'deploy', args, gas });
    return client.waitForTransactionReceipt({ hash });
  };

  const checkDeployed = async ({ executor, vault }: RelayContractAddresses) => {
    const executorContract = { address: executor.toString(), abi: RelayExecutorAbi } as const;
    const vaultContract = { address: vault.toString(), abi: RelayVaultAbi } as const;
    const deployment = { l1ChainId: foundry.id, rollupVersion: ROLLUP_VERSION, ledger: LEDGER, vault };
    const requestDomain = computeRelayDomain(deployment).toString();
    expect(await client.readContract({ ...executorContract, functionName: 'DOMAIN' })).toEqual(requestDomain);
    expect(await client.readContract({ ...vaultContract, functionName: 'DOMAIN' })).toEqual(requestDomain);
    expect(await client.readContract({ ...vaultContract, functionName: 'WITHDRAWAL_DOMAIN' })).toEqual(
      computeWithdrawalDomain(deployment).toString(),
    );

    const registered = await client.readContract({
      ...vaultContract,
      functionName: 'getExecutionAuthority',
      args: [0],
    });
    expect(EthAddress.fromString(registered)).toEqual(executor);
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
    await deployWithProxy(getRelayFactorySalt('production'), RelayFactoryBytecode);
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  // The encoding of a nonce in an address changes at 128, 256 and 65,536, which are nonces of the vaults of 63, 127 and
  // 32,767. The factory computes the same addresses, and only deploys if they are the actual ones.
  it.each([0, 1, 62, 63, 64, 126, 127, 128, 32766, 32767, 32768])(
    'predicts the addresses of deployment %s, as the factory does',
    async index => {
      await setDeploymentCount(index);
      const addresses = computeRelayContractAddresses(factory, index);
      const [vault, executor] = await client.readContract({
        ...factoryContract,
        functionName: 'predictNextDeployment',
      });
      expect({ vault, executor }).toEqual({
        vault: addresses.vault.toChecksumString(),
        executor: addresses.executor.toChecksumString(),
      });
      await deploy(addresses.vault);
      await checkDeployed(addresses);
      expect(await getDeploymentCount()).toEqual(index + 1);
    },
  );

  it('knows the address of the other factory, whose deployments do not move the ones of the first', async () => {
    const address = computeRelayFactoryAddress('development').toString();
    expect(await client.getCode({ address })).toBeUndefined();
    const count = await getDeploymentCount();
    await deployWithProxy(getRelayFactorySalt('development'), RelayFactoryBytecode);
    expect(await client.getCode({ address })).toEqual(await client.getCode({ address: factory.toString() }));
    expect(await client.getTransactionCount({ address })).toEqual(1);
    expect(await getDeploymentCount()).toEqual(count);
  });

  it('knows the address of the adapter for Oxide', async () => {
    const address = OXIDE_WITHDRAWAL_ADAPTER_ADDRESS.toString();
    expect(await client.getCode({ address })).toBeUndefined();
    await deployWithProxy(zeroHash, OxideWithdrawalAdapterBytecode);
    expect(await client.getCode({ address })).toBeDefined();
  });

  it('has the same addresses after a failed deployment', async () => {
    const index = await getDeploymentCount();
    const addresses = computeRelayContractAddresses(factory, index);
    const error = toFunctionSelector('RelayFactory__UnexpectedVault(address,address)');
    await expect(deploy(EthAddress.fromNumber(1))).rejects.toThrow(error);
    // The second one runs out of gas while it creates the contracts.
    for (const [expectedVault, gas] of [
      [EthAddress.fromNumber(1), 10_000_000n],
      [addresses.vault, 3_500_000n],
    ] as const) {
      expect((await deploy(expectedVault, gas)).status).toEqual('reverted');
      expect(await getDeploymentCount()).toEqual(index);
      expect(await client.getCode({ address: addresses.vault.toString() })).toBeUndefined();
      expect(await client.getCode({ address: addresses.executor.toString() })).toBeUndefined();
    }
    await deploy(addresses.vault);
    await checkDeployed(addresses);
  });
});

describe('relay contract addresses', () => {
  it.each([-1, 0.5, NaN, 2 ** 53])('rejects the deployment index %s', index => {
    expect(() => computeRelayContractAddresses(EthAddress.fromNumber(1), index)).toThrow(RelayCodecError);
  });

  /** If this fails, the contracts changed, and both factories have other addresses now. */
  it('has the hash of the factory of this release', () => {
    expect(RELAY_FACTORY_CODE_HASH).toEqual(keccak256(RelayFactoryBytecode));
  });

  it('has a different address for each factory', () => {
    const addresses = RELAY_FACTORY_KINDS.map(kind => computeRelayFactoryAddress(kind).toString());
    expect(new Set(addresses).size).toEqual(RELAY_FACTORY_KINDS.length);
  });
});
