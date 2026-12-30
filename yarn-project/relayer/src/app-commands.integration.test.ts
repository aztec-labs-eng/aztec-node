import { injectCommands } from '@aztec-labs/cli/relay';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { timesAsync } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec-labs/foundation/json-rpc/server';
import { createLogger } from '@aztec-labs/foundation/log';
import { SiblingPath } from '@aztec-labs/foundation/trees';
import { getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import {
  RELAY_VAULT_ABI,
  type RelayRequestRecord,
  buildVanillaRequest,
  computeMaxCost,
  createRelayRequestRecord,
  encodePushCredits,
  findSentCredits,
  parseRelayDepositRecord,
  serializeRelayManifest,
  serializeRelayRequestRecord,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { AztecNodeApiSchema } from '@aztec-labs/stdlib/interfaces/client';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { Command } from 'commander';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises';
import type { Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { TestAppL2 } from './test/app_l2.js';
import { type RelayL1, deployRelayTarget, getTokens, setTokens, setVaultFunds, startRelayL1 } from './test/relay_l1.js';

const AZTEC = 10n ** 18n;
const PROVER = EthAddress.fromNumber(0xbeef);

/**
 * Runs the commands for the team of an app as a person would, with the real contracts on L1 and a node with a fake L2. No
 * command here has an L2 key, so somebody else delivers the credits.
 */
describeWithAnvil('relay commands', () => {
  jest.setTimeout(120_000);

  const app = AztecAddress.fromNumberUnsafe(4);
  let l1: RelayL1;
  let l2: TestAppL2;
  let target: EthAddress;
  let key: Hex;
  let account: EthAddress;
  let snapshot: Hex;
  let server: Server & { port: number };
  let directory: string;
  let manifestPath: string;
  let output: string[];

  beforeAll(async () => {
    l1 = await startRelayL1({ release: await getRelayRelease() });
    await setVaultFunds(l1, 1_000_000n * AZTEC);
    target = await deployRelayTarget(l1.client);
    key = generatePrivateKey();
    account = EthAddress.fromString(privateKeyToAddress(key));
    await l1.cheatCodes.setBalance(account, 10n ** 20n);
    await setTokens(l1, account, 100n * AZTEC);
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  afterAll(() => l1?.anvil.stop());

  beforeEach(async () => {
    l2 = new TestAppL2(l1);
    const { l1ChainId, rollupVersion } = l1.deployment;
    const { rollup, outbox } = l1.contracts;
    const zero = EthAddress.ZERO;
    l2.node.getNodeInfo.mockResolvedValue({
      nodeVersion: '1.0.0',
      l1ChainId,
      rollupVersion,
      l1ContractAddresses: {
        rollupAddress: rollup,
        outboxAddress: outbox,
        registryAddress: zero,
        inboxAddress: zero,
        feeJuiceAddress: zero,
        feeJuicePortalAddress: zero,
        coinIssuerAddress: zero,
        rewardDistributorAddress: zero,
        governanceProposerAddress: zero,
        governanceAddress: zero,
        stakingAssetAddress: zero,
      },
      protocolContractAddresses: {
        classRegistry: AztecAddress.fromNumberUnsafe(3),
        feeJuice: AztecAddress.fromNumberUnsafe(5),
        instanceRegistry: AztecAddress.fromNumberUnsafe(2),
        multiCallEntrypoint: AztecAddress.fromNumberUnsafe(4),
      },
      realProofs: false,
      txsLimits: { gas: { daGas: 1, l2Gas: 1 } },
    } as never);
    l2.node.getL1ToL2MessageMembershipWitness.mockImplementation(() =>
      Promise.resolve(l2.hasMessages ? [0n, SiblingPath.random(36) as never] : undefined),
    );
    const rpcServer = createNamespacedSafeJsonRpcServer({ aztec: [l2.node, AztecNodeApiSchema] });
    server = await startHttpRpcServer(rpcServer, { host: '127.0.0.1' });

    directory = await mkdtemp(join(tmpdir(), 'relay-commands-'));
    manifestPath = join(directory, 'manifest.json');
    await writeFile(manifestPath, serializeRelayManifest(l1.manifest));
    output = [];
  });

  afterEach(async () => {
    process.exitCode = undefined;
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
    await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  /** Runs a command, and returns its exit code and what it prints. */
  const run = async (name: string, ...args: string[]) => {
    output.length = 0;
    process.exitCode = undefined;
    const program = new Command('aztec').exitOverride().configureOutput({ writeErr: () => {} });
    injectCommands(program, message => output.push(message), createLogger('relayer:test:commands'));
    const urls = ['--l1-rpc-urls', l1.rpcUrl, '--node-url', `http://127.0.0.1:${server.port}`];
    await program.parseAsync(['node', 'aztec', 'relay', name, ...urls, '--manifest', manifestPath, ...args]);
    return { code: process.exitCode ?? 0, text: output.join('\n') };
  };

  const runJson = async (name: string, ...args: string[]) => {
    const { code, text } = await run(name, '--json', ...args);
    return { code, ...JSON.parse(text) };
  };

  const appArgs = ['--app', app.toString()];
  const signer = () => ['--private-key', key];
  const getNonce = () => l1.publicClient.getTransactionCount({ address: account.toString() });

  const sendAsSomebodyElse = async (to: EthAddress, data: Hex) => {
    const hash = await l1.client.sendTransaction({ to: to.toString(), data });
    expect((await l1.client.waitForTransactionReceipt({ hash })).status).toBe('success');
  };

  /** Delivers all the credits of the app that nobody delivered. */
  const deliverAsSomebodyElse = async () => {
    const logs = await l1.publicClient.getContractEvents({
      address: l1.contracts.vault.toString(),
      abi: RELAY_VAULT_ABI,
      eventName: 'CreditSent',
      fromBlock: 0n,
    });
    for (const { amount, messageHash } of findSentCredits(logs, app, l1.deployment)) {
      await l2.credit(app, amount, messageHash).catch(() => {});
    }
  };

  /** Issues some requests that nobody executes in time, and saves each one in a file. */
  const issueExpired = async (count: number) => {
    await l2.addBalance(app, 1000n * AZTEC);
    const { timestamp: anchorTimestamp } = await l1.publicClient.getBlock();
    const requests = await timesAsync(count, () =>
      Promise.resolve(
        buildVanillaRequest(
          { deployment: l1.deployment, app, salt: Fr.random(), anchorTimestamp },
          { target, calldata: '0x12345678' },
          {
            targetGas: 300_000,
            maxAztecPerGas: 10n ** 12n,
            maxPriorityAztecPerGas: 10n ** 12n,
            relayTip: AZTEC,
            deadline: anchorTimestamp + 3600n,
          },
        ),
      ),
    );
    const txHash = await l2.issue(requests.map(({ core }) => core));
    const rollup = new RollupContract(l1.publicClient, l1.contracts.rollup);
    await l2.chain.proveAs(PROVER, l1.rollupCheatCodes, rollup);
    await l1.cheatCodes.warp(Number((await l1.publicClient.getBlock()).timestamp) + 3601);
    const records = requests.map(request => createRelayRequestRecord(l1.deployment, request, txHash));
    const path = join(directory, 'requests');
    await mkdir(path);
    const files = await Promise.all(records.map((record, i) => saveRequest(join(path, `${i}.json`), record)));
    return { records, txHash, path, files, total: BigInt(count) * computeMaxCost(requests[0].terms).total };
  };

  const saveRequest = async (path: string, record: Omit<RelayRequestRecord, 'txHash'> & { txHash?: TxHash }) => {
    await writeFile(path, serializeRelayRequestRecord(record));
    return path;
  };

  describe('fund', () => {
    it('makes one deposit, however often it goes on', async () => {
      const file = join(directory, 'deposit.json');
      l2.hasMessages = false;
      const first = await run('fund', ...appArgs, '--amount', '1.5', '--save', file, ...signer());
      expect(first.code).toBe(2);
      for (const shown of [app, l1.deployment.vault, file, '1500000000000000000 base units', '--secret-key']) {
        expect(first.text).toContain(shown.toString());
      }
      const { txHash } = await parseRelayDepositRecord(await readFile(file, 'utf8'));
      const nonce = await getNonce();

      expect(await run('fund', '--resume', file)).toMatchObject({ code: 2 });
      const byHash = await runJson('fund', '--deposit-tx', txHash!);
      expect(byHash).toMatchObject({
        code: 2,
        status: 'deposited',
        app: app.toString(),
        deposit: `${3n * (AZTEC / 2n)}`,
      });
      expect(await runJson('balance', ...appArgs)).toMatchObject({ code: 0, spendable: '0', inTransit: [{}] });
      l2.hasMessages = true;
      await deliverAsSomebodyElse();
      expect(await run('recover-credits', ...appArgs)).toMatchObject({ code: 0 });
      const balance = await runJson('balance', ...appArgs);
      expect(balance).toMatchObject({ code: 0, spendable: `${3n * (AZTEC / 2n)}`, inTransit: [] });
      expect(await getNonce()).toBe(nonce);
      expect(await getTokens(l1, account)).toBe(100n * AZTEC - 3n * (AZTEC / 2n));
    });

    it('saves the deposit in a new file if nobody says where, and tells where it is', async () => {
      const previous = process.cwd();
      process.chdir(directory);
      try {
        l2.hasMessages = false;
        const { code, text } = await run('fund', ...appArgs, '--amount', '1', ...signer());
        expect(code).toBe(2);
        const [, file] = /The deposit is in (\S+\.json)\./.exec(text)!;
        expect((await stat(file)).mode & 0o077).toBe(0);
        expect((await parseRelayDepositRecord(await readFile(file, 'utf8'))).signedTransaction).toBeDefined();
        await l1.cheatCodes.rpcCall('anvil_mine', [100]);
        const nonce = await getNonce();
        expect(await runJson('fund', '--resume', file)).toMatchObject({ code: 2, status: 'deposited', isFinal: true });
        expect(await getNonce()).toBe(nonce);
      } finally {
        process.chdir(previous);
      }
    });

    it('does not replace the file of another deposit', async () => {
      const file = join(directory, 'deposit.json');
      await writeFile(file, 'Another deposit');
      const args = [...appArgs, '--amount', '1', '--save', file, ...signer()];
      await expect(run('fund', ...args)).rejects.toThrow('EEXIST');
      expect(await readFile(file, 'utf8')).toBe('Another deposit');
      expect(await getTokens(l1, account)).toBe(100n * AZTEC);
    });

    it('sends nothing in a dry run, which needs no key', async () => {
      const nonce = await getNonce();
      for (const keys of [[], signer()]) {
        const { code, text } = await run('fund', ...appArgs, '--amount', '2', '--dry-run', ...keys);
        expect(code).toBe(0);
        expect(text).toContain('would deposit 2 AZTEC');
      }
      expect(await getNonce()).toBe(nonce);
    });

    it('rejects amounts and options that do not make sense', async () => {
      for (const amount of ['0', '1e3', '0x10', '1.0000000000000000001', '-1', '1,5', '']) {
        await expect(run('fund', ...appArgs, `--amount=${amount}`, ...signer())).rejects.toThrow(/amount of AZTEC/);
      }
      await expect(run('fund', ...appArgs, ...signer())).rejects.toThrow(/--amount/);
      await expect(run('fund', '--amount', '1', '--resume', manifestPath)).rejects.toThrow(/cannot be used with/);
      await expect(run('fund', ...appArgs, '--amount', '1')).rejects.toThrow(/private key or a mnemonic/);
      expect(await getTokens(l1, account)).toBe(100n * AZTEC);
    });
  });

  it('recovers what the requests of an app did not use, in steps', async () => {
    const { path, total, records } = await issueExpired(3);
    const nonce = await getNonce();
    const args = [...appArgs, '--requests', path];
    const held = await runJson('balance', ...args);
    expect(held).toMatchObject({ code: 0, reserved: { amount: `${total}`, unknown: [] } });

    const dryRun = await runJson('recover-funds', ...args, '--dry-run', ...signer());
    expect(dryRun).toMatchObject({ code: 0, estimate: { recovered: `${total}` } });
    expect(await getNonce()).toBe(nonce);

    l2.hasMessages = false;
    const first = await runJson('recover-funds', ...args, '--timeout', '0', ...signer());
    expect(first).toMatchObject({
      code: 2,
      settlements: records.map(() => ({ status: 'settled' })),
      credits: { pendingInVault: '0', waiting: [{ amount: `${total}`, status: 'sent' }] },
    });
    expect(await getNonce()).toBe(nonce + 2);

    l2.hasMessages = true;
    expect(await run('recover-funds', ...args, ...signer())).toMatchObject({
      code: 2,
      text: expect.stringContaining('Pass --secret-key'),
    });
    await deliverAsSomebodyElse();
    expect(await runJson('recover-funds', ...args, ...signer())).toMatchObject({
      code: 0,
      settlements: records.map(() => ({ status: 'already-settled' })),
      credits: { waiting: [], balance: `${1000n * AZTEC}` },
    });
    expect(await getNonce()).toBe(nonce + 2);
  });

  it('settles the requests of some files, and says which ones L2 does not have', async () => {
    const { files, records } = await issueExpired(2);
    // As they are if a process stops before it knows the hash.
    const { txHash: _, ...draft } = records[0];
    await saveRequest(files[0], draft);
    const never = await saveRequest(join(directory, 'never.json'), {
      ...draft,
      core: { ...draft.core, salt: Fr.random() },
    });
    const { code, text } = await run('settle', '--request', files[0], never, ...signer());
    expect(code).toBe(2);
    expect(text).toContain(`${never}: L2 has no such request`);
    // A node that lost the transaction of a request does not say that there is none.
    l2.node.getBlock.mockResolvedValueOnce(undefined);
    expect(await runJson('settle', '--request', files[0], '--dry-run')).toMatchObject({
      code: 4,
      missing: [{ path: files[0], reason: 'history-unavailable' }],
    });
    expect(text).toMatch(/settled in 0x[0-9a-f]{64}/);
    const statuses = await runJson('settle', '--request', ...files, '--dry-run');
    expect(statuses).toMatchObject({ code: 0, settlements: [{ status: 'already-settled' }, { status: 'ready' }] });
    // The vault has the credit, and somebody has to send it.
    expect(await run('recover-credits', ...appArgs)).toMatchObject({ code: 2 });
    await sendAsSomebodyElse(l1.contracts.vault, encodePushCredits(app));
    await deliverAsSomebodyElse();
    expect(await run('recover-credits', ...appArgs)).toMatchObject({ code: 0 });
  });

  it('tells how a request is, from its file or from its transaction', async () => {
    const { files, txHash, records } = await issueExpired(2);
    const byFile = await runJson('status', '--request', files[1]);
    expect(byFile).toMatchObject({
      code: 0,
      requests: [
        { inclusion: { status: 'included' }, execution: { status: 'expired' }, settlement: { status: 'open' } },
      ],
    });
    const byHash = await runJson('status', '--tx-hash', txHash.toString());
    expect(byHash.requests).toHaveLength(records.length);
    expect(byHash.requests[1]).toEqual(byFile.requests[0]);
    expect((await run('status', '--request', files[0])).text).toMatch(/call: expired[\s\S]*settlement: open/);
    expect(await run('status', '--tx-hash', TxHash.random().toString())).toMatchObject({ code: 4 });
  });

  it('says what is not known, without the keys of the RPCs', async () => {
    const { files } = await issueExpired(1);
    l2.node.getSyncedL1Timestamp.mockRejectedValue(new Error('Failed at http://user:secret@node'));
    const { code, text } = await run('status', '--json', '--request', files[0]);
    expect(code).toBe(4);
    expect(text).toContain('node-failed');
    expect(text).not.toContain('secret@');
    await expect(run('settle', '--request', files[0], '--private-key', '0x12')).rejects.toThrow(/key is not valid/);
  });

  it('does not use the file of another deployment', async () => {
    const { records, files } = await issueExpired(1);
    const [record] = records;
    const deployment = { ...record.deployment, vault: EthAddress.random() };
    await saveRequest(files[0], { ...record, deployment });
    await expect(run('settle', '--request', files[0], ...signer())).rejects.toThrow(/the deployment with vault/);
    await expect(run('status', '--request', files[0])).rejects.toThrow(/deployment/);
  });
});
