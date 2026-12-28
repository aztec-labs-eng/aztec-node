import { GENESIS_ARCHIVE_ROOT } from '@aztec-labs/constants';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { type Anvil, describeWithAnvil, startAnvil } from '@aztec-labs/ethereum/test';
import { SecretValue } from '@aztec-labs/foundation/config';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import type { EthPrivateKey } from '@aztec-labs/node-keystore';
import { getVKTreeRoot } from '@aztec-labs/noir-protocol-circuits-types/vk-tree';
import { DEFAULT_GENESIS_DATA, protocolContractsHash } from '@aztec-labs/protocol-contracts';
import { mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { type AztecNodeConfig, getConfigEnvVars } from './aztec-node/config.js';
import type { AztecNodeService } from './aztec-node/server.js';
import { createAztecNodeService } from './factory.js';

/** The first account of anvil's default mnemonic. */
const ANVIL_FUNDED_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const randomKey = () => generatePrivateKey() as EthPrivateKey;

describe('createAztecNodeService for a validator with a keystore that has no validators', () => {
  const baseConfig: AztecNodeConfig = {
    ...getConfigEnvVars(),
    l1RpcUrls: ['http://127.0.0.1:1'],
    // The node does not know a chain without an ID, so it fails on that if it does not fail before.
    l1ChainId: 0,
    disableValidator: false,
  };
  const relayer = { payee: EthAddress.random().toString(), publisher: randomKey() };
  const missingValidator = /requirement for running a validator/;
  let keyStoreDirectory: string;

  beforeEach(async () => {
    keyStoreDirectory = await mkdtemp(join(tmpdir(), 'aztec-node-keystore-test-'));
  });

  afterEach(async () => {
    await rm(keyStoreDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  const start = async (keyStore: object) => {
    await writeFile(join(keyStoreDirectory, 'keystore.json'), JSON.stringify({ schemaVersion: 1, ...keyStore }));
    return createAztecNodeService({ ...baseConfig, keyStoreDirectory });
  };

  it.each<[string, object]>([
    ['an empty list of validators', { validators: [] }],
    ['a slasher', { validators: [], slasher: randomKey() }],
    ['a funding account and a relayer', { fundingAccount: randomKey(), relayer }],
    ['a slasher and a relayer', { slasher: randomKey(), relayer }],
  ])('goes on with only %s', async (_, keyStore) => {
    // It passes the check of the keystore and fails on the next one, which needs no L1 either.
    await expect(start(keyStore)).rejects.toThrow(/chain id/);
  });

  it('does not start with only a relayer', async () => {
    await expect(start({ relayer })).rejects.toThrow(missingValidator);
  });
});

describe('createAztecNodeService with an invalid relayer configuration', () => {
  // Nothing listens at this URL, so these fail only on the configuration if they do so before reading L1.
  const baseConfig: AztecNodeConfig = {
    ...getConfigEnvVars(),
    l1RpcUrls: ['http://127.0.0.1:1'],
    l1ChainId: foundry.id,
    disableValidator: true,
    relayerEnabled: true,
    relayerVaultAddress: EthAddress.random(),
    relayerPayeeAddress: EthAddress.random(),
    relayerExecutionRoute: 'ordinary',
    relayerMinProfitWei: 0n,
  };

  it('rejects a relayer without accounts', async () => {
    await expect(createAztecNodeService(baseConfig)).rejects.toThrow(/RELAYER_PUBLISHER_PRIVATE_KEYS/);
  });

  it('rejects a relayer that shares an account with the prover', async () => {
    const keys = [new SecretValue(randomKey())];
    const config = {
      ...baseConfig,
      enableProverNode: true,
      proverPublisherPrivateKeys: keys,
      relayerPublisherPrivateKeys: keys,
    };
    await expect(createAztecNodeService(config)).rejects.toThrow(/RELAYER_PUBLISHER_PRIVATE_KEYS.*the prover/);
  });

  it('rejects a relayer without a data directory', async () => {
    const config = { ...baseConfig, relayerPublisherPrivateKeys: [new SecretValue(randomKey())] };
    await expect(createAztecNodeService(config)).rejects.toThrow(/DATA_DIRECTORY/);
  });

  it('rejects a relayer whose transactions would be public on mainnet', async () => {
    const config = {
      ...baseConfig,
      l1ChainId: 1,
      dataDirectory: '/data',
      relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
    };
    await expect(createAztecNodeService(config)).rejects.toThrow(/RELAYER_EXECUTION_ROUTE.*mainnet/);
  });

  it('does not take the accounts of the relayer for those of a validator', async () => {
    const config = {
      ...baseConfig,
      dataDirectory: '/data',
      disableValidator: false,
      relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
    };
    await expect(createAztecNodeService(config)).rejects.toThrow(/requirement for running a validator/);
  });
});

describeWithAnvil('createAztecNodeService on a node without validator or prover', () => {
  let anvil: Anvil;
  let config: AztecNodeConfig;
  let node: AztecNodeService | undefined;

  beforeAll(async () => {
    let rpcUrl: string;
    ({ anvil, rpcUrl } = await startAnvil({ port: 0 }));
    const { l1ContractAddresses, rollupVersion } = await deployAztecL1Contracts(rpcUrl, ANVIL_FUNDED_KEY, foundry.id, {
      ...DefaultL1ContractsConfig,
      vkTreeRoot: getVKTreeRoot(),
      protocolContractsHash,
      genesisArchiveRoot: new Fr(GENESIS_ARCHIVE_ROOT),
      realVerifier: false,
    });
    config = {
      ...getConfigEnvVars(),
      ...l1ContractAddresses,
      rollupVersion,
      l1RpcUrls: [rpcUrl],
      l1ChainId: foundry.id,
      disableValidator: true,
      p2pEnabled: false,
      realProofs: false,
    };
  });

  afterEach(async () => {
    await node?.stop();
    node = undefined;
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  it('has no relayer by default', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'aztec-node-relayer-test-'));
    node = await createAztecNodeService({ ...config, dataDirectory }, {}, { genesis: DEFAULT_GENESIS_DATA });
    expect(node.getRelayer()).toBeUndefined();
    const stores = await readdir(dataDirectory);
    expect(stores).toContain('archiver');
    expect(stores.filter(name => name.includes('relayer') || name.includes('attempt'))).toEqual([]);

    await node.stop();
    node = undefined;
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  it.each<Partial<AztecNodeConfig>>([
    { relayerExecutionTiming: 'l1-checkpoint' },
    { relayerExecutionTiming: 'l1-checkpoint', relayerMaxInFlightWei: 1n },
    { relayerExecutionTiming: 'mempool', relayerMaxInFlightWei: 1n },
  ])('works while its relayer reports that there is no vault, with $relayerExecutionTiming', async timing => {
    const publisher = randomKey();
    const payee = EthAddress.random();
    const relayerConfig: Partial<AztecNodeConfig> = {
      relayerEnabled: true,
      relayerExecutionRoute: 'ordinary',
      relayerMinProfitWei: 0n,
      ...timing,
      relayerVaultAddress: EthAddress.random(),
      relayerPayeeAddress: payee,
      relayerPublisherPrivateKeys: [new SecretValue(publisher)],
    };
    const dataDirectory = await mkdtemp(join(tmpdir(), 'aztec-node-relayer-test-'));
    node = await createAztecNodeService(
      { ...config, ...relayerConfig, dataDirectory },
      {},
      { genesis: DEFAULT_GENESIS_DATA },
    );

    const relayer = node.getRelayer()!;
    const status = await retryFastUntil(async () => {
      const status = await relayer.getStatus();
      return status.lastError && status;
    }, 'relayer error');
    expect(status).toMatchObject({
      state: 'misconfigured',
      lastError: { message: expect.stringContaining('RELAYER_VAULT_ADDRESS') },
      publishers: [EthAddress.fromString(privateKeyToAddress(publisher))],
      payee,
    });

    await expect(node.isReady()).resolves.toBe(true);
    await expect(node.getBlockNumber()).resolves.toBe(0);

    await node.stop();
    node = undefined;
    await expect(relayer.getStatus()).resolves.toMatchObject({ state: 'stopped' });
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });
});
