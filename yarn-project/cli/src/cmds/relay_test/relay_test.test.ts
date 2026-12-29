import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { type RelayManifest, serializeRelayManifest } from '@aztec-labs/relay-lib';
import { makeRelayManifest } from '@aztec-labs/relay-lib/test';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { Buffer } from 'buffer';
import { Command } from 'commander';
import { mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import { type Server, createServer } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import { injectCommands } from './index.js';
import { describeWaiting } from './live_tests.js';

const L1_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const L2_KEY = `0x${'17'.repeat(32)}`;
const URL_KEY = 'key-of-the-url';
const ADMIN_KEY = 'key-of-the-admin';

describe('relay-test commands', () => {
  let directory: string;
  let output: string[];
  let help: string;
  let server: Server;
  let url: string;
  /** What the server gets in each request, and what it answers. */
  let respond: (body: { id: number; method: string }[], apiKey: string | undefined) => object[] | undefined;

  const makeProgram = () => {
    const program = new Command('aztec').exitOverride();
    program.configureOutput({ writeOut: text => (help += text), writeErr: text => output.push(text) });
    return injectCommands(program, message => output.push(message), createLogger('cli:test:relay-test'));
  };
  const run = (...args: string[]) => makeProgram().parseAsync(['node', 'aztec', ...args]);

  const runWith = async (manifest: Partial<RelayManifest>, name: string, ...args: string[]) => {
    const path = join(directory, 'manifest.json');
    await writeFile(path, serializeRelayManifest(await makeRelayManifest(manifest)));
    await run(
      ...['relay-test', name, '--manifest', path, '--directory', join(directory, 'state')],
      ...['--l1-rpc-urls', url, '--node-url', url, '--private-key', L1_KEY, '--l2-signing-key', L2_KEY],
      ...['--account', AztecAddress.fromNumberUnsafe(7).toString(), ...args],
    );
  };

  beforeAll(async () => {
    server = createServer((request, response) => {
      const handle = async () => {
        const chunks: string[] = [];
        for await (const chunk of request) {
          chunks.push((chunk as Buffer).toString());
        }
        const calls = [JSON.parse(chunks.join(''))].flat();
        const answers = respond(calls, request.headers['x-api-key']?.toString());
        response.writeHead(answers ? 200 : 500, { 'content-type': 'application/json' });
        response.end(answers ? JSON.stringify(answers) : `Failed at ${url} with ${ADMIN_KEY}`);
      };
      handle().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${URL_KEY}`;
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'relay-test-'));
    output = [];
    help = '';
    respond = () => undefined;
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
    for (const secret of [L1_KEY, L2_KEY, URL_KEY, ADMIN_KEY]) {
      expect(output.join('\n')).not.toContain(secret);
    }
  });

  afterAll(() => server?.close());

  it('only has help for those who know the command', async () => {
    await expect(run('--help')).rejects.toMatchObject({ code: 'commander.helpDisplayed' });
    expect(help).toContain('Usage: aztec');
    expect(help).not.toContain('relay-test');
    help = '';
    await expect(run('relay-test', '--help')).rejects.toMatchObject({ code: 'commander.helpDisplayed' });
    expect(help).toContain('Usage: aztec relay-test');
    for (const name of ['setup', 'balances', 'run', 'status', 'withdraw', 'report', 'collect']) {
      expect(help).toMatch(new RegExp(`^  ${name} `, 'm'));
    }
  });

  it('does not print the keys of the environment in the help', async () => {
    process.env.L2_SIGNING_KEY = L2_KEY;
    process.env.RELAY_TEST_ADMIN_API_KEY = ADMIN_KEY;
    try {
      await expect(run('relay-test', 'run', '--help')).rejects.toMatchObject({ code: 'commander.helpDisplayed' });
      await expect(run('relay-test', 'collect', '--help')).rejects.toMatchObject({ code: 'commander.helpDisplayed' });
      expect(help).toContain('RELAY_TEST_ADMIN_API_KEY');
      expect(help).not.toContain(L2_KEY);
      expect(help).not.toContain(ADMIN_KEY);
    } finally {
      delete process.env.L2_SIGNING_KEY;
      delete process.env.RELAY_TEST_ADMIN_API_KEY;
    }
  });

  it.each([
    ['is for real use', { factoryKind: 'production', l1ChainId: 11155111 }, []],
    ['is on L1 mainnet', { factoryKind: 'development' }, []],
    ['set how much ETH', { factoryKind: 'development' }, ['--mainnet', '--max-eth', '1']],
  ] as const)('sends nothing, and says: %s', async (message, manifest, args) => {
    const requests: string[] = [];
    respond = calls => void requests.push(...calls.map(({ method }) => method));
    await expect(runWith(manifest, 'setup', '--server-host', 'relay.test', ...args)).rejects.toThrow(message);
    // It says what it was about to use.
    expect(output.join('\n')).toContain(`L1 chain ${'l1ChainId' in manifest ? manifest.l1ChainId : 1}`);
    expect(requests).toEqual([]);
    expect(await readdir(directory)).toEqual(['manifest.json']);
  });

  it('tells what to do about a transaction only if its fee is too low', () => {
    const waiting = { name: 'mint:0', hash: '0xaa', nonce: 7, maxFeePerGas: 4_000_000_000n } as const;
    const account = EthAddress.fromNumber(9);
    const low = describeWaiting({ ...waiting, baseFeePerGas: 5_000_000_000n }, account).join(' ');
    expect(low).toContain('up to 4 gwei, and the base fee is 5');
    expect(low).toContain(`from ${account} with nonce 7`);
    expect(describeWaiting({ ...waiting, baseFeePerGas: 1n }, account).join(' ')).not.toContain('nonce');
  });

  it('does not say the URLs or the keys when a node fails', async () => {
    const error = await runWith({ factoryKind: 'development', l1ChainId: 11155111 }, 'balances').catch(err => err);
    expect(error.message).toContain('status 500');
    expect(error.cause).toBeUndefined();
    output.push(error.stack);
  });

  it.each([
    [['run', 'other'], 'There is no scenario other'],
    [['run', 'exit', '--app', 'other'], 'There is no app other'],
    [['run', 'http', '--server-scenario', 'other'], 'The server has no scenario other'],
    [['setup', '--server-host', 'relay.test', '--deposit', 'other=5'], 'There is no app other'],
    [['setup', '--server-host', 'relay.test', '--deposit', 'vanilla'], 'It is not an amount'],
    [['setup', '--server-host', 'relay.test', '--deposit', 'http=5', 'http=6'], 'only one deposit'],
  ])('checks what it gets before anything else: %j', async ([name, ...args], message) => {
    await expect(runWith({ factoryKind: 'development' }, name, ...args)).rejects.toThrow(message);
  });

  it('waits until a relayer says that it has nothing left to collect', async () => {
    const collect = (key: string) =>
      run('relay-test', 'collect', '--admin-url', url, '--admin-api-key', key, '--timeout', '1');
    let hasCollected = false;
    respond = (calls, apiKey) =>
      apiKey === ADMIN_KEY
        ? calls.map(({ id, method }) => {
            hasCollected ||= method === 'relayer_collectPending';
            const completion = hasCollected ? 'done' : 'unknown';
            const pending = { completion, problems: [], collectible: { amount: hasCollected ? '0' : '5' } };
            return { jsonrpc: '2.0', id, result: method.endsWith('getPendingCollection') ? pending : { status: 'ok' } };
          })
        : undefined;
    await collect(ADMIN_KEY);
    expect(hasCollected).toBe(true);
    expect(output.at(-1)).toContain('nothing left');
  }, 60_000);
});
