import { GENESIS_ARCHIVE_ROOT } from '@aztec-labs/constants';
import { createExtendedL1Client, getPublicClient } from '@aztec-labs/ethereum/client';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import {
  type Anvil,
  EthCheatCodes,
  describeWithAnvil,
  startAnvil,
  startRecordingRpcServer,
} from '@aztec-labs/ethereum/test';
import { SecretValue } from '@aztec-labs/foundation/config';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncMap } from '@aztec-labs/kv-store';
import { createStore } from '@aztec-labs/kv-store/lmdb-v2';
import type { EthPrivateKey } from '@aztec-labs/node-keystore';
import { getVKTreeRoot } from '@aztec-labs/noir-protocol-circuits-types/vk-tree';
import { DEFAULT_GENESIS_DATA, protocolContractsHash } from '@aztec-labs/protocol-contracts';
import { computeProofForwarderAddress } from '@aztec-labs/relay-deployment/forwarder-address';
import { deployRelayForTests } from '@aztec-labs/relay-deployment/test';
import type { RelayManifest } from '@aztec-labs/relay-lib';
import { makeRelayManifest } from '@aztec-labs/relay-lib/test';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { cp, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from 'viem/accounts';
import { foundry, mainnet, sepolia } from 'viem/chains';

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
    ['a slasher and a relayer', { slasher: randomKey(), relayer }],
  ])('goes on with only %s', async (_, keyStore) => {
    // It passes the check of the keystore and fails on the next one, which needs no L1 either.
    await expect(start(keyStore)).rejects.toThrow(/chain id/);
  });

  it('does not start with only a relayer, also if it has a funding account', async () => {
    await expect(start({ relayer })).rejects.toThrow(missingValidator);
    await expect(start({ relayer, fundingAccount: randomKey() })).rejects.toThrow(missingValidator);
  });
});

