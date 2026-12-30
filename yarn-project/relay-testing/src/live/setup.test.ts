import { TestERC20Abi } from '@aztec-foundation/l1-artifacts';

import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { type Anvil, EthCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { RelayRelease } from '@aztec-labs/relay-deployment';
import { getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import { deployRelayForTests } from '@aztec-labs/relay-deployment/test';
import type { RelayManifest } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { jest } from '@jest/globals';
import { readdir } from 'fs/promises';
import type { Hex } from 'viem';
import { foundry } from 'viem/chains';

import { LiveTestError } from './errors.js';
import { type LiveFixtures, computeLiveFixtures } from './fixtures.js';
import { type LiveConfig, LiveJournal } from './journal.js';
import type { LiveSession, LiveSessionOptions } from './session.js';
import { makeLiveApps, makeTemporaryDirectory } from './test/config.js';
import { FakeL2 } from './test/fake_l2.js';

// Each restart reads the journal again, but the contract addresses depend only on its configuration.
let cached: { key: string; fixtures: LiveFixtures } | undefined;
jest.unstable_mockModule('./fixtures.js', () => ({
  computeLiveFixtures: async (config: LiveConfig) => {
    const key = jsonStringify(config);
    if (cached?.key !== key) {
      cached = { key, fixtures: await computeLiveFixtures(config) };
    }
    return cached.fixtures;
  },
}));
const { openLiveSession } = await import('./session.js');
const { assertReady, setUpLiveTest } = await import('./setup.js');

const MNEMONIC = 'test test test test test test test test test test test junk';
const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const AZTEC = 10n ** 18n;
const DEPOSITS = { round: 0, amounts: { vanilla: 5n * AZTEC, split: 7n * AZTEC } };

describe('setup of a live test', () => {
  jest.setTimeout(180_000);

  let anvil: Anvil;
  let rpcUrl: string;
  let cheatCodes: EthCheatCodes;
  let client: ExtendedViemWalletClient;
  let release: RelayRelease;
  let manifest: RelayManifest;
  let token: Hex;
  let snapshot: Hex;
  let l2: FakeL2;
  let directory: Awaited<ReturnType<typeof makeTemporaryDirectory>>;
  let options: LiveSessionOptions;

  const account = AztecAddress.fromBigIntUnsafe(77n);
  const getTokens = (owner: Hex) =>
    client.readContract({ address: token, abi: TestERC20Abi, functionName: 'balanceOf', args: [owner] });
  const makeIdentity = () => {
    const { l1ChainId, rollup, rollupVersion, ledger, vault } = manifest;
    const l1Account = EthAddress.fromString(client.account.address);
    return { l1ChainId, rollup, rollupVersion, ledger, vault, l1Account, l2Account: account };
  };
  const getNonce = () => client.getTransactionCount({ address: client.account.address });

  const run = async (deposits = DEPOSITS, overrides: Partial<LiveSessionOptions> = {}) => {
    const session = await openLiveSession({ ...options, ...overrides });
    try {
      await setUpLiveTest(session, deposits);
      return session;
    } finally {
      await session.close();
    }
  };

  beforeAll(async () => {
    const started = await startAnvil({ port: 0 });
    ({ anvil, rpcUrl } = started);
    cheatCodes = new EthCheatCodes([rpcUrl], new DateProvider());
    client = createExtendedL1Client([rpcUrl], MNEMONIC, foundry);
    const { l1ContractAddresses } = await deployAztecL1Contracts(rpcUrl, PRIVATE_KEY, foundry.id, {
      ...DefaultL1ContractsConfig,
      vkTreeRoot: Fr.random(),
      protocolContractsHash: Fr.random(),
      genesisArchiveRoot: Fr.random(),
      realVerifier: false,
    });
    const { rollupAddress: rollup, feeJuiceAddress } = l1ContractAddresses;
    release = await getRelayRelease();
    manifest = await deployRelayForTests(client, { rollup }, release);
    token = feeJuiceAddress.toString();
    // The balances are the first thing in the storage of the token.
    const slot = cheatCodes.keccak256(0n, BigInt(client.account.address));
    await cheatCodes.store(feeJuiceAddress, slot, 1000n * AZTEC);
    await cheatCodes.mineUntilFinalized(await cheatCodes.blockNumber());
    snapshot = await cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  beforeEach(async () => {
    cached = undefined;
    directory = await makeTemporaryDirectory();
    l2 = new FakeL2(manifest, account);
    options = {
      client,
      node: l2.node,
      manifest,
      directory: directory.path,
      openWallet: node => l2.openWallet(node),
      account,
      setup: {
        recipient: EthAddress.fromNumber(6),
        recovery: EthAddress.fromNumber(7),
        serverHost: 'relay.test',
        unlistedHost: 'unlisted.test',
        salt: new Fr(8),
      },
      release,
      timeoutS: 30,
      pollingIntervalS: 0.01,
      log: createLogger('relay-testing:test'),
    };
  });

  afterEach(async () => {
    await directory[Symbol.asyncDispose]();
    await cheatCodes.rpcCall('evm_revert', [snapshot]);
    snapshot = await cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  afterAll(() => anvil?.stop());

  /** Checks that everything happened once: what was deposited, what was created, and who can create more. */
  const expectSetUp = async ({ fixtures, journal }: LiveSession, deposits = DEPOSITS) => {
    const { vanilla, split } = deposits.amounts;
    expect(await getTokens(manifest.vault.toString())).toBe(vanilla + split);
    expect(l2.balances.get(fixtures.apps.vanilla.instance.address.toString())).toBe(vanilla);
    expect(l2.balances.get(fixtures.apps.split.instance.address.toString())).toBe(split);
    expect(l2.balances.get(fixtures.apps.competition.instance.address.toString())).toBeUndefined();

    const portal = fixtures.l1.portal.address.toString();
    const abi = TestERC20Abi;
    const testToken = { address: fixtures.l1.token.address.toString(), abi } as const;
    const bridged = await client.readContract({ ...testToken, functionName: 'balanceOf', args: [portal] });
    expect(bridged).toBeGreaterThan(0n);
    expect(l2.balances.get('tokens')).toBe(bridged);
    expect(l2.canMint(account)).toBe(false);
    expect(l2.canMint(fixtures.l2.bridge.instance.address)).toBe(true);
    expect(journal.operations.every(([, { included }]) => included)).toBe(true);
  };

  it('does nothing twice when it runs again', async () => {
    await expectSetUp(await run());
    const [nonce, effects] = [await getNonce(), [...l2.effects]];
    await expectSetUp(await run());
    expect(await getNonce()).toBe(nonce);
    expect(l2.effects).toEqual(effects);

    // Another round is another deposit.
    await run({ ...DEPOSITS, round: 1 });
    expect(await getTokens(manifest.vault.toString())).toBe(24n * AZTEC);
  });

  it('ends with the same state if it is stopped before and after each transaction', async () => {
    const stops = new Set<string>();
    let isStopped = false;
    const assertRunning = () => {
      if (isStopped) {
        // Nothing waits after an error of this type, as if the process was not there any more.
        throw new LiveTestError('not_included', 'The process stopped');
      }
    };
    // The first time that it gets to each place, the process sends nothing more.
    const stop = (place: string) => {
      if (!isStopped && !stops.has(place)) {
        stops.add(place);
        isStopped = true;
      }
      assertRunning();
    };
    const stoppingClient: ExtendedViemWalletClient = {
      ...client,
      // What sends hides why it failed, so the process also stops when it looks for its transaction.
      getTransactionCount: async args => {
        assertRunning();
        return await client.getTransactionCount(args);
      },
      sendRawTransaction: async args => {
        stop(`before ${args.serializedTransaction}`);
        const hash = await client.sendRawTransaction(args);
        stop(`after ${args.serializedTransaction}`);
        return hash;
      },
    };
    l2.beforeSend = hash => stop(`before ${hash}`);
    l2.afterSend = hash => stop(`after ${hash}`);

    let session: LiveSession | undefined;
    for (let restarts = 0; !session && restarts < 150; restarts++) {
      isStopped = false;
      session = await run(DEPOSITS, { client: stoppingClient }).catch(() => undefined);
    }
    expect(session).toBeDefined();
    await expectSetUp(session!);
    // It stopped twice for each transaction, and needed no other ones.
    const attempts = session!.journal.operations.flatMap(([, operation]) => operation.attempts as unknown[]);
    expect(attempts).toHaveLength(session!.journal.operations.length);
    expect(stops.size).toBe(2 * attempts.length);
  });

  it('can be read while another process uses it, without sending anything', async () => {
    await run();
    const [nonce, effects] = [await getNonce(), [...l2.effects]];
    await using _writer = await LiveJournal.open(directory.path).then(journal => ({
      [Symbol.asyncDispose]: () => Promise.resolve(journal.close()),
    }));
    const reader = await openLiveSession({ ...options, setup: undefined, isReadOnly: true });
    await assertReady(reader);
    await expect(setUpLiveTest(reader, { ...DEPOSITS, round: 1 })).rejects.toThrow('opened only to read it');
    await reader.close();
    expect(await getNonce()).toBe(nonce);
    expect(l2.effects).toEqual(effects);
    expect(await readdir(directory.path)).toContain('lock');
  });

  it('goes on if somebody else delivers the messages first', async () => {
    l2.areMessagesConsumed = true;
    await run();
    expect(l2.effects).not.toContain('credit_public');
    expect(await getTokens(manifest.vault.toString())).toBe(12n * AZTEC);
  });

  it('does not deposit more than its limit', async () => {
    await expect(run(DEPOSITS, { maxAztec: 11n * AZTEC })).rejects.toMatchObject({ reason: 'over_limit' });
    expect(await getTokens(manifest.vault.toString())).toBeLessThanOrEqual(11n * AZTEC);
  });

  it.each<[string, () => Partial<LiveSessionOptions>]>([
    ['is for real use', () => ({ manifest: { ...manifest, factoryKind: 'production' } })],
    ['is on L1 mainnet', () => ({ manifest: { ...manifest, l1ChainId: 1 } })],
    [
      'set how much ETH and how much AZTEC',
      () => ({ manifest: { ...manifest, l1ChainId: 1 }, isMainnetAllowed: true, maxEth: 1n }),
    ],
    ['The node is for rollup', () => ({ manifest: { ...manifest, rollupVersion: 9 } })],
    ['The deployment is not right', () => ({ release: { ...release, release: 'another' } })],
    ['give address', () => ({ account: AztecAddress.fromBigIntUnsafe(78n) })],
    ['is not deployed', () => (l2.initializationStatus = ContractInitializationStatus.UNINITIALIZED) && {}],
    ['has no Fee Juice', () => ((l2.feeJuice = 0n), {})],
    ['as its recipient', () => ({ setup: { ...options.setup!, recovery: EthAddress.ZERO } })],
    ['as its recipient', () => ({ setup: { ...options.setup!, recovery: manifest.vault } })],
  ])('sends nothing, and says: %s', async (message, change) => {
    const nonce = await getNonce();
    await expect(run(DEPOSITS, change())).rejects.toThrow(message);
    expect(await getNonce()).toBe(nonce);
    expect(l2.effects).toEqual([]);
    // Nothing keeps the next one from running.
    expect(await readdir(directory.path)).not.toContain('lock');
  });

  it('can be corrected after a first try with another account', async () => {
    await expect(run(DEPOSITS, { account: AztecAddress.fromBigIntUnsafe(78n) })).rejects.toThrow('give address');
    await expectSetUp(await run());
  });

  it('does not go on with a setup of another version, whose apps have other addresses', async () => {
    const journal = await LiveJournal.create(directory.path, { ...makeIdentity(), ...options.setup! });
    await journal.save(makeLiveApps());
    journal.close();
    const nonce = await getNonce();
    await expect(run()).rejects.toThrow('Use that version');
    expect(await getNonce()).toBe(nonce);
  });

  it('does not deposit for an app that has no configuration', async () => {
    const { fixtures } = await run();
    l2.uninitialized.add(fixtures.apps.split.instance.address.toString());
    const deposited = await getTokens(manifest.vault.toString());
    await expect(run({ ...DEPOSITS, round: 1 })).rejects.toThrow('split is not initialized');
    expect(await getTokens(manifest.vault.toString())).toBe(deposited);
  });

  it('does not go on with the journal of another account', async () => {
    await run();
    const other = createExtendedL1Client([rpcUrl], MNEMONIC, foundry, undefined, 1);
    await expect(run(DEPOSITS, { client: other, setup: undefined })).rejects.toThrow('another l1Account');
  });
});
