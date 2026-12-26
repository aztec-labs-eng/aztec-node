import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { type Anvil, EthCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { RelayRollupMockAbi, RelayRollupMockBytecode, RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import { type RelayManifest, parseRelayManifest, serializeRelayManifest } from '@aztec-labs/relay-lib';
import { computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { jest } from '@jest/globals';
import { type Hex, encodeDeployData, keccak256 } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { isSameHex } from './bindings.js';
import { RELEASE_CODE } from './code.js';
import { deployRelayContracts } from './deploy.js';
import { computeProofForwarderAddress, deployProofForwarder } from './forwarder.js';
import { type RelayDeploymentTarget, prepareRelayDeployment } from './prepare.js';
import { TEST_RELEASE } from './test/index.js';
import { hasPassed, verifyRelayDeployment } from './verify.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ROLLUP_VERSION = 6;
const GOVERNANCE = EthAddress.fromNumber(0x90f);

describe.each(['osaka', 'amsterdam'])('relay deployment with the rules of %s', hardfork => {
  let anvil: Anvil;
  let rpcUrl: string;
  let cheatCodes: EthCheatCodes;
  /** Client of an account that only deploys the mocks. */
  let owner: ExtendedViemWalletClient;
  let rollup: EthAddress;

  /** A new account for each test, as each deployment should have. */
  let client: ExtendedViemWalletClient;
  let account: EthAddress;
  let target: RelayDeploymentTarget;

  const createClient = (key: Hex) => createExtendedL1Client([rpcUrl], key, foundry, 20);

  const prepare = (overrides: Partial<RelayDeploymentTarget> = {}) =>
    prepareRelayDeployment(client, { ...target, ...overrides }, TEST_RELEASE);

  const deploy = (manifest: RelayManifest, timeoutMs = 10_000) =>
    deployRelayContracts(client, manifest, TEST_RELEASE, { timeoutMs });

  const getNonce = (blockTag: 'latest' | 'pending' = 'latest') =>
    client.getTransactionCount({ address: client.account.address, blockTag });

  const spendNonce = async () => {
    const hash = await client.sendTransaction({ to: client.account.address });
    await client.waitForTransactionReceipt({ hash });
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
    account = EthAddress.fromString(client.account.address);
    await cheatCodes.setBalance(account, 10n ** 20n);
    target = { account, rollup, rollupVersion: ROLLUP_VERSION, governance: GOVERNANCE };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cheatCodes.setAutomine(true);
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  it('deploys what the manifest says, at a nonce other than zero too', async () => {
    await spendNonce();
    const prepared = await prepare();
    const deployed = await deploy(prepared);
    expect(deployed).toEqual({ ...prepared, transaction: expect.anything() });
    await cheatCodes.mine(2);
    const checks = await verifyRelayDeployment(client, deployed, TEST_RELEASE, { isNew: true });
    expect(checks.filter(({ status }) => status === 'failed')).toEqual([]);
    expect(hasPassed(checks)).toBe(true);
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
      const send = jest.spyOn(client, 'sendRawTransaction');
      await expect(deploy(manifest, 200)).rejects.toMatchObject({ reason: 'not_included' });
      expect(await getNonce('pending')).toEqual(manifest.nonce + 1);

      const deployment = deploy(manifest);
      await cheatCodes.mine();
      expect((await deployment).transaction).toBeDefined();
      expect(send).not.toHaveBeenCalled();
      expect(await getNonce('pending')).toEqual(manifest.nonce + 1);
    });

    it('goes on if the RPC takes the transaction but does not answer', async () => {
      const manifest = await prepare();
      const send = client.sendRawTransaction;
      jest.spyOn(client, 'sendRawTransaction').mockImplementationOnce(async args => {
        await send(args);
        throw new Error('No answer');
      });
      expect((await deploy(manifest)).transaction).toBeDefined();
      expect(await getNonce()).toEqual(manifest.nonce + 1);
    });

    it('sends it if the RPC did not take it', async () => {
      const manifest = await prepare();
      jest.spyOn(client, 'sendRawTransaction').mockRejectedValueOnce(new Error('No answer from https://rpc/key'));
      const error = await deploy(manifest).catch(err => err);
      expect(error).toMatchObject({ reason: 'not_included', message: expect.stringMatching(/No answer from \[url\]/) });
      expect((await deploy(manifest)).transaction).toBeDefined();
    });

    it.each(['before', 'after'])('finds the contracts if it stopped %s saving the transaction', async when => {
      const prepared = await prepare();
      const deployed = await deploy(prepared);
      expect(await deploy(when === 'before' ? prepared : deployed)).toEqual(deployed);
      expect(await getNonce()).toEqual(prepared.nonce + 1);
    });

    it('does not take a deployment for lost if the RPC gives the code of an older block than the nonce', async () => {
      const manifest = await prepare();
      const { transaction } = await deploy(manifest);
      const getCode = client.getCode.bind(client);
      jest
        .spyOn(client, 'getCode')
        .mockImplementation(args => (args.blockNumber === undefined ? getCode(args) : Promise.resolve(undefined)));
      expect((await deploy(manifest)).transaction).toEqual(transaction);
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
      await cheatCodes.setAutomine(false);
      const deployment = deployProofForwarder(client, manifest, TEST_RELEASE, { timeoutMs: 5_000 });
      await retryUntil(async () => (await getNonce('pending')) === manifest.nonce + 2, 'forwarder sent', 5, 0.02);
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

  describe('refuses', () => {
    it('to prepare a manifest that could not be read later', async () => {
      await expect(prepare({ governance: EthAddress.ZERO })).rejects.toThrow(/wrong or unknown fields: governance/);
    });

    it('an account with code', async () => {
      const manifest = await prepare();
      // As an EIP-7702 delegation leaves it.
      await cheatCodes.etch(account, `0xef0100${'11'.repeat(20)}`);
      const expected = { reason: 'unusable_account', message: expect.stringMatching(/has code/) };
      await expect(prepare()).rejects.toMatchObject(expected);
      await expect(deploy(manifest)).rejects.toMatchObject(expected);
    });

    it('an account with a pending transaction', async () => {
      await cheatCodes.setAutomine(false);
      await client.sendTransaction({ to: client.account.address });
      await expect(prepare()).rejects.toMatchObject({
        reason: 'unusable_account',
        message: expect.stringMatching(/not included yet/),
      });
    });

    it('a nonce that was used for something else, and only gives it up once that is final', async () => {
      const manifest = await prepare();
      await spendNonce();
      await expect(deploy(manifest)).rejects.toMatchObject({
        reason: 'nonce_used',
        message: expect.stringMatching(/do not prepare another deployment/),
      });
      await cheatCodes.mine(2);
      await expect(deploy(manifest)).rejects.toMatchObject({
        reason: 'nonce_used',
        message: expect.stringMatching(/Prepare another one/),
      });
      expect(await getNonce()).toEqual(manifest.nonce + 1);
    });

    it('a manifest for a later nonce', async () => {
      await spendNonce();
      const manifest = await prepare();
      await cheatCodes.rpcCall('anvil_setNonce', [account.toString(), '0x0']);
      await expect(deploy(manifest)).rejects.toMatchObject({ reason: 'unusable_account' });
    });

    it('an account without enough ETH', async () => {
      const manifest = await prepare();
      await cheatCodes.setBalance(account, 10n ** 9n);
      await expect(deploy(manifest)).rejects.toMatchObject({
        reason: 'unusable_account',
        message: expect.stringMatching(/ETH/),
      });
    });

    it('the key of another account', async () => {
      const manifest = await prepare();
      await expect(deployRelayContracts(owner, manifest, TEST_RELEASE)).rejects.toMatchObject({
        reason: 'wrong_manifest',
        message: expect.stringMatching(/is for account/),
      });
    });

    it.each([
      ['another release', { release: 'other' }],
      ['another class of the ledger', { ledgerClassId: Fr.random() }],
    ])('a manifest of %s', async (_name, change) => {
      const manifest = await prepare();
      const deployment = deployRelayContracts(client, manifest, { ...TEST_RELEASE, ...change });
      await expect(deployment).rejects.toMatchObject({ reason: 'wrong_manifest' });
      expect(await getNonce('pending')).toEqual(manifest.nonce);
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

    it('a deployment that would fail, without using the nonce', async () => {
      const manifest = await prepare();
      jest.spyOn(client, 'getBlock').mockResolvedValue({ ...(await client.getBlock()), gasLimit: 1_000_000n } as never);
      await expect(deploy(manifest)).rejects.toMatchObject({ reason: 'simulation_failed' });
      expect(await getNonce('pending')).toEqual(manifest.nonce);
    });

    it('a proof forwarder without a vault', async () => {
      const deployment = deployProofForwarder(client, await prepare(), TEST_RELEASE);
      await expect(deployment).rejects.toMatchObject({ reason: 'not_deployed' });
    });
  });
});
