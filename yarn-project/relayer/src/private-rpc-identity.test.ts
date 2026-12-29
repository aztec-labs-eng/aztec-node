import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { PROTECT_ENDPOINT_ID } from '@aztec-labs/ethereum/private-bundles';
import { FakePrivateEndpoint, type RefundDelegationBehavior, recoverEndpointSigner } from '@aztec-labs/ethereum/test';
import { times } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { DateProvider, Timer } from '@aztec-labs/foundation/timer';
import type { EthPrivateKey } from '@aztec-labs/node-keystore/types';
import { jest } from '@jest/globals';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, keccak256 } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { RelayerConfigError } from './errors.js';
import {
  IDENTITY_KEY_FILE,
  PrivateRpcIdentity,
  type PrivateRpcIdentityConfig,
  getInactiveIdentitySettings,
  resolvePrivateRpcIdentityConfig,
} from './private-rpc-identity.js';
import { createProtectRelayTransport } from './relay-transport.js';

describe('PrivateRpcIdentity', () => {
  const payee = EthAddress.random();
  const log = createLogger('relayer:test:private-rpc-identity');
  const logged = (['error', 'warn', 'info', 'verbose', 'debug', 'trace'] as const).map(level => jest.spyOn(log, level));

  let endpoint: FakePrivateEndpoint;
  let directory: string;
  let keyFile: string;
  let url: SecretValue<string>;
  let identity: PrivateRpcIdentity | undefined;

  beforeEach(async () => {
    logged.forEach(spy => spy.mockClear());
    endpoint = await FakePrivateEndpoint.start();
    directory = await mkdtemp(join(tmpdir(), 'relayer-identity-'));
    keyFile = join(directory, 'data', IDENTITY_KEY_FILE);
    url = new SecretValue(endpoint.url);
  });

  afterEach(async () => {
    await identity?.stop();
    await endpoint.stop();
    await rm(directory, { recursive: true, force: true });
  });

  /** Starts the identity as a node that restarts does. */
  const start = async (overrides: Partial<PrivateRpcIdentityConfig> = {}) => {
    await identity?.stop();
    const deps = { keyFile, dateProvider: new DateProvider(), log, retryDelaysMs: { first: 10, longest: 20 } };
    identity = new PrivateRpcIdentity({ ...deps, refunds: { url, recipient: payee }, ...overrides });
    await identity.start();
    return identity.getAccount().address;
  };

  /** Sends an execution to the endpoint, and returns who signed the request. */
  const execute = async () => {
    const serializedTransaction: Hex = `0x02${'ab'.repeat(300)}`;
    const attempt = {
      hash: keccak256(serializedTransaction),
      route: { type: 'private', endpointIds: [PROTECT_ENDPOINT_ID] },
      target: { blockNumber: 5n },
    } as L1Attempt;
    const lease = {
      signPrivate: () => Promise.resolve({ attempt, serializedTransaction }),
      signForMempool: () => Promise.reject(new Error('This is not for the mempool')),
    };
    const transport = createProtectRelayTransport({ url, fast: true }, () => identity!.getAccount());
    const { deliver } = await transport.sign(lease, { ...attempt, to: '0x' } as Parameters<typeof transport.sign>[1], {
      nextBlock: { number: 5n, timestamp: 60n, baseFee: 1n },
    });
    await expect(deliver(new AbortController().signal)).resolves.toEqual({ status: 'accepted' });
    const { body, headers } = endpoint.requests.at(-1)!;
    return recoverEndpointSigner(body, headers);
  };

  const getRecipient = (address: string) => endpoint.refundRecipients.get(address.toLowerCase());
  const waitForDelegation = (address: string) =>
    retryFastUntil(() => getRecipient(address), 'the delegation of the gas refunds');
  const newKey = () => new SecretValue(generatePrivateKey() as EthPrivateKey);

  describe('key', () => {
    it('is created on the first start, for its owner only, and stays the same after a restart', async () => {
      const address = await start();
      const { mode, ino } = await stat(keyFile);
      expect(mode & 0o777).toEqual(0o600);
      expect(privateKeyToAddress((await readFile(keyFile, 'utf-8')).trim() as Hex)).toEqual(address);
      await expect(readdir(join(directory, 'data'))).resolves.toEqual([IDENTITY_KEY_FILE]);

      await expect(start()).resolves.toEqual(address);
      await expect(execute()).resolves.toEqual(address);
      expect((await stat(keyFile)).ino).toEqual(ino);
      expect(identity!.getHealth()).toEqual({ isWorking: true, lastError: undefined });
    });

    it('is the same for all the nodes that start at once for the first time', async () => {
      const deps = { keyFile, dateProvider: new DateProvider(), log };
      const identities = times(8, () => new PrivateRpcIdentity(deps));
      await Promise.all(identities.map(each => each.start()));
      const saved = privateKeyToAddress((await readFile(keyFile, 'utf-8')).trim() as Hex);
      expect(identities.map(each => each.getAccount().address)).toEqual(times(8, () => saved));
      expect(identities.map(each => each.getHealth().lastError)).toEqual(times(8, () => undefined));
      await expect(readdir(join(directory, 'data'))).resolves.toEqual([IDENTITY_KEY_FILE]);
    });

    it('is only for its owner even if a node that was killed left a file that others can read', async () => {
      await mkdir(join(directory, 'data'));
      await writeFile(`${keyFile}.tmp`, 'half of a key', { mode: 0o644 });
      const address = await start();
      expect((await stat(keyFile)).mode & 0o777).toEqual(0o600);
      expect(privateKeyToAddress((await readFile(keyFile, 'utf-8')).trim() as Hex)).toEqual(address);
      await expect(start()).resolves.toEqual(address);
    });

    it('is the one of the operator if there is one, which can change, and leaves the file as it is', async () => {
      const created = await start();
      for (const authKey of [newKey(), newKey()]) {
        await expect(start({ authKey })).resolves.toEqual(privateKeyToAddress(authKey.getValue()));
        await expect(execute()).resolves.toEqual(privateKeyToAddress(authKey.getValue()));
      }
      await expect(start()).resolves.toEqual(created);
    });

    it('is not saved if the operator has one', async () => {
      await start({ authKey: newKey() });
      await expect(stat(keyFile)).rejects.toThrow('ENOENT');
    });

    it('is a new one if the operator moves the file away', async () => {
      const created = await start();
      await rm(keyFile);
      await expect(start()).resolves.not.toEqual(created);
    });

    it.each([
      ['is empty', () => writeFile(keyFile, '')],
      ['has something else', () => writeFile(keyFile, `${generatePrivateKey()}00`)],
      // Fails for any user, also for one that can read every file.
      ['cannot be read', () => symlink(keyFile, keyFile)],
      ['is a link to one that is not there', () => symlink(join(directory, 'missing'), keyFile)],
    ])('is not replaced if the file %s, and executions go on with a temporary one', async (_, breakFile) => {
      await mkdir(join(directory, 'data'));
      await breakFile();
      const readContent = () => readFile(keyFile, 'utf-8').catch(err => err.code);
      const content = await readContent();

      endpoint.delegationBehavior = 'lacks-method';
      const address = await start();
      await expect(execute()).resolves.toEqual(address);
      const getError = () => identity!.getHealth().lastError!.message;
      const isTemporary = new RegExp(`${keyFile}.* not used.* temporary identity ${address}`);
      expect(getError()).toMatch(isTemporary);

      // Another problem does not hide it, nor does the end of that problem.
      await retryFastUntil(() => getError().includes('-32601'), 'the error of the delegation');
      expect(getError()).toMatch(isTemporary);
      endpoint.delegationBehavior = 'confirms';
      await expect(waitForDelegation(address)).resolves.toEqual(payee.toChecksumString());
      await retryFastUntil(() => !getError().includes('-32601'), 'no error of the delegation');
      expect(getError()).toMatch(isTemporary);
      expect(identity!.getHealth().isWorking).toBe(true);
      await expect(readContent()).resolves.toEqual(content);
      await expect(readdir(join(directory, 'data'))).resolves.toEqual([IDENTITY_KEY_FILE]);
      await expect(start()).resolves.not.toEqual(address);
    });

    it('does not have to be saved for executions to go on', async () => {
      await writeFile(join(directory, 'data'), 'This is not a directory');
      const address = await start();
      await expect(execute()).resolves.toEqual(address);
      expect(identity!.getHealth().lastError!.message).toContain(keyFile);
    });
  });

  describe('gas refunds', () => {
    it('go to the payee after one request, however many executions there are', async () => {
      const address = await start();
      await expect(waitForDelegation(address)).resolves.toEqual(payee.toChecksumString());
      for (let i = 0; i < 3; i++) {
        await execute();
      }
      expect(endpoint.delegationRequests).toEqual([{ from: address, to: payee.toChecksumString() }]);
    });

    it('go to the new payee if the operator changes it', async () => {
      await waitForDelegation(await start());
      const recipient = EthAddress.random();
      const address = await start({ refunds: { url, recipient } });
      await retryFastUntil(() => getRecipient(address) === recipient.toChecksumString(), 'the new payee');
    });

    it('of a key of the operator only go to the payee if the operator says so', async () => {
      const authKey = newKey();
      const address = await start({ authKey });
      await execute();
      expect(endpoint.delegationRequests).toEqual([]);

      await start({ authKey, refunds: { url, recipient: payee, delegatesGas: true } });
      await expect(waitForDelegation(address)).resolves.toEqual(payee.toChecksumString());
    });

    it.each<[string, () => Partial<PrivateRpcIdentityConfig>]>([
      ['the operator says no', () => ({ refunds: { url, recipient: payee, delegatesGas: false } })],
      ['the endpoint is not of Flashbots', () => ({ refunds: undefined })],
    ])('stay as they are if %s', async (_, getOverrides) => {
      await start(getOverrides());
      await execute();
      expect(endpoint.delegationRequests).toEqual([]);
    });

    it.each<RefundDelegationBehavior>(['confirms-another', 'lacks-method'])(
      'are asked for again if the relay %s, while executions go on in private',
      async behavior => {
        endpoint.delegationBehavior = behavior;
        const address = await start();
        await retryFastUntil(() => endpoint.delegationRequests.length >= 3, 'more requests');
        await expect(execute()).resolves.toEqual(address);
        // Not that they go to the identity, which may have delegated them to someone else before.
        const message = expect.stringMatching(/not confirmed/);
        expect(identity!.getHealth()).toMatchObject({ isWorking: true, lastError: { message } });

        endpoint.delegationBehavior = 'confirms';
        await waitForDelegation(address);
        await retryFastUntil(() => identity!.getHealth().lastError === undefined, 'no error');
      },
    );

    it('do not delay the start, the executions or the stop if the relay does not answer', async () => {
      endpoint.delegationBehavior = 'does-not-answer';
      const address = await start();
      await retryFastUntil(() => endpoint.delegationRequests.length > 0, 'a request');
      await expect(execute()).resolves.toEqual(address);
      const timer = new Timer();
      await identity!.stop();
      expect(timer.ms()).toBeLessThan(5000);
    });

    it('are not asked for again if the relayer starts its parts again', async () => {
      const address = await start();
      await waitForDelegation(address);
      await identity!.stop();
      await identity!.start();
      await execute();
      expect(identity!.getAccount().address).toEqual(address);
      expect(endpoint.delegationRequests).toHaveLength(1);
    });
  });

  it('is loaded without asking for anything in a node without a relayer', async () => {
    identity = new PrivateRpcIdentity({ keyFile, dateProvider: new DateProvider(), log });
    const { address } = await identity.load();
    expect(identity.getAccount().address).toEqual(address);
    await expect(start()).resolves.toEqual(address);
  });

  describe('settings', () => {
    const relay = new SecretValue('https://relay.flashbots.net');
    const other = new SecretValue('https://private.example/secret-path');
    const key = newKey();
    type Node = Parameters<typeof resolvePrivateRpcIdentityConfig>[1];
    const node: Node = { urls: [relay], payee, getAccounts: () => [] };
    const resolve = (config: object = {}, overrides: Partial<Node> = {}) =>
      resolvePrivateRpcIdentityConfig({ dataDirectory: '/data', ...config }, { ...node, ...overrides });

    it('have one key for all the endpoints, and send the refunds of Flashbots to the payee', () => {
      const keyFile = join('/data', IDENTITY_KEY_FILE);
      expect(resolve()).toEqual({ keyFile, refunds: { url: relay, recipient: payee } });
      expect(resolve({}, { urls: [other, relay] })!.refunds!.url).toBe(relay);
      expect(resolve({}, { urls: [other] })).toEqual({ keyFile });
      expect(resolve({}, { payee: undefined })).toEqual({ keyFile });
      expect(resolve({ relayerPrivateRpcAuthKey: key })!.authKey).toBe(key);
      expect(resolve({ dataDirectory: undefined }, { urls: [] })).toBeUndefined();
    });

    it('do not take the key of an account of the node, nor refunds that no endpoint has', () => {
      const accounts = [EthAddress.fromString(privateKeyToAddress(key.getValue()))];
      const reuse = () => resolve({ relayerPrivateRpcAuthKey: key }, { getAccounts: () => accounts });
      expect(reuse).toThrow(RelayerConfigError);
      expect(reuse).toThrow(/RELAYER_PRIVATE_RPC_AUTH_KEY/);
      expect(reuse).not.toThrow(key.getValue().slice(2));
      const delegate = () => resolve({ relayerPrivateRpcDelegateRefunds: true }, { urls: [other] });
      expect(delegate).toThrow(/DELEGATE_REFUNDS has no effect/);
      expect(delegate).not.toThrow(/secret-path/);
      expect(() => resolve({ dataDirectory: undefined })).toThrow(/DATA_DIRECTORY/);
    });

    it('do not need the accounts of the node, which it can fail to load, if there is no key to check', () => {
      const getAccounts = () => {
        throw new Error('A key of the node cannot be loaded');
      };
      expect(resolve({}, { getAccounts })).toBeDefined();
      expect(resolve({ relayerPrivateRpcAuthKey: key }, { urls: [], getAccounts })).toBeUndefined();
    });

    it('are listed if nothing goes to a private endpoint', () => {
      const config = { relayerPrivateRpcAuthKey: key, relayerPrivateRpcDelegateRefunds: false };
      const names = ['RELAYER_PRIVATE_RPC_AUTH_KEY', 'RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS'];
      expect(getInactiveIdentitySettings(config, undefined)).toEqual(names);
      expect(getInactiveIdentitySettings(config, resolve(config))).toEqual([]);
      expect(getInactiveIdentitySettings(config, resolve(config, { payee: undefined }))).toEqual(names.slice(1));
      expect(getInactiveIdentitySettings({}, undefined)).toEqual([]);
    });
  });

  it('never shows the keys or the URL', async () => {
    const authKey = newKey();
    endpoint.delegationBehavior = 'lacks-method';
    await start({ authKey, refunds: { url, recipient: payee, delegatesGas: true } });
    await retryFastUntil(() => identity!.getHealth().lastError, 'an error');
    const shown = [JSON.stringify(identity!.getHealth())];
    await start();
    const created = (await readFile(keyFile, 'utf-8')).trim();
    await writeFile(keyFile, `${created}00`);
    await start();
    shown.push(JSON.stringify(identity!.getHealth()), JSON.stringify(logged.map(spy => spy.mock.calls)));

    for (const secret of [authKey.getValue().slice(2), created.slice(2), FakePrivateEndpoint.API_KEY]) {
      expect(shown.join().toLowerCase()).not.toContain(secret);
    }
  });
});
