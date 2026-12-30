import { MockL2BlockSource } from '@aztec-labs/archiver/test';
import { makeL1HttpTransport } from '@aztec-labs/ethereum/client';
import { FakePrivateEndpoint } from '@aztec-labs/ethereum/test';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { SecretValue, getDefaultConfig } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncMap } from '@aztec-labs/kv-store';
import { type KeyStore, KeystoreManager } from '@aztec-labs/node-keystore';
import { DEFAULT_RELAY_PRIORITY_FEE_SETTINGS } from '@aztec-labs/relay-lib';
import { makeRelayManifest } from '@aztec-labs/relay-lib/test';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { RelayerState, RelayerVault } from '@aztec-labs/stdlib/interfaces/server';
import { Attributes } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { jest } from '@jest/globals';
import { existsSync } from 'fs';
import { mkdtemp, readFile, rm, symlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, createPublicClient, padHex } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { AllowedHosts } from './allowed-hosts.js';
import { RelayerConfigError, relayerConfigMappings } from './config.js';
import { type NodeDeployment, verifyRelayVault } from './deployment.js';
import { createRelayer } from './factory.js';
import { DEFAULT_MAX_IN_FLIGHT_WEI } from './in-flight-config.js';
import { IDENTITY_KEY_FILE, PrivateRpcIdentity } from './private-rpc-identity.js';
import type { RelayerService } from './relayer-service.js';
import { openRelayRequestDatabase } from './request-store.js';
import type { RelayRoute } from './sender-config.js';
import type { ExecutionSettings, RelayerSettings } from './settings.js';
import { resolveRelaySettlementConfig } from './settlement-config.js';
import { FakeRpcServer, type VaultBindings } from './test/fake_rpc_server.js';
import { makeExecutionPolicy } from './test/policy.js';
import { resolveRelayWorkerConfig } from './worker-config.js';

