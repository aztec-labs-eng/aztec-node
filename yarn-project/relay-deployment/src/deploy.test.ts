import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { type Anvil, EthCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { RelayRollupMockAbi, RelayRollupMockBytecode, RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import {
  type RelayManifest,
  computeRelayContractAddresses,
  computeRelayFactoryAddress,
  parseRelayManifest,
  serializeRelayManifest,
} from '@aztec-labs/relay-lib';
import { computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { jest } from '@jest/globals';
import { type Hex, encodeDeployData, keccak256 } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { isSameHex } from './bindings.js';
import { RELEASE_CODE } from './code.js';
import { deployRelayContracts } from './deploy.js';
import { computeProofForwarderAddress, deployProofForwarder } from './forwarder.js';
import { type RelayDeploymentTarget, makeLedgerInstance, prepareRelayDeployment } from './prepare.js';
import { TEST_RELEASE } from './test/index.js';
import { hasPassed, verifyRelayDeployment } from './verify.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ROLLUP_VERSION = 6;
const GOVERNANCE = EthAddress.fromNumber(0x90f);

describe.each(['osaka', 'amsterdam'])('relay deployment with the rules of %s', hardfork => {
  let anvil: Anvil;
  let rpcUrl: string;
  let cheatCodes: EthCheatCodes;
  /** Client of another account, which deploys the mocks. */
  let owner: ExtendedViemWalletClient;
  let rollup: EthAddress;

  /** A new account for each test. */
  let client: ExtendedViemWalletClient;
  let target: RelayDeploymentTarget;

  const createClient = (key: Hex) => createExtendedL1Client([rpcUrl], key, foundry, 20);

  const prepare = (overrides: Partial<RelayDeploymentTarget> = {}) =>
    prepareRelayDeployment(client, { ...target, ...overrides }, TEST_RELEASE);

  const deploy = (manifest: RelayManifest, timeoutMs = 10_000) =>
    deployRelayContracts(client, manifest, TEST_RELEASE, { timeoutMs });

  const getNonce = (blockTag: 'latest' | 'pending' = 'latest') =>
    client.getTransactionCount({ address: client.account.address, blockTag });

  /** Deploys at the addresses of a manifest from another account, for another governance. */
  const takeAddresses = (manifest: RelayManifest) =>
    deployRelayContracts(owner, { ...manifest, governance: EthAddress.random() }, TEST_RELEASE, { timeoutMs: 10_000 });

  const isDeployed = async ({ vault }: RelayManifest) =>
    (await client.getCode({ address: vault.toString() })) !== undefined;

  /** Makes the RPC fail when it gets the next transaction, without taking it. Returns the lost transaction. */
  const loseNextTransaction = () => {
    const lost: Hex[] = [];
    jest.spyOn(client, 'sendRawTransaction').mockImplementationOnce(({ serializedTransaction }) => {
      lost.push(serializedTransaction);
      return Promise.reject(new Error('No answer from https://rpc/key'));
    });
    return lost;
  };

  const deployRollup = async (version: number) => {
    const data = encodeDeployData({
      abi: RelayRollupMockAbi,
      bytecode: RelayRollupMockBytecode,
      args: [BigInt(version), 1n],
    });
    const hash = await owner.sendTransaction({ data });
    const { contractAddress } = await owner.waitForTransactionReceipt({ hash });
    return EthAddress.fromString(contractAddress!);
  };

  beforeAll(async () => {
    ({ anvil, rpcUrl } = await startAnvil({ port: 0, hardfork }));
    cheatCodes = new EthCheatCodes([rpcUrl], new DateProvider());
    owner = createClient(PRIVATE_KEY);
    rollup = await deployRollup(ROLLUP_VERSION);
  });

  beforeEach(async () => {
    client = createClient(generatePrivateKey());
    await cheatCodes.setBalance(EthAddress.fromString(client.account.address), 10n ** 20n);
    target = { factoryKind: 'development', rollup, rollupVersion: ROLLUP_VERSION, governance: GOVERNANCE };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cheatCodes.setAutomine(true);
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  it.each(['development', 'production'] as const)(
    'deploys what the manifest says, with the %s factory, which does not exist at first',
    async factoryKind => {
      const prepared = await prepare({ factoryKind });
      expect(prepared.deploymentIndex).toEqual(0);
      expect(await client.getCode({ address: prepared.factory.toString() })).toBeUndefined();
      const deployed = await deploy(prepared);
      expect(deployed).toEqual({ ...prepared, transaction: expect.anything() });
      await cheatCodes.mine(2);
      const checks = await verifyRelayDeployment(client, deployed, TEST_RELEASE, { isNew: true });
      expect(checks.filter(({ status }) => status === 'failed')).toEqual([]);
      expect(hasPassed(checks)).toBe(true);
      expect(checks.find(({ name }) => name === 'factory')?.status).toEqual(
        factoryKind === 'development' ? 'manual' : 'passed',
      );
    },
  );

  it('has addresses that do not depend on the account or on the arguments', async () => {
    const [first, second] = [await prepare(), await prepare({ governance: EthAddress.random() })];
    expect(second.vault).toEqual(first.vault);
    expect(second.ledger).toEqual(first.ledger);
    await deployRelayContracts(owner, second, TEST_RELEASE);
    const next = await prepare();
    expect(next.deploymentIndex).toEqual(first.deploymentIndex + 1);
    expect(next.vault).not.toEqual(first.vault);
    expect(next.ledger).not.toEqual(first.ledger);
  });

  it('has a ledger that can be made again from the saved manifest', async () => {
    const { vault, ledgerInstance } = await parseRelayManifest(serializeRelayManifest(await deploy(await prepare())));
    const ledger = await client.readContract({
      address: vault.toString(),
      abi: RelayVaultAbi,
      functionName: 'LEDGER',
    });
    expect((await computeContractAddressFromInstance(ledgerInstance)).toString()).toEqual(ledger);
  });

  it('sets a gas limit that is enough for the size of the code', async () => {
    const { transaction } = await deploy(await prepare());
    const { gas } = await client.getTransaction({ hash: transaction!.hash });
    const codeBytes = [RELEASE_CODE.vault, RELEASE_CODE.executor].reduce((sum, { code }) => sum + code.length / 2, 0);
    // EIP-8037 charges 1,530 per byte. Before, it was 200.
    expect(gas).toBeGreaterThan(BigInt(Math.ceil(codeBytes)) * (hardfork === 'amsterdam' ? 1530n : 200n));
    expect(gas).toBeLessThan(hardfork === 'amsterdam' ? 50_000_000n : 2n ** 24n);
  });

  it('deploys for another rollup of the same chain, and again for the same one', async () => {
    const otherRollup = await deployRollup(ROLLUP_VERSION + 1);
    const first = await deploy(await prepare());
    const second = await deploy(await prepare({ rollup: otherRollup, rollupVersion: undefined }));
    const third = await deploy(await prepare());
    expect(second.rollupVersion).toEqual(ROLLUP_VERSION + 1);
    expect(new Set([first, second, third].map(({ vault }) => vault.toString())).size).toEqual(3);
    expect(new Set([first, second, third].map(({ ledger }) => ledger.toString())).size).toEqual(3);
  });

  describe('after a stop', () => {
    it('waits for the transaction that was sent, and does not send another', async () => {
      const manifest = await prepare();
      await cheatCodes.setAutomine(false);
      await expect(deploy(manifest, 200)).rejects.toMatchObject({ reason: 'not_included' });
      const pending = await getNonce('pending');
      expect(pending).toEqual((await getNonce()) + 1);
      await expect(deploy(manifest, 200)).rejects.toMatchObject({ reason: 'not_included' });

      const deployment = deploy(manifest);
      await cheatCodes.mine();
      expect((await deployment).transaction).toBeDefined();
      expect(await getNonce('pending')).toEqual(pending);
    });

    it('goes on if the RPC takes the transaction but does not answer', async () => {
      const manifest = await prepare();
      const send = client.sendRawTransaction;
      jest.spyOn(client, 'sendRawTransaction').mockImplementationOnce(async args => {
        await send(args);
        throw new Error('No answer');
      });
      expect((await deploy(manifest)).transaction).toBeDefined();
      expect(await getNonce()).toEqual(1);
    });

    it('sends it if the RPC did not take it', async () => {
      const manifest = await prepare();
      loseNextTransaction();
      const error = await deploy(manifest).catch(err => err);
      expect(error).toMatchObject({ reason: 'not_included', message: expect.stringMatching(/No answer from \[url\]/) });
      expect((await deploy(manifest)).transaction).toBeDefined();
    });

    it.each(['before', 'after'])('finds the contracts if it stopped %s saving the transaction', async when => {
      const prepared = await prepare();
      const deployed = await deploy(prepared);
      expect(await deploy(when === 'before' ? prepared : deployed)).toEqual(deployed);
      expect(await getNonce()).toEqual(1);
    });

    it('only deploys once if the RPC lost the transaction, and it comes back later', async () => {
      const manifest = await prepare();
      const lost = loseNextTransaction();
      await expect(deploy(manifest)).rejects.toMatchObject({ reason: 'not_included' });
      const { transaction } = await deploy(manifest);
      await expect(client.sendRawTransaction({ serializedTransaction: lost[0] })).rejects.toThrow();
      expect((await deploy(manifest)).transaction).toEqual(transaction);
      expect((await prepare()).deploymentIndex).toEqual(manifest.deploymentIndex + 1);
    });

    it('sends it again at the same addresses if another transaction replaced it', async () => {
      const manifest = await prepare();
      await cheatCodes.setAutomine(false);
      await expect(deploy(manifest, 200)).rejects.toMatchObject({ reason: 'not_included' });
      const fee = 10n ** 12n;
      await client.sendTransaction({
        to: client.account.address,
        nonce: await getNonce(),
        maxFeePerGas: fee,
        maxPriorityFeePerGas: fee,
      });
      await cheatCodes.mine();
      await cheatCodes.setAutomine(true);
      expect(await isDeployed(manifest)).toBe(false);
      expect((await deploy(manifest)).transaction).toBeDefined();
      expect(await getNonce()).toEqual(2);
    });

    it('sends it again at the same addresses if it ran out of gas', async () => {
      const manifest = await prepare();
      const sign = client.signTransaction;
      jest
        .spyOn(client, 'signTransaction')
        .mockImplementationOnce(request => sign({ ...request, gas: 3_500_000n } as typeof request));
      await expect(deploy(manifest)).rejects.toMatchObject({
        reason: 'not_deployed',
        message: expect.stringMatching(/still free/),
      });
      expect((await deploy(manifest)).vault).toEqual(manifest.vault);
    });

    it('can go on from another account, and only one of the two transactions works', async () => {
      const manifest = await prepare();
      await cheatCodes.setAutomine(false);
      await expect(deploy(manifest, 200)).rejects.toMatchObject({ reason: 'not_included' });
      const others = deployRelayContracts(owner, manifest, TEST_RELEASE, { timeoutMs: 10_000 });
      const count = await owner.getTransactionCount({ address: owner.account.address });
      const getOwnerNonce = () => owner.getTransactionCount({ address: owner.account.address, blockTag: 'pending' });
      await retryUntil(async () => (await getOwnerNonce()) === count + 1, 'second deployment sent', 5, 0.02);
      await cheatCodes.mine();
      const deployed = await others;
      expect(await deploy(manifest)).toEqual(deployed);
      expect((await prepare()).deploymentIndex).toEqual(manifest.deploymentIndex + 1);
    });

    it('does not take a deployment for lost if the RPC gives the code of an older block than the nonce', async () => {
      const manifest = await prepare();
      const { transaction } = await deploy(manifest);
      const vault = manifest.vault.toString();
      const getCode = client.getCode.bind(client);
      let missing = 3;
      jest
        .spyOn(client, 'getCode')
        .mockImplementation(args =>
          isSameHex(args.address, vault) && missing-- > 0 ? Promise.resolve(undefined) : getCode(args),
        );
      expect((await deploy(manifest)).transaction).toEqual(transaction);
      expect(await getNonce()).toEqual(1);
    });

    it('sees that the forwarder is included even if the RPC is slow and no other block comes', async () => {
      const manifest = await deploy(await prepare());
      const fetchFromRpc = globalThis.fetch;
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const response = await fetchFromRpc(url, init);
        const body = typeof init?.body === 'string' ? init.body : '';
        if (/"eth_getBlockByNumber","params":\["0x[0-9a-f]+",true\]/.test(body)) {
          await sleep(1_000);
        }
        return response;
      });
      const nonce = await getNonce();
      await cheatCodes.setAutomine(false);
      const deployment = deployProofForwarder(client, manifest, TEST_RELEASE, { timeoutMs: 5_000 });
      await retryUntil(async () => (await getNonce('pending')) === nonce + 1, 'forwarder sent', 5, 0.02);
      await sleep(300);
      await cheatCodes.mine();
      expect((await deployment).proofForwarder).toEqual(computeProofForwarderAddress(manifest.vault));
    });

    it('finds the forwarder if the RPC takes its transaction but does not answer', async () => {
      const manifest = await deploy(await prepare());
      const send = client.sendRawTransaction;
      jest.spyOn(client, 'sendRawTransaction').mockImplementationOnce(async args => {
        await send(args);
        throw new Error('No answer');
      });
      const { proofForwarder } = await deployProofForwarder(client, manifest, TEST_RELEASE, { timeoutMs: 5_000 });
      expect(proofForwarder).toEqual(computeProofForwarderAddress(manifest.vault));
    });

    it('finds the forwarder if another account deploys it, and its own transaction is lost', async () => {
      const manifest = await deploy(await prepare());
      jest.spyOn(client, 'sendRawTransaction').mockImplementationOnce(async ({ serializedTransaction }) => {
        await deployProofForwarder(owner, manifest, TEST_RELEASE);
        return keccak256(serializedTransaction);
      });
      const { proofForwarder } = await deployProofForwarder(client, manifest, TEST_RELEASE, { timeoutMs: 2_000 });
      expect(proofForwarder).toEqual(computeProofForwarderAddress(manifest.vault));
    });

    it('waits for the RPC if it has the receipt of the forwarder before its code', async () => {
      const manifest = await deploy(await prepare());
      const forwarder = computeProofForwarderAddress(manifest.vault).toString();
      const getCode = client.getCode.bind(client);
      let missing = 4;
      jest
        .spyOn(client, 'getCode')
        .mockImplementation(args =>
          isSameHex(args.address, forwarder) && missing-- > 0 ? Promise.resolve(undefined) : getCode(args),
        );
      const { proofForwarder } = await deployProofForwarder(client, manifest, TEST_RELEASE, { timeoutMs: 5_000 });
      expect(proofForwarder?.toString()).toEqual(forwarder);
    });

    it('finds the forwarder, no matter who deployed it', async () => {
      const manifest = await deploy(await prepare());
      const deployed = await deployProofForwarder(client, manifest, TEST_RELEASE);
      expect(deployed.proofForwarder).toEqual(computeProofForwarderAddress(manifest.vault));
      const nonce = await owner.getTransactionCount({ address: owner.account.address });
      expect(await deployProofForwarder(owner, manifest, TEST_RELEASE)).toEqual(deployed);
      expect(await owner.getTransactionCount({ address: owner.account.address })).toEqual(nonce);
    });
  });

  describe('if somebody else takes the addresses', () => {
    it('never uses that vault, and only gives up once it is final', async () => {
      const manifest = await prepare();
      const taken = await takeAddresses(manifest);
      expect(taken.vault).toEqual(manifest.vault);

      const reason = 'addresses_taken';
      await expect(deploy(manifest)).rejects.toMatchObject({
        reason,
        message: expect.stringMatching(/its governance is .*do not prepare another deployment/),
      });
      await expect(deployProofForwarder(client, manifest, TEST_RELEASE)).rejects.toMatchObject({ reason });
      await cheatCodes.mine(2);
      await expect(deploy(manifest)).rejects.toMatchObject({
        reason,
        message: expect.stringMatching(/Prepare another manifest/),
      });
      expect(await getNonce('pending')).toEqual(0);
      const failed = (await verifyRelayDeployment(client, manifest, TEST_RELEASE)).filter(
        ({ status }) => status === 'failed',
      );
      expect(failed.map(({ name }) => name)).toEqual(['governance']);
    });

    it('sees it if both transactions are in the same block', async () => {
      const manifest = await prepare();
      await cheatCodes.setAutomine(false);
      await expect(deploy(manifest, 200)).rejects.toMatchObject({ reason: 'not_included' });
      const pending = (await client.getBlock({ blockTag: 'pending', includeTransactions: true })).transactions;
      const { input, gas } = pending.find(({ from }) => isSameHex(from, client.account.address))!;
      const fee = 10n ** 11n;
      await owner.sendTransaction({
        to: manifest.factory.toString(),
        data: input.toLowerCase().replace(GOVERNANCE.toString().slice(2), 'ab'.repeat(20)) as Hex,
        gas,
        maxFeePerGas: fee,
        maxPriorityFeePerGas: fee,
      });
      const deployment = expect(deploy(manifest)).rejects.toMatchObject({ reason: 'addresses_taken' });
      await cheatCodes.mine();
      await deployment;
    });

    it('sees it if that happens just before the deployment is simulated', async () => {
      const manifest = await prepare();
      const simulate = client.simulateBlocks;
      jest.spyOn(client, 'simulateBlocks').mockImplementationOnce(async args => {
        await takeAddresses(manifest);
        return simulate(args);
      });
      await expect(deploy(manifest)).rejects.toMatchObject({ reason: 'addresses_taken' });
      expect(await getNonce('pending')).toEqual(0);
    });

    it('deploys at new addresses, and the first transaction can no longer do anything', async () => {
      const first = await prepare();
      const lost = loseNextTransaction();
      await expect(deploy(first)).rejects.toMatchObject({ reason: 'not_included' });
      await takeAddresses(first);
      await cheatCodes.mine(2);
      await expect(deploy(first)).rejects.toMatchObject({ reason: 'addresses_taken' });

      const second = await prepare();
      for (const name of ['vault', 'ledger'] as const) {
        expect(second[name].toString()).not.toEqual(first[name].toString());
      }
      expect(second.executors).not.toEqual(first.executors);
      const receipt = await client.waitForTransactionReceipt({
        hash: await client.sendRawTransaction({ serializedTransaction: lost[0] }),
      });
      expect(receipt.status).toEqual('reverted');
      expect((await deploy(second)).transaction).toBeDefined();
    });
  });

  describe('refuses', () => {
    it('to prepare a manifest that could not be read later', async () => {
      await expect(prepare({ governance: EthAddress.ZERO })).rejects.toThrow(/wrong or unknown fields: governance/);
    });

    it('a manifest for a later deployment of the factory', async () => {
      const { deploymentIndex, ...manifest } = await prepare();
      const later = deploymentIndex + 1;
      const { vault, executor } = computeRelayContractAddresses(manifest.factory, later);
      const ledgerInstance = makeLedgerInstance(vault, TEST_RELEASE.ledgerClassId);
      const ledger = await computeContractAddressFromInstance(ledgerInstance);
      const executors = [{ authorityId: 0, address: executor }];
      const changed = { ...manifest, deploymentIndex: later, vault, executors, ledger, ledgerInstance };
      await expect(deploy(changed)).rejects.toMatchObject({ reason: 'not_next' });
      expect(await getNonce('pending')).toEqual(0);
    });

    it('a manifest for other code of the contracts', async () => {
      const manifest = await prepare();
      const factoryCodeHash = keccak256('0x1234');
      const factory = computeRelayFactoryAddress('development', factoryCodeHash);
      const { vault, executor } = computeRelayContractAddresses(factory, 0);
      const ledgerInstance = makeLedgerInstance(vault, TEST_RELEASE.ledgerClassId);
      const ledger = await computeContractAddressFromInstance(ledgerInstance);
      const executors = [{ authorityId: 0, address: executor }];
      const addresses = { factoryCodeHash, factory, deploymentIndex: 0, vault, executors, ledger, ledgerInstance };
      await expect(deploy({ ...manifest, ...addresses })).rejects.toMatchObject({
        reason: 'wrong_manifest',
        message: expect.stringMatching(/same build of the L1 contracts/),
      });
    });

    it('an account without enough ETH', async () => {
      const manifest = await prepare();
      await cheatCodes.setBalance(EthAddress.fromString(client.account.address), 10n ** 9n);
      await expect(deploy(manifest)).rejects.toMatchObject({ reason: 'insufficient_funds' });
    });

    it.each([
      ['another release', { release: 'other' }],
      ['another class of the ledger', { ledgerClassId: Fr.random() }],
    ])('a manifest of %s', async (_name, change) => {
      const manifest = await prepare();
      const deployment = deployRelayContracts(client, manifest, { ...TEST_RELEASE, ...change });
      await expect(deployment).rejects.toMatchObject({ reason: 'wrong_manifest' });
      expect(await getNonce('pending')).toEqual(0);
    });

    it('a manifest for another chain', async () => {
      const manifest = { ...(await prepare()), l1ChainId: 1 };
      await expect(deploy(manifest)).rejects.toMatchObject({ reason: 'wrong_manifest' });
    });

    it('a rollup with another version, or none', async () => {
      await expect(prepare({ rollupVersion: 5 })).rejects.toMatchObject({ reason: 'wrong_rollup' });
      await expect(prepare({ rollup: GOVERNANCE })).rejects.toMatchObject({ reason: 'wrong_rollup' });
      const manifest = await prepare();
      await expect(deploy({ ...manifest, rollupVersion: 5 })).rejects.toMatchObject({ reason: 'wrong_rollup' });
    });

    it('a rollup that does not say which protocol it has', async () => {
      const protocol = { vkTreeRoot: Fr.random(), protocolContractsHash: Fr.random() };
      await expect(prepare({ protocol })).rejects.toMatchObject({ reason: 'wrong_rollup' });
    });

    it('a deployment that would fail, without sending it', async () => {
      const manifest = await prepare();
      jest.spyOn(client, 'getBlock').mockResolvedValue({ ...(await client.getBlock()), gasLimit: 1_000_000n } as never);
      await expect(deploy(manifest)).rejects.toMatchObject({ reason: 'simulation_failed' });
      expect(await getNonce('pending')).toEqual(0);
    });

    it('a proof forwarder without a vault', async () => {
      const deployment = deployProofForwarder(client, await prepare(), TEST_RELEASE);
      await expect(deployment).rejects.toMatchObject({ reason: 'not_deployed' });
    });
  });
});