describe('createAztecNodeService with an invalid relayer configuration', () => {
  // Nothing listens at this URL, so these fail only on the configuration if they do so before reading L1.
  const baseConfig: AztecNodeConfig = {
    ...getConfigEnvVars(),
    l1RpcUrls: ['http://127.0.0.1:1'],
    l1ChainId: foundry.id,
    disableValidator: true,
    relayerMode: 'execute',
    relayerVaultAddress: EthAddress.random(),
    relayerPayeeAddress: EthAddress.random(),
    relayerExecutionRoute: 'public',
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

  it('rejects incomplete top-up settings for a relayer', async () => {
    const config = {
      ...baseConfig,
      dataDirectory: '/data',
      relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
      publisherFundingThreshold: 1n,
    };
    await expect(createAztecNodeService(config)).rejects.toThrow(
      /PUBLISHER_FUNDING_THRESHOLD.*PUBLISHER_FUNDING_AMOUNT/,
    );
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

  it('rejects a prover for latency tips whose keys are ignored, because it has no ID', async () => {
    const config: AztecNodeConfig = {
      ...baseConfig,
      relayerMode: 'prove',
      dataDirectory: '/data',
      enableProverNode: true,
      proverPublisherPrivateKeys: [new SecretValue(randomKey()), new SecretValue(randomKey())],
      proverNodeFastProofRoute: 'public',
      relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
      relayerPartialProofsMinProfitWei: 0n,
    };
    await expect(createAztecNodeService(config)).rejects.toThrow(/RELAYER_MODE is 'prove'.*PROVER_ID/);
    // With an ID, only L1 is missing.
    const withId = { ...config, proverId: EthAddress.random(), l1ChainId: 0 };
    await expect(createAztecNodeService(withId)).rejects.toThrow(/chain id/);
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

describe('createAztecNodeService with the default L1 builders of mainnet', () => {
  let dataDirectory: string;

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'aztec-node-builders-test-'));
  });

  afterEach(async () => {
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  /** Starts a node of mainnet that offers proofs with exits, and whose L1 RPC says that it is on the given chain. */
  const start = async (actualChainId: number, overrides: Partial<AztecNodeConfig> = {}) => {
    const l1 = await startRecordingRpcServer({ answer: () => toHex(actualChainId) });
    try {
      return await createAztecNodeService({
        ...getConfigEnvVars(),
        l1RpcUrls: [l1.url],
        l1ChainId: mainnet.id,
        dataDirectory,
        disableValidator: true,
        enableProverNode: true,
        proverPublisherPrivateKeys: [new SecretValue(randomKey())],
        relayerMode: 'execute',
        relayerProofBundlesEnabled: true,
        relayerPayeeAddress: EthAddress.random(),
        relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
        relayerExecutionRoute: 'protect',
        relayerPrivateRpcUrl: new SecretValue('https://private.example'),
        relayerMinProfitWei: 0n,
        ...overrides,
      });
    } finally {
      await l1.close();
    }
  };

  it('does not start if L1 is another chain, and creates no keys for them', async () => {
    await expect(start(sepolia.id)).rejects.toThrow(/L1_CHAIN_ID is 1.*chain 11155111/);
    const onlyExecutions: Partial<AztecNodeConfig> = {
      relayerProofBundlesEnabled: false,
      relayerExecutionRoute: 'builders',
      relayerPrivateRpcUrl: undefined,
    };
    await expect(start(sepolia.id, onlyExecutions)).rejects.toThrow(/L1_CHAIN_ID is 1.*chain 11155111/);
    await expect(readdir(dataDirectory)).resolves.toEqual([]);
  });

  it('does not start if the proofs without exits need builders, since the default ones cannot have them', async () => {
    await expect(start(mainnet.id, { proverNodeProofRoute: 'builders' })).rejects.toThrow(
      /PROVER_NODE_PROOF_ROUTE.*L1_BUILDER_IDS/,
    );
  });
});

describe('settings of createAztecNodeService for each combination of roles', () => {
  const baseConfig: AztecNodeConfig = {
    ...getConfigEnvVars(),
    l1RpcUrls: ['http://127.0.0.1:1'],
    // The node does not know a chain without an ID. It checks that right after the settings, and before it reads L1.
    l1ChainId: 0,
    dataDirectory: '/data',
    disableValidator: true,
  };
  const validatorConfig: Partial<AztecNodeConfig> = {
    disableValidator: false,
    validatorPrivateKeys: new SecretValue([randomKey()]),
    sequencerPublisherPrivateKeys: [new SecretValue(randomKey())],
  };
  const proverConfig: Partial<AztecNodeConfig> = {
    enableProverNode: true,
    proverPublisherPrivateKeys: [new SecretValue(randomKey())],
  };
  const relayerConfig: Partial<AztecNodeConfig> = {
    relayerMode: 'execute',
    relayerVaultAddress: EthAddress.random(),
    relayerPayeeAddress: EthAddress.random(),
    relayerExecutionRoute: 'public',
    relayerMinProfitWei: 0n,
    relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
  };
  const sameBlock: Partial<AztecNodeConfig> = {
    proverNodeSameBlockPublish: 'on',
    proverNodeEarlyBlockProving: true,
    proverNodeFastProofRoute: 'builders',
    l1Builders: [
      {
        id: 'A',
        url: new SecretValue('https://builder.example'),
        authKey: new SecretValue(randomKey()),
        uses: ['proof', 'joint', 'proposal'],
        droppingTxHashes: true,
        blobs: true,
      },
    ],
  };
  /** A relayer that also asks for proofs that latency tips pay for, which needs two accounts of the prover. */
  const provingRelayerConfig: Partial<AztecNodeConfig> = {
    ...relayerConfig,
    relayerMode: 'both',
    proverNodeFastProofRoute: 'public',
    proverId: EthAddress.random(),
    proverPublisherPrivateKeys: [new SecretValue(randomKey()), new SecretValue(randomKey())],
  };
  const accepted = /chain id/;
  const needsEarlyProving = /PROVER_NODE_EARLY_BLOCK_PROVING/;
  const needsProver = /RELAYER_PROOF_BUNDLES_ENABLED/;

  it.each<{ roles: string; config: Partial<AztecNodeConfig>; withoutEarly: RegExp; bundles: RegExp }>([
    { roles: 'no role', config: {}, withoutEarly: accepted, bundles: accepted },
    { roles: 'a validator', config: validatorConfig, withoutEarly: accepted, bundles: accepted },
    // Without a relayer that asks for them, there are no proofs for the block of a proposal.
    { roles: 'a prover', config: proverConfig, withoutEarly: accepted, bundles: accepted },
    { roles: 'a relayer', config: relayerConfig, withoutEarly: accepted, bundles: needsProver },
    {
      roles: 'a validator and a prover',
      config: { ...validatorConfig, ...proverConfig },
      withoutEarly: accepted,
      bundles: accepted,
    },
    {
      roles: 'a validator and a relayer',
      config: { ...validatorConfig, ...relayerConfig },
      withoutEarly: accepted,
      bundles: needsProver,
    },
    {
      roles: 'a prover and a relayer',
      config: { ...proverConfig, ...relayerConfig },
      withoutEarly: accepted,
      bundles: accepted,
    },
    {
      roles: 'a prover and a relayer that asks for proofs',
      config: { ...proverConfig, ...provingRelayerConfig },
      withoutEarly: needsEarlyProving,
      bundles: accepted,
    },
    {
      roles: 'all of them',
      config: { ...validatorConfig, ...proverConfig, ...provingRelayerConfig },
      withoutEarly: needsEarlyProving,
      bundles: accepted,
    },
  ])('are checked for $roles', async ({ config, withoutEarly, bundles }) => {
    const start = (overrides: Partial<AztecNodeConfig>) =>
      createAztecNodeService({ ...baseConfig, ...config, ...overrides });
    await expect(start({})).rejects.toThrow(accepted);
    await expect(start(sameBlock)).rejects.toThrow(accepted);
    await expect(start({ ...sameBlock, proverNodeEarlyBlockProving: false })).rejects.toThrow(withoutEarly);
    await expect(start({ ...sameBlock, relayerProofBundlesEnabled: true })).rejects.toThrow(bundles);
  });
});

describeWithAnvil('createAztecNodeService on a node without validator', () => {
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

    // Apps can ask any node what the price of a relay request depends on.
    const client = getPublicClient({ l1RpcUrls: config.l1RpcUrls, l1ChainId: foundry.id });
    const {
      l1Block,
      baseFee,
      priorityFee,
      settlementPriorityFee,
      priorityFeeSettings,
      historicalBaseFee,
      ethPerFeeAsset,
    } = await node.getSuggestedRelayPrices();
    const block = await client.getBlock({ blockHash: l1Block.hash });
    expect(l1Block).toEqual({ number: block.number, hash: block.hash, timestamp: block.timestamp });
    expect(baseFee).toBe(block.baseFeePerGas);
    expect(priorityFee).toBeGreaterThanOrEqual(settlementPriorityFee);
    expect(priorityFeeSettings).toEqual({ percentile: 25, blockCount: 8 });
    expect(historicalBaseFee).toBeGreaterThan(0n);
    const rollup = new RollupContract(client, config.rollupAddress.toString());
    expect(ethPerFeeAsset).toBe(await rollup.getEthPerFeeAsset({ blockHash: l1Block.hash }));

    await node.stop();
    node = undefined;
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  it.each<[string, Partial<AztecNodeConfig>]>([
    ['the default timing', {}],
    ['executions from the mempool', { relayerExecutionTiming: 'mempool' }],
    [
      'executions from the mempool for one app',
      { relayerExecutionTimingByApp: [{ app: AztecAddress.fromNumberUnsafe(5), timing: 'mempool' }] },
    ],
  ])('works while its relayer reports that there is no vault, with %s', async (_, timing) => {
    const publisher = randomKey();
    const payee = EthAddress.random();
    const relayerConfig: Partial<AztecNodeConfig> = {
      relayerMode: 'execute',
      relayerExecutionRoute: 'public',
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

  it('reads the history of the L1 base fee once for its relayer and for whoever asks for prices', async () => {
    const deployer = createExtendedL1Client(config.l1RpcUrls, privateKeyToAccount(ANVIL_FUNDED_KEY), foundry);
    const { vault } = await deployRelayForTests(deployer, { rollup: config.rollupAddress });
    const dataDirectory = await mkdtemp(join(tmpdir(), 'aztec-node-relayer-test-'));
    const l1 = await startRecordingRpcServer({ forwardTo: config.l1RpcUrls[0] });
    try {
      node = await createAztecNodeService(
        {
          ...config,
          l1RpcUrls: [l1.url],
          dataDirectory,
          relayerMode: 'execute',
          relayerExecutionRoute: 'public',
          relayerMinProfitWei: 0n,
          relayerVaultAddress: vault,
          relayerPayeeAddress: EthAddress.random(),
          relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
        },
        {},
        { genesis: DEFAULT_GENESIS_DATA },
      );
      // The ones for the priority fee ask for a percentile of the rewards.
      const getReads = () =>
        l1.requests.filter(({ method, params }) => method === 'eth_feeHistory' && String(params[2]) === '');
      await retryFastUntil(() => getReads().length > 0, 'the relayer to read the history');
      const { historicalBaseFee } = await node.getSuggestedRelayPrices();
      expect(historicalBaseFee).toBeGreaterThan(0n);
      expect(getReads()).toHaveLength(1);
    } finally {
      await node?.stop();
      node = undefined;
      await l1.close();
      await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  describe('with stores of what it signed before', () => {
    const relayerRole: Partial<AztecNodeConfig> = {
      relayerMode: 'execute',
      relayerExecutionRoute: 'public',
      relayerMinProfitWei: 0n,
      relayerVaultAddress: EthAddress.random(),
      relayerPayeeAddress: EthAddress.random(),
      relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
    };
    // Its private route is off, so only what an earlier run left makes it look at its journals.
    const proverRole: Partial<AztecNodeConfig> = {
      enableProverNode: true,
      proverAgentCount: 0,
      proverPublisherPrivateKeys: [new SecretValue(randomKey())],
    };
    const privateRoute: Partial<AztecNodeConfig> = {
      proverNodeProofRoute: 'protect',
      proverNodePrivateRpcUrl: new SecretValue('http://127.0.0.1:1'),
    };

    /** The data that a node with both roles leaves after its first start. */
    let savedDirectory: string;
    let dataDirectory: string;

    const start = async (roles: Partial<AztecNodeConfig>, directory = dataDirectory) => {
      const nodeConfig = { ...config, ...roles, dataDirectory: directory };
      node = await createAztecNodeService(nodeConfig, {}, { genesis: DEFAULT_GENESIS_DATA });
    };

    const stop = async () => {
      await node?.stop();
      node = undefined;
    };

    beforeAll(async () => {
      savedDirectory = await mkdtemp(join(tmpdir(), 'aztec-node-signed-test-'));
      await start({ ...relayerRole, ...proverRole, ...privateRoute }, savedDirectory);
      await stop();
    });

    beforeEach(async () => {
      dataDirectory = await mkdtemp(join(tmpdir(), 'aztec-node-signed-test-'));
      await cp(savedDirectory, dataDirectory, { recursive: true });
    });

    afterEach(async () => {
      await stop();
      await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
    });

    afterAll(async () => {
      await rm(savedDirectory, { recursive: true, force: true, maxRetries: 3 });
    });

    /**
     * Returns the stores of both roles that the process has open, or none if the system does not say. Others, such as the
     * one of the archiver, stay open after any stop of a node.
     */
    const getOpenStores = async () => {
      const descriptors = await readdir('/proc/self/fd').catch(() => []);
      const files = await Promise.all(descriptors.map(fd => readlink(join('/proc/self/fd', fd)).catch(() => '')));
      return files.filter(file =>
        /(relayer-[^/]*|l1-attempt-journal|l1-bundle-journal|private-proof-attempts)\/[^/]*$/.test(file),
      );
    };

    /** The map is unset if bad records do not keep the node from starting. */
    type Store = { name: string; map?: string; role: Partial<AztecNodeConfig> };

    const stores: Store[] = [
      { name: 'l1-attempt-journal', map: 'l1_attempts', role: relayerRole },
      { name: 'relayer-exposure', map: 'reservations', role: relayerRole },
      { name: 'relayer-requests', role: relayerRole },
      { name: 'private-proof-attempts', map: 'private_proof_attempts', role: proverRole },
      { name: 'l1-bundle-journal', map: 'l1_bundles', role: proverRole },
    ];

    const getVersion = async (path: string) => JSON.parse(await readFile(join(path, 'db_version'), 'utf-8'));

    /** Ways to break a store. Each returns how to repair it. */
    const failures: Record<string, (path: string, store: Store) => Promise<() => Promise<unknown>>> = {
      // Anybody gets this error, and root would not get one about permissions.
      'cannot be reached': async path => {
        await rename(path, `${path}-real`);
        await symlink(path, path);
        return async () => {
          await rm(path);
          await rename(`${path}-real`, path);
        };
      },
      'has a version file that cannot be read': async path => {
        const file = join(path, 'db_version');
        await rename(file, `${file}-real`);
        await mkdir(file);
        return async () => {
          await rm(file, { recursive: true });
          await rename(`${file}-real`, file);
        };
      },
      'has lost its database': async path => {
        const file = join(path, 'data.mdb');
        await rename(file, `${file}-real`);
        return () => rename(`${file}-real`, file);
      },
      'has the schema of a later version': async path => {
        const version = await getVersion(path);
        const file = join(path, 'db_version');
        await writeFile(file, JSON.stringify({ ...version, schemaVersion: version.schemaVersion + 1 }));
        return () => writeFile(file, JSON.stringify(version));
      },
      'has a record that cannot be read': async (path, { name, map }) => {
        const { schemaVersion } = await getVersion(path);
        const edit = async (change: (records: AztecAsyncMap<string, string>) => Promise<unknown>) => {
          const store = await createStore(name, schemaVersion, { dataDirectory, dataStoreMapSizeKb: 1024 });
          await change(store.openMap<string, string>(map!));
          await store.close();
        };
        await edit(records => records.set('0x01', '{"nonce":7}'));
        return () => edit(records => records.delete('0x01'));
      },
    };

    describe.each(stores)('when $name', store => {
      const possible = Object.keys(failures).filter(failure => store.map || !failure.includes('record'));

      it.each(possible)('%s, does not start until it is repaired', async failure => {
        const path = join(dataDirectory, store.name);
        const repair = await failures[failure](path, store);
        const readData = () => readFile(join(path, 'data.mdb')).catch(() => undefined);
        const data = await readData();

        const starting = start(store.role);
        await expect(starting).rejects.toThrow(`${path} cannot be read`);
        await expect(starting).rejects.toThrow(/Do not delete it/);
        await expect(getOpenStores()).resolves.toEqual([]);
        await expect(readData()).resolves.toEqual(data);

        await repair();
        await start(store.role);
        await expect(node!.isReady()).resolves.toBe(true);
        await expect(getOpenStores()).resolves.not.toEqual([]);
        await stop();
        await expect(getOpenStores()).resolves.toEqual([]);
      });

      it('cannot be read, starts without the role that uses it', async () => {
        await failures['cannot be reached'](join(dataDirectory, store.name), store);
        await start({});
        await expect(node!.isReady()).resolves.toBe(true);
      });
    });

    it('starts with its relayer if the accounting of the relayer cannot be read', async () => {
      const path = join(dataDirectory, 'relayer-accounting');
      await symlink(path, path);
      await start(relayerRole);
      await expect(node!.isReady()).resolves.toBe(true);
      expect(node!.getRelayer()).toBeDefined();
    });

    it('keeps a key for the private endpoint of a prover without a relayer', async () => {
      const keyFile = join(dataDirectory, 'relayer-private-rpc-key');
      await rm(keyFile);
      await start(proverRole);
      await stop();
      await expect(readdir(dataDirectory)).resolves.not.toContain('relayer-private-rpc-key');
      await start({ ...proverRole, ...privateRoute });
      await stop();
      const key = await readFile(keyFile, 'utf-8');
      await start({ ...proverRole, ...privateRoute });
      await expect(readFile(keyFile, 'utf-8')).resolves.toEqual(key);
    });

    it('sends nothing to L1 before it reads what its prover signed', async () => {
      const publisher = randomKey();
      const keyStoreDirectory = join(dataDirectory, 'keystore');
      await mkdir(keyStoreDirectory);
      const keyStore = {
        schemaVersion: 1,
        fundingAccount: ANVIL_FUNDED_KEY,
        prover: { id: EthAddress.random().toString(), publisher: [publisher] },
      };
      await writeFile(join(keyStoreDirectory, 'keystore.json'), JSON.stringify(keyStore));
      const roles = {
        enableProverNode: true,
        proverAgentCount: 0,
        keyStoreDirectory,
        publisherFundingThreshold: 1n,
        publisherFundingAmount: 7n,
      };
      const client = getPublicClient({ l1RpcUrls: config.l1RpcUrls, l1ChainId: foundry.id });
      const getBalance = () => client.getBalance({ address: privateKeyToAddress(publisher) });

      const store = stores.find(({ name }) => name === 'private-proof-attempts')!;
      const repair = await failures['cannot be reached'](join(dataDirectory, store.name), store);
      await expect(start(roles)).rejects.toThrow(/cannot be read/);
      await expect(getBalance()).resolves.toEqual(0n);

      await repair();
      await start(roles);
      await retryFastUntil(async () => (await getBalance()) === 7n, 'funding');
    });
  });

  it.each([
    { payer: 'shared', mode: 'execute', expected: [7n, 7n], charged: [true, false] },
    { payer: 'separate', mode: 'execute', expected: [7n, 7n], charged: [true, true] },
    { payer: 'none', mode: 'execute', expected: [7n, 0n], charged: [true, false] },
    { payer: 'separate', mode: 'off', expected: [7n, 0n], charged: [true, false] },
  ] as const)(
    'charges only each publisher’s own funder ($payer, mode=$mode)',
    async ({ payer, mode, expected, charged }) => {
      const dataDirectory = await mkdtemp(join(tmpdir(), 'aztec-node-funding-test-'));
      const keyStoreDirectory = join(dataDirectory, 'keystore');
      await mkdir(keyStoreDirectory);
      const deployer = createExtendedL1Client(config.l1RpcUrls, privateKeyToAccount(ANVIL_FUNDED_KEY), foundry);
      // The relayer only starts to use its accounts once it finds its vault on L1.
      const { vault } = await deployRelayForTests(deployer, { rollup: config.rollupAddress });
      const publishers = [randomKey(), randomKey()];
      const payee = EthAddress.random().toString();
      const proverFunder = randomKey();
      const relayFunder = randomKey();
      const payers = [proverFunder, relayFunder].map(key => privateKeyToAddress(key));
      const cheats = new EthCheatCodes(config.l1RpcUrls, new DateProvider());
      for (const address of payers) {
        await cheats.setBalance(address, 10n ** 18n);
      }
      const files = {
        'prover.json': { fundingAccount: proverFunder, prover: { id: payee, publisher: [publishers[0]] } },
        'relayer.json': {
          fundingAccount: payer === 'shared' ? proverFunder : payer === 'separate' ? relayFunder : undefined,
          relayer: { payee, publisher: [publishers[1]] },
        },
      };
      for (const [name, keyStore] of Object.entries(files)) {
        await writeFile(join(keyStoreDirectory, name), JSON.stringify({ schemaVersion: 1, ...keyStore }));
      }
      node = await createAztecNodeService(
        {
          ...config,
          dataDirectory,
          keyStoreDirectory,
          enableProverNode: true,
          proverAgentCount: 0,
          relayerMode: mode,
          relayerExecutionRoute: 'public',
          relayerMinProfitWei: 0n,
          relayerVaultAddress: vault,
          publisherFundingThreshold: 1n,
          publisherFundingAmount: 7n,
        },
        {},
        { genesis: DEFAULT_GENESIS_DATA },
      );

      const client = getPublicClient({ l1RpcUrls: config.l1RpcUrls, l1ChainId: foundry.id });
      const getBalances = () =>
        Promise.all(publishers.map(key => client.getBalance({ address: privateKeyToAddress(key) })));
      await retryFastUntil(
        async () => (await getBalances()).every((balance, i) => balance === expected[i]),
        'the top-ups',
        60,
      );
      await node.stop();
      node = undefined;
      await expect(getBalances()).resolves.toEqual(expected);
      const balances = await Promise.all(payers.map(address => client.getBalance({ address })));
      expect(balances.map(balance => balance < 10n ** 18n)).toEqual(charged);
      await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
    },
  );

  describe('with a default vault for its rollup', () => {
    let dataDirectory: string;
    let defaultRelayDeployments: RelayManifest[];

    beforeEach(async () => {
      dataDirectory = await mkdtemp(join(tmpdir(), 'aztec-node-relayer-test-'));
      const rollup = { l1ChainId: foundry.id, rollup: config.rollupAddress, rollupVersion: config.rollupVersion };
      defaultRelayDeployments = [await makeRelayManifest(rollup)];
    });

    afterEach(async () => {
      await node?.stop();
      node = undefined;
      await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
    });

    const relayer = () => ({
      relayerMode: 'execute' as const,
      relayerExecutionRoute: 'public' as const,
      relayerMinProfitWei: 0n,
      relayerPayeeAddress: EthAddress.random(),
      relayerPublisherPrivateKeys: [new SecretValue(randomKey())],
    });

    /** Starts a node, and returns the addresses whose code it reads until it reads one of those given. */
    const start = async (overrides: Partial<AztecNodeConfig>, deployments: RelayManifest[], until: EthAddress[]) => {
      const l1 = await startRecordingRpcServer({ forwardTo: config.l1RpcUrls[0] });
      try {
        node = await createAztecNodeService(
          { ...config, l1RpcUrls: [l1.url], dataDirectory, ...overrides },
          { defaultRelayDeployments: deployments },
          { genesis: DEFAULT_GENESIS_DATA },
        );
        const getRead = () =>
          l1.requests.filter(({ method }) => method === 'eth_getCode').map(({ params }) => String(params[0]));
        await retryFastUntil(() => until.every(address => getRead().includes(address.toString())), 'the contracts');
        const status = await node.getRelayer()?.getStatus();
        await node.stop();
        node = undefined;
        return { read: getRead(), status };
      } finally {
        await l1.close();
      }
    };

    const prover = () => ({ enableProverNode: true, proverPublisherPrivateKeys: [new SecretValue(randomKey())] });

    it('uses it for the relayer and for the proofs of the prover next to it', async () => {
      const { vault } = defaultRelayDeployments[0];
      const contracts = [vault, computeProofForwarderAddress(vault)];
      const { status } = await start({ ...relayer(), ...prover() }, defaultRelayDeployments, contracts);
      expect(status!.vault).toEqual({ address: vault, source: 'default' });
    });

    it('uses the vault that the operator set for both instead', async () => {
      const vault = EthAddress.random();
      const contracts = [vault, computeProofForwarderAddress(vault)];
      const settings = { ...relayer(), ...prover(), relayerVaultAddress: vault };
      const { status, read } = await start(settings, defaultRelayDeployments, contracts);
      expect(status!.vault).toEqual({ address: vault, source: 'setting' });
      const other = defaultRelayDeployments[0].vault;
      expect(read).not.toContain(other.toString());
      expect(read).not.toContain(computeProofForwarderAddress(other).toString());
    });

    it('does not turn on a relayer, nor gives a vault to a prover without one', async () => {
      const { vault } = defaultRelayDeployments[0];
      const { status, read } = await start(prover(), defaultRelayDeployments, []);
      expect(status).toBeUndefined();
      expect(read).not.toContain(computeProofForwarderAddress(vault).toString());
    });

    it('does not start with a relayer if the default is for another rollup and the operator set none', async () => {
      const others = [await makeRelayManifest({ ...defaultRelayDeployments[0], rollup: EthAddress.random() })];
      for (const deployments of [others, []]) {
        await expect(start(relayer(), deployments, [])).rejects.toThrow(/set RELAYER_VAULT_ADDRESS/);
      }
    });
  });
});
