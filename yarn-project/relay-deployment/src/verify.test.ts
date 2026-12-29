import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import type { L1ContractAddresses } from '@aztec-labs/ethereum/l1-contract-addresses';
import { type Anvil, EthCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { DateProvider } from '@aztec-labs/foundation/timer';
import {
  RelayExecutorAbi,
  RelayExecutorBytecode,
  RelayRollupMockAbi,
  RelayRollupMockBytecode,
  RelayVaultAbi,
  RelayVaultBytecode,
} from '@aztec-labs/l1-contracts.js';
import { type RelayManifest, getLedgerInstance } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type ContractInstanceWithAddress,
  type NodeInfo,
  computeContractAddressFromInstance,
} from '@aztec-labs/stdlib/contract';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { type Hex, encodeDeployData, encodeFunctionData, getContractAddress } from 'viem';
import { foundry } from 'viem/chains';

import { RELEASE_CODE } from './code.js';
import { findKnownDeployment, readRelayDeployment } from './find.js';
import { deployProofForwarder } from './forwarder.js';
import { deploySubmissionGuard } from './submission-guard.js';
import { TEST_RELEASE, deployRelayForTests } from './test/index.js';
import { type VerifyRelayOptions, hasPassed, verifyRelayDeployment } from './verify.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