describe('relayer deployment', () => {
  const node: NodeDeployment = {
    l1ChainId: foundry.id,
    rollupVersion: 4_000_000_000,
    rollupAddress: EthAddress.random(),
    inboxAddress: EthAddress.random(),
    outboxAddress: EthAddress.random(),
    feeJuiceAddress: EthAddress.random(),
    governanceAddress: EthAddress.random(),
  };
  const vault = EthAddress.random();
  const payee = EthAddress.random();
  const publisher = EthAddress.random();
  const log = createLogger('relayer:test');

  let ledger: AztecAddress;
  let bindings: VaultBindings;
  let l1: FakeRpcServer;
  let signer: FakeRpcServer;
  let l1Client: ViemPublicClient;
  let relayer: RelayerService | undefined;
  let dataDirectory: string;
  let metrics: InMemoryMetrics;

  beforeEach(async () => {
    metrics = new InMemoryMetrics();
    ledger = await AztecAddress.random();
    bindings = {
      ROLLUP: padHex(node.rollupAddress.toString()),
      VERSION: padHex(`0x${node.rollupVersion.toString(16)}`),
      LEDGER: ledger.toString(),
      INBOX: padHex(node.inboxAddress.toString()),
      OUTBOX: padHex(node.outboxAddress.toString()),
      AZTEC: padHex(node.feeJuiceAddress.toString()),
      GOVERNANCE: padHex(node.governanceAddress.toString()),
    };
    l1 = await FakeRpcServer.start();
    signer = await FakeRpcServer.start();
    dataDirectory = await mkdtemp(join(tmpdir(), 'relayer-test-'));
    signer.accounts = [publisher.toString()];
    l1Client = createPublicClient({ chain: foundry, transport: makeL1HttpTransport([l1.url]) });
  });

  afterEach(async () => {
    await relayer?.stop();
    relayer = undefined;
    await Promise.all([l1.stop(), signer.stop(), metrics.stop()]);
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  const makeExecution = (route: RelayRoute): ExecutionSettings => ({
    policy: makeExecutionPolicy(),
    worker: resolveRelayWorkerConfig(),
    sender: { route, minProfitWei: 0n, priorityFee: DEFAULT_RELAY_PRIORITY_FEE_SETTINGS },
    lookups: { l1Resolvers: true, gateways: true, appServers: true, allowedHosts: AllowedHosts.ALL },
  });

  const startRelayer = async (
    overrides: Partial<RelayerSettings> = {},
    relayerVault: RelayerVault = { address: vault, source: 'setting' },
    privateRpcIdentity?: PrivateRpcIdentity,
    prover?: EthAddress,
  ) => {
    const keyStore: KeyStore = { schemaVersion: 1, remoteSigner: signer.url, relayer: { payee, publisher }, prover };
    const config = {
      relayerMode: 'execute' as const,
      relayerVaultAddress: relayerVault.source === 'setting' ? relayerVault.address : undefined,
      keyStoreDirectory: '/keystore',
      dataDirectory,
      dataStoreMapSizeKb: 1024,
    };
    const settings: RelayerSettings = {
      mode: 'execute',
      payee,
      publishers: [publisher],
      executionAuthorityIds: [0],
      maxInFlightWei: DEFAULT_MAX_IN_FLIGHT_WEI,
      execution: makeExecution({ type: 'public' }),
      settlement: resolveRelaySettlementConfig(getDefaultConfig(relayerConfigMappings)),
      inactive: [],
      ...overrides,
    };
    const created = await createRelayer(config, settings, relayerVault, node, {
      l1Client,
      keyStoreManager: new KeystoreManager(keyStore),
      blockSource: new MockL2BlockSource(),
      messageSource: { getL1ToL2MessagesBetweenLeafCounts: () => Promise.resolve([]) },
      worldState: {
        getBlockHashMembershipWitnessAtArchive: () => Promise.resolve(undefined),
        getL1ToL2MessageMembershipWitness: () => Promise.resolve(undefined),
      },
      txSource: { getTxByHashFromPool: () => Promise.resolve(undefined), hasTxsInPool: () => Promise.resolve([]) },
      waitForInitialSync: () => Promise.resolve(),
      privateRpcIdentity,
      telemetry: metrics,
      log,
    });
    relayer = created;
    created.start();
    return created;
  };

  const waitForState = (relayer: RelayerService, state: RelayerState, timeoutS = 10) =>
    retryFastUntil(
      async () => {
        const status = await relayer.getStatus();
        return status.state === state ? status : undefined;
      },
      `relayer ${state}`,
      timeoutS,
    );

  it('runs with a vault that belongs to the deployment of the node', async () => {
    l1.setContract(vault, bindings);
    const status = await waitForState(await startRelayer(), 'running');
    expect(status).toEqual({
      state: 'running',
      deployment: { l1ChainId: node.l1ChainId, rollupVersion: node.rollupVersion, ledger, vault },
      vault: { address: vault, source: 'setting' },
      publishers: [publisher],
      payee,
    });
  });

  it('exports its name in all its metrics, what it does, and which of them are up to date', async () => {
    l1.setContract(vault, bindings);
    await waitForState(await startRelayer({ id: 'my-relayer' }), 'running');
    const exported = Object.entries(await metrics.collect()).filter(([name]) => name.startsWith('aztec.relayer.'));
    const points = exported.flatMap(([, points]) => points);
    expect(new Set(points.map(({ attributes }) => attributes[Attributes.RELAYER_ID]))).toEqual(new Set(['my-relayer']));
    const { 'aztec.relayer.info': info, 'aztec.relayer.snapshot_valid': valid } = Object.fromEntries(exported);
    expect(info).toMatchObject([
      {
        value: 1,
        attributes: { [Attributes.ROLE]: 'execute', [Attributes.AZTEC_ROLLUP_VERSION]: node.rollupVersion },
      },
    ]);
    const sources = valid.map(({ attributes }) => attributes[Attributes.SOURCE]);
    expect(sources.sort()).toEqual(['head', 'history', 'in_flight', 'settlement']);
  });

  it('says that its vault is the default, also while it is not there, and checks it like any other', async () => {
    const relayerVault: RelayerVault = { address: vault, source: 'default' };
    const status = await waitForState(await startRelayer({}, relayerVault), 'misconfigured');
    expect(status.vault).toEqual(relayerVault);
    expect(status.lastError!.message).toMatch(/is the default of this release. Set RELAYER_VAULT_ADDRESS/);

    l1.setContract(vault, bindings);
    await expect(waitForState(relayer!, 'running')).resolves.toMatchObject({ vault: relayerVault });
  });

  it('does not take new accounts whose payee is the default vault', async () => {
    l1.setContract(vault, bindings);
    await waitForState(await startRelayer({}, { address: vault, source: 'default' }), 'running');
    const makeKeyStore = (payee: EthAddress) =>
      new KeystoreManager({ schemaVersion: 1, remoteSigner: signer.url, relayer: { payee, publisher } });
    expect(() => relayer!.validateReloadedKeyStore(makeKeyStore(vault))).toThrow(RelayerConfigError);
    expect(() => relayer!.validateReloadedKeyStore(makeKeyStore(payee))).not.toThrow();
  });

  it('looks at the code of the accounts of the prover only if exits can pay for its proofs', async () => {
    const prover = EthAddress.random();
    l1.setContract(vault, bindings);
    l1.setContract(prover, bindings);
    for (const measuresExits of [false, true]) {
      await waitForState(await startRelayer({ measuresExits }, undefined, undefined, prover), 'running');
      await relayer!.stop();
    }
    const guarded = await startRelayer({ exitShare: 0.5 }, undefined, undefined, prover);
    const { lastError } = await waitForState(guarded, 'misconfigured');
    expect(lastError!.message).toMatch(/RELAYER_PARTIAL_PROOFS_EXITS.*there is no contract.*code/);
    expect(lastError!.message).toContain(prover.toString());
  });

  it('runs without executing requests', async () => {
    l1.setContract(vault, bindings);
    await waitForState(await startRelayer({ mode: 'collect', execution: undefined }), 'running');
  });

  it('works without its accounting if it cannot read it', async () => {
    l1.setContract(vault, bindings);
    const accounting = { accounts: [publisher], hasOtherProvers: false };
    const path = join(dataDirectory, 'relayer-accounting');
    await startRelayer({ accounting });
    await retryFastUntil(() => existsSync(path), 'the accounting to start');
    await relayer!.stop();

    await rm(path, { recursive: true });
    await symlink(path, path);
    await waitForState(await startRelayer({ accounting }), 'running');
    await expect(waitForState(relayer!, 'retrying', 2)).rejects.toThrow();
  });

  it('sends the gas refunds of the identity of the node to the payee, also if it only signs for proofs', async () => {
    l1.setContract(vault, bindings);
    const endpoint = await FakePrivateEndpoint.start();
    try {
      const url = new SecretValue(endpoint.url);
      const route = { type: 'protect' as const, url, fast: true, maxBlocks: 1 };
      const relayers: Partial<RelayerSettings>[] = [
        { execution: makeExecution(route) },
        { mode: 'collect', execution: undefined },
      ];
      for (const [i, overrides] of relayers.entries()) {
        await relayer?.stop();
        const identity = new PrivateRpcIdentity({
          keyFile: join(dataDirectory, IDENTITY_KEY_FILE),
          refunds: { url, recipient: payee },
          dateProvider: new DateProvider(),
          log,
        });
        await waitForState(await startRelayer(overrides, undefined, identity), 'running');
        await retryFastUntil(() => endpoint.delegationRequests.length > i, 'the delegation of the gas refunds');
      }
      const key = (await readFile(join(dataDirectory, IDENTITY_KEY_FILE), 'utf-8')).trim();
      const delegation = { from: privateKeyToAddress(key as Hex), to: payee.toChecksumString() };
      expect(endpoint.delegationRequests).toEqual([delegation, delegation]);
    } finally {
      await relayer?.stop();
      await endpoint.stop();
    }
  });

  it('reports an L1 RPC that cannot simulate before there is any request, and recovers once it can', async () => {
    l1.setContract(vault, bindings);
    l1.canSimulate = false;
    const status = await waitForState(await startRelayer(), 'retrying');
    expect(status.lastError!.message).toMatch(/eth_simulateV1/);

    l1.canSimulate = true;
    await waitForState(relayer!, 'running');
  });

  it('does not simulate if it does not execute requests', async () => {
    l1.setContract(vault, bindings);
    l1.canSimulate = false;
    await waitForState(await startRelayer({ mode: 'collect', execution: undefined }), 'running');
    await expect(waitForState(relayer!, 'retrying', 2)).rejects.toThrow();
  });

  it('reports a debug RPC without traces, although the L1 RPC can simulate, and does not show its URL', async () => {
    l1.setContract(vault, bindings);
    const debugRpc = await FakeRpcServer.start();
    try {
      const denylist = new Set([EthAddress.random().toString()]);
      const screening = { maxAddresses: 10, denylist, tracer: { rpcUrls: [debugRpc.url] } };
      const status = await waitForState(await startRelayer({ screening }), 'retrying');
      expect(status.lastError!.message).toMatch(/Cannot screen calls/);
      expect(JSON.stringify(status)).not.toContain(FakeRpcServer.API_KEY);
    } finally {
      await debugRpc.stop();
    }
  });

  it('does not run with requests that it cannot read, and recovers once it can', async () => {
    l1.setContract(vault, bindings);
    await waitForState(await startRelayer(), 'running');
    await relayer!.stop();
    const edit = async (change: (deployments: AztecAsyncMap<string, string>) => Promise<unknown>) => {
      const database = await openRelayRequestDatabase({ dataDirectory, dataStoreMapSizeKb: 1024 });
      await change(database.openMap('deployments'));
      await database.close();
    };

    await edit(deployments => deployments.set('bad', 'not JSON'));
    const status = await waitForState(await startRelayer(), 'retrying');
    expect(status.lastError!.message).toMatch(/request-tracker/);
    await relayer!.stop();

    await edit(deployments => deployments.delete('bad'));
    await waitForState(await startRelayer(), 'running');
  });

  it.each([
    ['rollup', 'ROLLUP'],
    ['rollup version', 'VERSION'],
    ['Inbox', 'INBOX'],
    ['Outbox', 'OUTBOX'],
    ['fee asset', 'AZTEC'],
  ] as const)('reports a vault with another %s', async (name, binding) => {
    l1.setContract(vault, { ...bindings, [binding]: padHex('0x1234') });
    const status = await waitForState(await startRelayer(), 'misconfigured');
    expect(status.lastError!.message).toMatch(new RegExp(`its ${name} is .*RELAYER_VAULT_ADDRESS`));
    expect(status.deployment).toBeUndefined();
  });

  it('runs with a vault that only differs in its governance, and warns about it', async () => {
    const governance = EthAddress.random();
    l1.setContract(vault, { ...bindings, GOVERNANCE: padHex(governance.toString()) });
    using warn = jest.spyOn(log, 'warn');

    const status = await waitForState(await startRelayer(), 'running');
    expect(status.deployment).toEqual({
      l1ChainId: node.l1ChainId,
      rollupVersion: node.rollupVersion,
      ledger,
      vault,
    });
    expect(status.lastError).toBeUndefined();

    const warnings = warn.mock.calls.map(([message]) => message.toLowerCase());
    expect(warnings).toEqual([expect.stringContaining(governance.toString())]);
    expect(warnings[0]).toContain(node.governanceAddress.toString());
  });

  it('keeps the configured vault if others are known, and warns about those of the same rollup', async () => {
    l1.setContract(vault, bindings);
    const sameRollup = { l1ChainId: node.l1ChainId, rollup: node.rollupAddress, rollupVersion: node.rollupVersion };
    const other = await makeRelayManifest({ ...sameRollup, release: '6.4.0' });
    const unrelated = [
      await makeRelayManifest({ ...sameRollup, vault }),
      await makeRelayManifest({ ...sameRollup, l1ChainId: node.l1ChainId + 1 }),
      await makeRelayManifest({ ...sameRollup, rollup: EthAddress.random() }),
      await makeRelayManifest({ ...sameRollup, rollupVersion: node.rollupVersion + 1 }),
    ];
    const warn = jest.spyOn(log, 'warn').mockImplementation(() => {});

    const chosen: RelayerVault = { address: vault, source: 'setting' };
    const withoutOthers = await verifyRelayVault(l1Client, chosen, node, log, unrelated);
    expect(warn).not.toHaveBeenCalled();
    expect(await verifyRelayVault(l1Client, chosen, node, log, [...unrelated, other])).toEqual(withoutOthers);
    expect(withoutOthers.vault).toEqual(vault);
    const warnings = warn.mock.calls.map(([message]) => message);
    warn.mockRestore();
    expect(warnings).toEqual([expect.stringContaining(`${other.vault} of release 6.4.0`)]);
    for (const { vault: unrelatedVault } of unrelated.slice(1)) {
      expect(warnings[0]).not.toContain(unrelatedVault.toString());
    }
  });

  it('reports a contract without a governance, which is not a vault', async () => {
    l1.setContract(vault, { ...bindings, GOVERNANCE: undefined });
    const status = await waitForState(await startRelayer(), 'misconfigured');
    expect(status.lastError!.message).toMatch(/does not answer like a relay vault/);
  });

  it('does not check again a vault that belongs to another deployment', async () => {
    l1.setContract(vault, { ...bindings, ROLLUP: padHex('0x1234') });
    await waitForState(await startRelayer(), 'misconfigured');
    await expect(l1.nextRequest(1500)).resolves.toBe(false);
  });

  it.each([
    ['zero', padHex('0x')],
    ['out of the field', `0x${'f'.repeat(64)}`],
  ] as const)('reports a vault with a ledger that is %s', async (_, value) => {
    l1.setContract(vault, { ...bindings, LEDGER: value });
    const status = await waitForState(await startRelayer(), 'misconfigured');
    expect(status.lastError!.message).toMatch(/ledger/);
  });

  it('reports a vault without code, and runs once it is deployed', async () => {
    const relayer = await startRelayer();
    const status = await waitForState(relayer, 'misconfigured');
    expect(status.lastError!.message).toMatch(/no contract at .*RELAYER_VAULT_ADDRESS/);

    l1.setContract(vault, bindings);
    await waitForState(relayer, 'running');
  });

  it.each([
    ['answers nothing', undefined],
    ['reverts', 'revert'],
  ] as const)('reports a contract that is not a vault and %s', async (_, value) => {
    l1.setContract(vault, { ...bindings, INBOX: value });
    const status = await waitForState(await startRelayer(), 'misconfigured');
    expect(status.lastError!.message).toMatch(/does not answer like a relay vault.*RELAYER_VAULT_ADDRESS/);
  });

  it('runs once L1 recovers, without showing the RPC URL in the meantime', async () => {
    l1.setContract(vault, bindings);
    l1.failing = true;
    const relayer = await startRelayer();
    const status = await waitForState(relayer, 'retrying');
    expect(status.lastError!.message).toBeTruthy();
    expect(JSON.stringify(status)).not.toContain(FakeRpcServer.API_KEY);

    l1.failing = false;
    await expect(waitForState(relayer, 'running')).resolves.toMatchObject({ lastError: status.lastError });
  });

  it('runs once the remote signer has its accounts', async () => {
    l1.setContract(vault, bindings);
    signer.accounts = [];
    const relayer = await startRelayer();
    const status = await waitForState(relayer, 'retrying');
    expect(status.lastError!.message).toContain(publisher.toString());

    signer.accounts = [publisher.toString()];
    await waitForState(relayer, 'running');
  });

  it('does not show the URL of a remote signer that is down', async () => {
    l1.setContract(vault, bindings);
    await signer.stop();
    const status = await waitForState(await startRelayer(), 'retrying');
    expect(status.lastError!.message).toMatch(/Unable to connect to web3signer/);
    expect(JSON.stringify(status)).not.toContain(FakeRpcServer.API_KEY);
  });

  it('does not show what a remote signer answers with an error, which can mention its URL', async () => {
    l1.setContract(vault, bindings);
    signer.failing = true;
    const status = await waitForState(await startRelayer(), 'retrying');
    expect(status.lastError!.message).toMatch(/remote signer.*503/i);
    expect(JSON.stringify(status)).not.toContain(FakeRpcServer.API_KEY);
  });

  it('stops while L1 does not answer', async () => {
    l1.hanging = true;
    const relayer = await startRelayer();
    await expect(l1.nextRequest(5000)).resolves.toBe(true);
    await relayer.stop();
    await expect(relayer.getStatus()).resolves.toMatchObject({ state: 'stopped', lastError: undefined });
  });
});
