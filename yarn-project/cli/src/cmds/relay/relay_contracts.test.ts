import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import type { L1ContractAddresses } from '@aztec-labs/ethereum/l1-contract-addresses';
import { type Anvil, EthCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { createLogger, getLogLevel, registerLoggingStream, setLogLevel } from '@aztec-labs/foundation/log';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { RelayCheck } from '@aztec-labs/relay-deployment';
import { parseLedgerArtifact } from '@aztec-labs/relay-deployment/ledger';
import { parseRelayManifest, serializeRelayManifest } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';
import { Command } from 'commander';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { type Server, createServer } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { Writable } from 'stream';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { injectCommands } from './index.js';
import { getLedgerArtifactPath, getReleaseProtocol } from './shared.js';

const OWNER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const RPC_KEY = 'key-of-the-rpc';
const NODE_PATH = '/key-of-the-node';

// Runs the commands as a user would, against the contracts of a rollup on anvil, through an RPC whose URL is a secret.
describe('relay-contracts commands', () => {
  let anvil: Anvil;
  let cheatCodes: EthCheatCodes;
  let l1: L1ContractAddresses;
  let rollupVersion: number;
  let server: Server;
  let rpcUrl: string;
  /** Methods for which the RPC fails, after taking the request or before. */
  const failing = new Map<string, 'after' | 'before'>();

  let nodeUrl: string;
  let nodeInfo: object;
  /** How many of the next requests to the L2 node fail. */
  let nodeFailures: number;

  let directory: string;
  let manifestPath: string;
  let key: string;
  let account: EthAddress;
  let output: string[];

  const run = async (name: string, ...args: string[]) => {
    const program = new Command('aztec').exitOverride();
    injectCommands(program, message => output.push(message), createLogger('cli:test:relay'));
    const urls = ['--l1-rpc-urls', rpcUrl];
    await program.parseAsync(['node', 'aztec', 'relay-contracts', name, ...urls, ...args]);
  };

  const prepare = (path = manifestPath) =>
    run(
      'prepare',
      ...['--l1-chain-id', `${foundry.id}`],
      ...['--factory', 'development'],
      ...['--rollup', l1.rollupAddress.toString()],
      ...['--governance', l1.governanceAddress.toString()],
      ...['--registry-address', l1.registryAddress.toString()],
      ...['--manifest', path],
    );

  const deploy = () => run('deploy', '--private-key', key, '--manifest', manifestPath);

  const deployLedger = (...args: string[]) =>
    run('deploy-ledger', '--manifest', manifestPath, '--node-url', nodeUrl, ...args);

  const makeNodeInfo = (rollupAddress: EthAddress) => ({
    nodeVersion: '1.0.0',
    l1ChainId: foundry.id,
    rollupVersion,
    l1ContractAddresses: { ...l1, rollupAddress },
    protocolContractAddresses: {
      classRegistry: AztecAddress.fromNumberUnsafe(3),
      feeJuice: AztecAddress.fromNumberUnsafe(5),
      instanceRegistry: AztecAddress.fromNumberUnsafe(2),
      multiCallEntrypoint: AztecAddress.fromNumberUnsafe(4),
    },
    realProofs: false,
    txsLimits: { gas: { daGas: 1, l2Gas: 1 } },
  });

  const verify = async (...args: string[]) => {
    output.length = 0;
    await run('verify', '--json', '--registry-address', l1.registryAddress.toString(), ...args);
    return JSON.parse(output.join('\n')) as RelayCheck[];
  };

  const readManifest = async () => parseRelayManifest(await readFile(manifestPath, 'utf8'));

  beforeAll(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    ({ l1ContractAddresses: l1, rollupVersion } = await deployAztecL1Contracts(started.rpcUrl, OWNER_KEY, foundry.id, {
      ...DefaultL1ContractsConfig,
      ...getReleaseProtocol(),
      genesisArchiveRoot: Fr.random(),
      realVerifier: false,
    }));

    server = createServer((request, response) => {
      const handle = async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(chunk);
        }
        const body = Buffer.concat(chunks).toString();
        if (request.url === NODE_PATH) {
          // An L2 node that does not have the ledger.
          const calls: { id: number; method: string }[] = JSON.parse(body);
          const status = nodeFailures-- > 0 ? 500 : 200;
          response.writeHead(status, { 'content-type': 'application/json' });
          const answers = calls.map(({ id, method }) => ({
            jsonrpc: '2.0',
            id,
            result: method.endsWith('getNodeInfo') ? nodeInfo : null,
          }));
          response.end(jsonStringify(status === 200 ? answers : { error: { message: `Failed at ${nodeUrl}` } }));
          return;
        }
        const failure = [...failing].find(([method]) => body.includes(`"${method}"`))?.[1];
        const answer =
          failure !== 'before' &&
          (await fetch(started.rpcUrl, { method: 'POST', body, headers: { 'content-type': 'application/json' } }));
        response.writeHead(failure || !answer ? 500 : 200, { 'content-type': 'application/json' });
        response.end(failure || !answer ? `Failed at ${rpcUrl}` : await answer.text());
      };
      handle().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    nodeUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${NODE_PATH}`;
    rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${RPC_KEY}`;
  });

  beforeEach(async () => {
    failing.clear();
    nodeFailures = 0;
    nodeInfo = makeNodeInfo(l1.rollupAddress);
    output = [];
    directory = await mkdtemp(join(tmpdir(), 'relay-contracts-'));
    manifestPath = join(directory, 'manifest.json');
    key = generatePrivateKey();
    account = EthAddress.fromString(privateKeyToAddress(key as `0x${string}`));
    await cheatCodes.setBalance(account, 10n ** 20n);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    await anvil?.stop();
  });

  it('prepares, deploys and verifies, without printing or saving secrets', async () => {
    await prepare();
    expect((await readManifest()).transaction).toBeUndefined();
    await deploy();
    const deployGuard = () => run('deploy-guard', '--private-key', OWNER_KEY, '--manifest', manifestPath);
    await expect(deployGuard()).rejects.toThrow(/The proof forwarder is not at/);
    await run('deploy-forwarder', '--private-key', OWNER_KEY, '--manifest', manifestPath);
    const manifest = await readManifest();
    expect(manifest.transaction).toBeDefined();
    expect(manifest.proofForwarder).toBeDefined();
    const expectNoSecrets = async () => {
      const printed = output.join('\n') + (await readFile(manifestPath, 'utf8'));
      for (const secret of [RPC_KEY, key.slice(2), OWNER_KEY.slice(2)]) {
        expect(printed).not.toContain(secret);
      }
    };
    await expectNoSecrets();

    await expect(verify('--manifest', manifestPath, '--new')).rejects.toThrow(/Failed checks: finality/);
    await deployGuard();
    const { submissionGuard } = await readManifest();
    expect(submissionGuard).toBeDefined();
    expect(output.join('\n')).toContain(submissionGuard!.toString());
    await expectNoSecrets();
    await cheatCodes.mine(2);
    const checks = await verify('--manifest', manifestPath, '--new');
    expect(checks.filter(({ status }) => status === 'failed')).toEqual([]);
    const { vault } = manifest;
    await expect(verify('--vault', vault.toString())).rejects.toThrow(/does not know the vault/);
    const fromVault = await verify('--vault', vault.toString(), '--from-block', '1');
    expect(fromVault.find(({ name }) => name === 'ledger instance')?.status).toEqual('passed');
  });

  it('has to be told which factory to use, and says which one it is', async () => {
    const args = ['--rollup', l1.rollupAddress.toString(), '--governance', l1.governanceAddress.toString()];
    const options = [...args, '--l1-chain-id', `${foundry.id}`, '--manifest', manifestPath];
    await expect(run('prepare', ...options)).rejects.toThrow(/--factory/);
    await expect(run('prepare', '--factory', 'other', ...options)).rejects.toThrow(/production, development/);

    await run('prepare', '--factory', 'production', ...options);
    expect(output.at(-1)).toMatch(/PRODUCTION factory/);
    expect((await readManifest()).factoryKind).toEqual('production');
    await rm(manifestPath);
    await prepare();
    expect(output.at(-1)).toMatch(/DEVELOPMENT factory.*only for tests/);
    output.length = 0;
    await deploy();
    expect(output[0]).toMatch(/DEVELOPMENT factory/);
  });

  it('keeps the compiled ledger next to the manifest, and does not deploy with another one', async () => {
    await prepare();
    const path = getLedgerArtifactPath(manifestPath);
    const saved = await readFile(path);
    expect((await parseLedgerArtifact(saved, await readManifest())).name).toEqual('RelayLedger');

    await writeFile(path, saved.subarray(0, 100));
    await expect(deploy()).rejects.toThrow(/does not have the compiled ledger of the manifest/);
    await rm(path);
    await deploy();
    expect(await readFile(path)).toEqual(saved);
  });

  it('needs another manifest if somebody else takes its addresses', async () => {
    await prepare();
    const others = join(directory, 'others.json');
    const text = await readFile(manifestPath, 'utf8');
    await writeFile(others, text.replaceAll(l1.governanceAddress.toString(), EthAddress.random().toString()));
    await run('deploy', '--private-key', OWNER_KEY, '--manifest', others);
    await cheatCodes.mine(2);
    await expect(deploy()).rejects.toThrow(/Prepare another manifest/);
    await expect(deployLedger()).rejects.toThrow(/Failed checks: governance/);

    const taken = await readManifest();
    await rm(manifestPath);
    await prepare();
    await deploy();
    expect((await readManifest()).vault).not.toEqual(taken.vault);
  });

  it('does not replace a manifest', async () => {
    await prepare();
    const before = await readFile(manifestPath, 'utf8');
    await cheatCodes.mine();
    await expect(prepare()).rejects.toThrow(/exists already/);
    expect(await readFile(manifestPath, 'utf8')).toEqual(before);
  });

  it('goes on with the same deployment after a failure at any step', async () => {
    await prepare();
    const { vault } = await readManifest();

    // The RPC never answers what happened with the transaction, but it takes it.
    failing.set('eth_sendRawTransaction', 'after');
    failing.set('eth_getLogs', 'before');
    await expect(deploy()).rejects.toThrow();
    expect((await readManifest()).transaction).toBeUndefined();

    failing.clear();
    await deploy();
    const deployed = await readManifest();
    expect(deployed.vault).toEqual(vault);
    expect(deployed.transaction).toBeDefined();
    await deploy();
    expect(await readManifest()).toEqual(deployed);
    // The factory can already be there, from another test.
    const sent = BigInt(await cheatCodes.rpcCall('eth_getTransactionCount', [account.toString(), 'latest']));
    expect(sent).toBeLessThanOrEqual(2n);
  });

  it('does not print the URL of an RPC that fails', async () => {
    await prepare();
    for (const method of ['eth_chainId', 'eth_getCode', 'eth_simulateV1', 'eth_sendRawTransaction']) {
      failing.clear();
      failing.set(method, 'before');
      const error = await deploy().catch(err => err);
      expect(error).toBeInstanceOf(Error);
      expect(`${error.message}${error.stack}${error.cause}`).not.toContain(RPC_KEY);
    }

    failing.clear();
    await deploy();
    failing.set('eth_sendRawTransaction', 'before');
    const args = ['--private-key', OWNER_KEY, '--manifest', manifestPath];
    const error = await run('deploy-forwarder', ...args).catch(err => err);
    expect(error).toBeInstanceOf(Error);
    expect(`${error.message}${error.stack}${error.cause}`).not.toContain(RPC_KEY);
  });

  it.each([
    ['private key', '--private-key', 'not-a-private-key'],
    ['mnemonic', '--mnemonic', 'not a mnemonic'],
  ])('does not print a wrong %s', async (name, option, value) => {
    await prepare();
    const error = await run('deploy', option, value, '--manifest', manifestPath).catch(err => err);
    expect(error.message).toMatch(new RegExp(`The ${name} is not valid`));
    expect(`${error.stack}${output.join()}`).not.toContain(value);
  });

  it('only lets the ledger be deployed once the L1 contracts are final and right', async () => {
    await prepare();
    await expect(deployLedger()).rejects.toThrow(/Failed checks: transaction, .*vault code/);
    await deploy();
    await expect(deployLedger()).rejects.toThrow(/Failed checks: finality/);
    await cheatCodes.mine(2);
    await deployLedger();
    expect(output.at(-1)).toMatch(/The ledger can be deployed/);
    const error = await deployLedger('--secret-key', 'not-a-secret-key').catch(err => err);
    expect(error.message).toMatch(/secret key of the L2 account is not valid/);
  });

  it('does not log or print the URL of an L2 node that fails', async () => {
    const logs: string[] = [];
    const level = getLogLevel();
    const stream = new Writable({
      write(chunk, _encoding, done) {
        logs.push(String(chunk));
        done();
      },
    });
    await prepare();
    await deploy();
    await cheatCodes.mine(2);
    registerLoggingStream(stream);
    setLogLevel('trace');
    try {
      nodeFailures = 1;
      await deployLedger();
      expect(output.at(-1)).toMatch(/The ledger can be deployed/);
      nodeFailures = 100;
      const error = await deployLedger().catch(err => err);
      expect(error).toBeInstanceOf(Error);
      expect(`${error.stack}${output.join()}`).not.toContain(NODE_PATH);
    } finally {
      setLogLevel(level);
    }
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.filter(line => line.includes(NODE_PATH))).toEqual([]);
  });

  it('does not say that a ledger can be deployed through the node of another rollup', async () => {
    await prepare();
    await deploy();
    await cheatCodes.mine(2);
    nodeInfo = makeNodeInfo(EthAddress.random());
    await expect(deployLedger()).rejects.toThrow(/The node is for rollup/);
  });

  it('adds to the manifest what it did, after a write that stopped or by another command at once', async () => {
    await prepare();
    await deploy();
    const withoutForwarder = await readFile(manifestPath, 'utf8');
    await writeFile(`${manifestPath}.tmp`, 'left by a write that stopped');

    const { transaction, ...prepared } = await parseRelayManifest(withoutForwarder);
    await writeFile(manifestPath, serializeRelayManifest(prepared));
    const deployForwarder = run('deploy-forwarder', '--private-key', OWNER_KEY, '--manifest', manifestPath);
    await Promise.all([deployForwarder, deploy()]);
    const manifest = await readManifest();
    expect(manifest.transaction).toEqual(transaction);
    expect(manifest.proofForwarder).toBeDefined();
  });

  it('does not change a file that got the manifest of another deployment while it waited', async () => {
    // So that the factory is there, and the only transaction that the command sends later is the deployment.
    const first = join(directory, 'first.json');
    await prepare(first);
    await run('deploy', '--private-key', OWNER_KEY, '--manifest', first);
    await prepare();
    const text = await readFile(manifestPath, 'utf8');
    const others = text.replaceAll(l1.governanceAddress.toString(), EthAddress.random().toString());
    const getPendingNonce = async () =>
      Number(await cheatCodes.rpcCall('eth_getTransactionCount', [account.toString(), 'pending']));
    await cheatCodes.setAutomine(false);
    try {
      const deployment = expect(deploy()).rejects.toThrow(/another deployment/);
      await retryUntil(async () => (await getPendingNonce()) === 1, 'deployment sent', 10, 0.05);
      await writeFile(manifestPath, others);
      await cheatCodes.mine();
      await deployment;
    } finally {
      await cheatCodes.setAutomine(true);
    }
    expect(await readFile(manifestPath, 'utf8')).toEqual(others);
  });

  it('says what to do if a command was killed while it changed the manifest, and then goes on', async () => {
    await prepare();
    const before = await readFile(manifestPath, 'utf8');
    const lockPath = `${manifestPath}.lock`;
    await writeFile(lockPath, before.slice(0, 100));

    const error = await deploy().catch(err => err);
    expect(error.message).toContain(lockPath);
    expect(error.message).toMatch(/delete that file, and run this again/);
    expect(await readFile(manifestPath, 'utf8')).toEqual(before);

    await rm(lockPath);
    await deploy();
    expect((await readManifest()).transaction).toBeDefined();
  });

  it('does not use any key by default', async () => {
    await prepare();
    await expect(run('deploy', '--manifest', manifestPath)).rejects.toThrow(/either a private key or a mnemonic/);
  });

  it('rejects a manifest that was changed', async () => {
    await prepare();
    const text = await readFile(manifestPath, 'utf8');
    const { vault } = await readManifest();
    await writeFile(manifestPath, text.replaceAll(vault.toString(), EthAddress.random().toString()));
    await expect(deploy()).rejects.toThrow(/manifest of the relay deployment is not valid/);
  });

  it('rejects an address with a wrong checksum', async () => {
    const mistyped = '0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
    const args = ['--rollup', mistyped, '--governance', mistyped, '--manifest', manifestPath];
    await expect(run('prepare', '--factory', 'development', ...args)).rejects.toThrow(/checksum is wrong/);
  });
});