// Uses the real contracts of a rollup, with its registry.
describe('relay deployment check', () => {
  let anvil: Anvil;
  let cheatCodes: EthCheatCodes;
  let client: ExtendedViemWalletClient;
  let l1: L1ContractAddresses;
  let rollupVersion: number;
  const protocol = { vkTreeRoot: Fr.random(), protocolContractsHash: Fr.random() };
  /** A deployment that is right, with its forwarder and its submission guard. */
  let manifest: RelayManifest;
  /** Another deployment for the same rollup, with another governance. */
  let other: RelayManifest;
  let registry: EthAddress;
  let snapshot: Hex;

  const verify = (changes: Partial<RelayManifest> = {}, options: VerifyRelayOptions = {}) =>
    verifyRelayDeployment(client, { ...manifest, ...changes }, TEST_RELEASE, options);

  const findFailures = async (changes: Partial<RelayManifest> = {}, options: VerifyRelayOptions = {}) =>
    (await verify(changes, options)).filter(({ status }) => status === 'failed');

  const send = async (tx: { to?: Hex; data: Hex }) => {
    const receipt = await client.waitForTransactionReceipt({ hash: await client.sendTransaction(tx) });
    expect(receipt.status).toEqual('success');
    return receipt;
  };

  const deployExecutor = async (authorityId: number) => {
    const { contractAddress } = await send({
      data: encodeDeployData({
        abi: RelayExecutorAbi,
        bytecode: RelayExecutorBytecode,
        args: [manifest.rollup.toString(), manifest.ledger.toString(), manifest.vault.toString(), authorityId],
      }),
    });
    const address = EthAddress.fromString(contractAddress!);
    await send({
      to: manifest.vault.toString(),
      data: encodeFunctionData({
        abi: RelayVaultAbi,
        functionName: 'registerExecutionAuthority',
        args: [authorityId, address.toString()],
      }),
    });
    return { authorityId, address };
  };

  /** Makes the state so far the one of a final block, which is where the contracts of the deployment are read. */
  const finalize = () => cheatCodes.mine(3);

  /** Replaces the byte at `index` of the code of a contract. */
  const changeCode = async (address: EthAddress, index: number) => {
    const code = Buffer.from((await client.getCode({ address: address.toString() }))!.slice(2), 'hex');
    code[index] ^= 0xff;
    await cheatCodes.etch(address, bufferToHex(code));
    await finalize();
  };

  beforeAll(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    const deployed = await deployAztecL1Contracts(started.rpcUrl, PRIVATE_KEY, foundry.id, {
      ...DefaultL1ContractsConfig,
      ...protocol,
      genesisArchiveRoot: Fr.random(),
      realVerifier: false,
    });
    l1 = deployed.l1ContractAddresses;
    rollupVersion = deployed.rollupVersion;
    registry = l1.registryAddress;
    client = createExtendedL1Client([started.rpcUrl], PRIVATE_KEY, foundry, 20);
    const deploy = (governance?: EthAddress) =>
      deployRelayForTests(client, { rollup: l1.rollupAddress, registry, ...(governance && { governance }) });
    const deployAll = async (governance?: EthAddress) =>
      deploySubmissionGuard(
        client,
        await deployProofForwarder(client, await deploy(governance), TEST_RELEASE),
        TEST_RELEASE,
      );
    manifest = await deployAll();
    other = await deployAll(l1.governanceAddress);
    await cheatCodes.mine(2);
  });

  beforeEach(async () => {
    snapshot = await cheatCodes.rpcCall('evm_snapshot', []);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cheatCodes.rpcCall('evm_revert', [snapshot]);
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  it('accepts deployments that are right, and says what is left for a person', async () => {
    const checks = await verify();
    expect(hasPassed(checks)).toBe(true);
    expect(checks.filter(({ status }) => status === 'manual').map(({ name }) => name)).toEqual([
      'factory',
      'governance',
      'protocol',
      'registry',
      'ledger on L2',
      'AZTEC token',
      'permissions of the executor',
      'first deposit',
    ]);
    expect(await findFailures(other, { registry, protocol, isNew: true })).toEqual([]);
  });

  it('says if the governance is not the one of the network', async () => {
    const checks = await verify({}, { registry });
    expect(checks).toContainEqual({
      name: 'registry',
      status: 'manual',
      detail: `the governance of the network is ${l1.governanceAddress}, and the one of the vault ${manifest.governance}`,
    });
  });

  it('fails for another governance', async () => {
    const failures = await findFailures({ governance: other.governance });
    expect(failures.map(({ name }) => name)).toEqual(['governance']);
    expect(failures[0].detail).toMatch(/GOVERNANCE is .* and not/);
  });

  it('fails for another rollup', async () => {
    const { contractAddress } = await send({
      data: encodeDeployData({
        abi: RelayRollupMockAbi,
        bytecode: RelayRollupMockBytecode,
        args: [BigInt(rollupVersion), 1n],
      }),
    });
    const rollup = EthAddress.fromString(contractAddress!);
    await finalize();
    const failures = await findFailures({ rollup }, { registry });
    expect(failures.map(({ name }) => name)).toEqual([
      'rollup',
      'registry',
      'executor values',
      'proof forwarder values',
      'submission guard values',
    ]);
    expect(failures[0].detail).toMatch(/the rollup of the vault is .*; the Inbox of the vault is/);
    expect(failures[1].detail).toMatch(
      new RegExp(`the rollup with version ${rollupVersion} is ${l1.rollupAddress}`, 'i'),
    );
  });

  it('fails for another rollup version', async () => {
    const failures = await findFailures({ rollupVersion: rollupVersion - 1 });
    expect(failures.map(({ name }) => name)).toEqual(['rollup', 'domains', 'executor values']);
    expect(failures[0].detail).toMatch(/VERSION is/);
  });

  it('fails for a rollup with the protocol of another release', async () => {
    const change = { vkTreeRoot: Fr.random() };
    expect(await findFailures({}, { protocol: { ...protocol, ...change } })).toEqual([
      { name: 'protocol', status: 'failed', detail: expect.stringMatching(/tree of verification keys/) },
    ]);
  });

  it('fails for the contracts of another deployment of the factory', async () => {
    const failures = await findFailures({ deploymentIndex: other.deploymentIndex });
    expect(failures.map(({ name }) => name)).toEqual(['factory']);
    expect((await findFailures({ factoryKind: 'production' })).map(({ name }) => name)).toEqual(['factory']);
  });

  it('fails for a ledger that the vault does not have', async () => {
    const ledgerInstance = { ...manifest.ledgerInstance, originalContractClassId: new Fr(1) };
    const ledger = await computeContractAddressFromInstance(ledgerInstance);
    const failures = await findFailures({ ledger, ledgerInstance });
    expect(failures.map(({ name }) => name)).toEqual([
      'ledger of the vault',
      'ledger class',
      'domains',
      'executor values',
    ]);
  });

  it('fails for an instance that does not lead to the ledger', async () => {
    const failures = await findFailures({ ledgerInstance: { ...manifest.ledgerInstance, salt: Fr.ONE } });
    expect(failures.map(({ name }) => name)).toEqual(['ledger instance']);
  });

  it.each(['factory', 'vault', 'executor', 'forwarder', 'submissionGuard'] as const)(
    'fails if the code of the %s is not the same',
    async contract => {
      const address = {
        factory: manifest.factory,
        vault: manifest.vault,
        executor: manifest.executors[0].address,
        forwarder: manifest.proofForwarder!,
        submissionGuard: manifest.submissionGuard!,
      }[contract];
      const names = { forwarder: 'proof forwarder', submissionGuard: 'submission guard' };
      const name = `${contract in names ? names[contract as keyof typeof names] : contract} code`;

      // The last bytes are the metadata of the compiler, which no function uses.
      await changeCode(address, RELEASE_CODE[contract].code.length / 2 - 5);
      expect(await findFailures()).toEqual([
        { name, status: 'failed', detail: expect.stringMatching(/its code is different at byte/) },
      ]);
    },
  );

  it('fails if the code of the vault has two values for one immutable', async () => {
    const references = RELEASE_CODE.vault.immutableReferences.find(({ length }) => length > 1)!;
    await changeCode(manifest.vault, references.at(-1)!.start + 31);
    expect((await findFailures()).find(({ name }) => name === 'vault code')?.detail).toMatch(/not the same in all/);
  });

  it('fails for an executor that the manifest does not have', async () => {
    const executor = await deployExecutor(3);
    expect(await findFailures()).toEqual([
      { name: 'executors', status: 'failed', detail: expect.stringMatching(/the vault also pays executor 3/) },
    ]);
    expect(await findFailures({ executors: [...manifest.executors, executor] })).toEqual([]);
  });

  it('fails for an executor that the vault does not have', async () => {
    const executors = [...manifest.executors, { authorityId: 3, address: other.executors[0].address }];
    const failures = await findFailures({ executors });
    expect(failures.map(({ name }) => name)).toEqual(['executors', 'executor values']);
    expect(failures[0].detail).toMatch(/executor 3 is 0x0{40}/);
  });

  it('fails for a new deployment that already has another executor', async () => {
    await deployExecutor(3);
    const found = await readRelayDeployment(client, manifest.vault, TEST_RELEASE, 1n);
    expect(await findFailures(found, { isNew: true })).toEqual([
      { name: 'executors', status: 'failed', detail: expect.stringMatching(/only have executor 0/) },
    ]);
  });

  it('fails for an adapter for Oxide that is not where relayers look for it', async () => {
    const oxideAdapter = EthAddress.random();
    await cheatCodes.etch(oxideAdapter, RELEASE_CODE.oxideAdapter.code);
    expect(await findFailures({ oxideAdapter })).toEqual([
      { name: 'Oxide adapter code', status: 'failed', detail: expect.stringMatching(/relayers only use/) },
    ]);
  });

  it('fails for the forwarder of another vault', async () => {
    const failures = await findFailures({ proofForwarder: other.proofForwarder });
    expect(failures.map(({ name }) => name)).toEqual(['proof forwarder values', 'submission guard values']);
    expect(failures[0].detail).toMatch(/VAULT is/);
    expect(failures[1].detail).toMatch(/FORWARDER is/);
  });

  it('fails for the submission guard of another vault, or for one that does not exist', async () => {
    const failures = await findFailures({ submissionGuard: other.submissionGuard });
    expect(failures.map(({ name }) => name)).toEqual(['submission guard values']);
    expect(failures[0].detail).toMatch(/FORWARDER is .*; VAULT is .*; EXECUTOR is/);
    expect((await findFailures({ submissionGuard: EthAddress.random() })).map(({ name }) => name)).toEqual([
      'submission guard code',
      'submission guard values',
    ]);
  });

  it('fails for a forwarder that does not exist', async () => {
    const failures = await findFailures({ proofForwarder: EthAddress.random() });
    expect(failures.map(({ name }) => name)).toEqual([
      'proof forwarder code',
      'proof forwarder values',
      'submission guard values',
    ]);
    expect(failures[0].detail).toMatch(/there is no contract/);
  });

  it('only accepts fees once the deployment is in use', async () => {
    const { timestamp } = await client.getBlock();
    await send({
      to: manifest.vault.toString(),
      data: encodeFunctionData({
        abi: RelayVaultAbi,
        functionName: 'scheduleFeePolicy',
        args: [Number(timestamp) + 30 * 24 * 3600, 100, EthAddress.random().toString()],
      }),
    });
    expect((await findFailures({}, { isNew: true })).map(({ name }) => name)).toEqual(['fees']);
    expect((await verify()).find(({ name }) => name === 'fees')).toMatchObject({
      status: 'manual',
      detail: expect.stringMatching(/takes 100 basis points/),
    });
  });

  it('fails until the deployment is final', async () => {
    const { vault, ...recent } = await deployRelayForTests(client, { rollup: l1.rollupAddress });
    const changes = { vault, ...recent, proofForwarder: undefined, submissionGuard: undefined };
    expect((await findFailures(changes)).map(({ name }) => name)).toEqual(['finality']);
    await cheatCodes.mine(2);
    expect(await findFailures(changes)).toEqual([]);
  });

  it('does not take a deployment for final if the RPC did not find it in the final blocks', async () => {
    jest.spyOn(client, 'getContractEvents').mockResolvedValueOnce([]);
    expect(await findFailures()).toEqual([
      { name: 'finality', status: 'failed', detail: expect.stringMatching(/may be behind/) },
    ]);
  });

  it('fails for a transaction that did not deploy the contracts', async () => {
    const failures = await findFailures({ transaction: other.transaction });
    expect(failures.map(({ name }) => name)).toEqual(['transaction']);
  });

  it('fails for another release', async () => {
    expect((await findFailures({ release: '1.0.0' })).map(({ name }) => name)).toEqual(['release']);
  });

  it('does not compare anything with another chain', async () => {
    expect(await findFailures({ l1ChainId: 1 })).toEqual([
      { name: 'chain', status: 'failed', detail: expect.stringMatching(/for L1 chain 1, and the RPC for 31337/) },
    ]);
  });

  it('fails if nothing is deployed', async () => {
    await cheatCodes.etch(manifest.vault, '0x');
    await cheatCodes.etch(manifest.executors[0].address, '0x');
    await finalize();
    const names = (await findFailures()).map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(['vault code', 'executor code', 'rollup', 'executors', 'fees']));
  });

  describe('with a node', () => {
    const makeNode = (instance?: ContractInstanceWithAddress, rollupAddress = l1.rollupAddress) => ({
      getNodeInfo: () =>
        Promise.resolve({
          l1ChainId: foundry.id,
          rollupVersion,
          l1ContractAddresses: { ...l1, rollupAddress },
        } as NodeInfo),
      getContract: (address: AztecAddress) => Promise.resolve(address.equals(manifest.ledger) ? instance : undefined),
    });

    it('finds the ledger on L2', async () => {
      const checks = await verify({}, { node: makeNode(getLedgerInstance(manifest)) });
      expect(checks.find(({ name }) => name === 'ledger on L2')?.status).toEqual('passed');
    });

    it.each<[string, () => ReturnType<typeof makeNode>, RegExp]>([
      ['is not deployed', () => makeNode(), /there is no contract/],
      [
        'has another class now',
        () => makeNode({ ...getLedgerInstance(manifest), currentContractClassId: Fr.ONE }),
        /current class is/,
      ],
      [
        'is asked to a node of another rollup',
        () => makeNode(getLedgerInstance(manifest), EthAddress.random()),
        /rollup of the node is/,
      ],
    ])('fails if the ledger %s', async (_name, getNode, detail) => {
      expect(await findFailures({}, { node: getNode() })).toEqual([
        { name: 'ledger on L2', status: 'failed', detail: expect.stringMatching(detail) },
      ]);
    });
  });

  describe('from the address of the vault', () => {
    it('makes the same manifest', async () => {
      const { proofForwarder: _proofForwarder, submissionGuard: _submissionGuard, ...expected } = manifest;
      const found = await readRelayDeployment(client, manifest.vault, TEST_RELEASE, 1n);
      expect(found).toEqual({ ...expected, preparedAtBlock: expect.any(Number) });
      expect(hasPassed(await verifyRelayDeployment(client, found, TEST_RELEASE, { isManifestFromChain: true }))).toBe(
        true,
      );
    });

    it('leaves the rollup for a person, unless there is a registry', async () => {
      const getRollupCheck = async (options: VerifyRelayOptions) =>
        (await verify({}, { isManifestFromChain: true, ...options })).find(({ name }) => name === 'rollup')?.status;
      expect(await getRollupCheck({})).toEqual('manual');
      expect(await getRollupCheck({ registry })).toEqual('passed');
    });

    it('fails if the ledger is not the one of the release', async () => {
      const release = { ...TEST_RELEASE, ledgerClassId: Fr.ONE };
      const found = await readRelayDeployment(client, manifest.vault, release, 1n);
      const checks = await verifyRelayDeployment(client, found, release, { isManifestFromChain: true });
      expect(checks.filter(({ status }) => status === 'failed').map(({ name }) => name)).toEqual(['ledger instance']);
    });

    it.each<[string, () => EthAddress, bigint, RegExp]>([
      ['nothing', () => EthAddress.random(), 1n, /it has no code/],
      ['another contract', () => l1.registryAddress, 1n, /does not have the functions of a vault/],
      ['a vault from an earlier block', () => manifest.vault, 100_000n, /Did not find the deployment/],
    ])('fails for %s', async (_name, getVault, fromBlock, message) => {
      await expect(readRelayDeployment(client, getVault(), TEST_RELEASE, fromBlock)).rejects.toMatchObject({
        reason: 'not_deployed',
        message: expect.stringMatching(message),
      });
    });

    it('fails for a vault that no factory of the release deployed', async () => {
      const rollup = manifest.rollup.toString();
      const ledger = manifest.ledger.toString();
      const nonce = await client.getTransactionCount({ address: client.account.address });
      const vault = getContractAddress({ from: client.account.address, nonce: BigInt(nonce) + 1n });
      const { contractAddress: executor } = await send({
        data: encodeDeployData({
          abi: RelayExecutorAbi,
          bytecode: RelayExecutorBytecode,
          args: [rollup, ledger, vault, 0],
        }),
      });
      await send({
        data: encodeDeployData({
          abi: RelayVaultAbi,
          bytecode: RelayVaultBytecode,
          args: [rollup, ledger, manifest.governance.toString(), executor!],
        }),
      });
      await expect(readRelayDeployment(client, EthAddress.fromString(vault), TEST_RELEASE, 1n)).rejects.toMatchObject({
        reason: 'not_deployed',
        message: expect.stringMatching(/No factory of this release/),
      });
    });

    it('looks for it among the known deployments of the chain', () => {
      expect(findKnownDeployment(foundry.id, other.vault, [manifest, other])).toBe(other);
      expect(findKnownDeployment(1, other.vault, [manifest, other])).toBeUndefined();
    });
  });
});
