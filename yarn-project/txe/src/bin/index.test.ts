import { retryFastUntil, retryUntil } from '@aztec-labs/foundation/retry';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

// @dependency ./index.ts, ../worker.ts
const TXE_BIN = fileURLToPath(new URL('../../dest/bin/index.js', import.meta.url));

describe('TXE server', () => {
  let tempDir: string;
  let txe: ChildProcess;
  let agents: Agent[];

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'txe-server-test-'));
    agents = [];
  });

  afterEach(async () => {
    agents.forEach(agent => agent.destroy());
    if (txe.exitCode === null && txe.signalCode === null) {
      txe.kill('SIGKILL');
      await once(txe, 'exit');
    }
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
  });

  /** Starts a TXE that creates its temporary files in `tempDir`; `env` adds to its environment. */
  const spawnTXE = (workers: string, env: NodeJS.ProcessEnv = {}) => {
    const { JEST_WORKER_ID: _, ...inherited } = process.env;
    txe = spawn(process.execPath, ['--no-warnings', TXE_BIN], {
      env: { ...inherited, TMPDIR: tempDir, TXE_PORT: '0', TXE_WORKERS: workers, LOG_LEVEL: 'info', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  };

  /** Starts a TXE as {@link spawnTXE} does, and returns the port it listens on. */
  const startTXE = async (workers: string, env: NodeJS.ProcessEnv = {}): Promise<number> => {
    spawnTXE(workers, env);
    let output = '';
    return await new Promise((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        const port = /TXE listening on port (\d+)/.exec(output)?.[1];
        if (port !== undefined) {
          resolve(Number(port));
        }
      };
      txe.stdout!.on('data', onData);
      txe.stderr!.on('data', onData);
      txe.on('exit', () => reject(new Error(`TXE exited before listening:\n${output}`)));
    });
  };

  /**
   * Makes a foreign call on a connection that stays open afterwards, since closing it disposes of the session, and
   * returns the JSON-RPC response.
   */
  const sendCall = async (port: number, sessionId: number) => {
    const agent = new Agent({ keepAlive: true });
    agents.push(agent);
    const req = request({
      port,
      host: '127.0.0.1',
      method: 'POST',
      agent,
      headers: { 'content-type': 'application/json' },
    });
    const call = {
      ['session_id']: sessionId,
      function: 'aztec_txe_getNextBlockNumber',
      ['root_path']: '',
      ['package_name']: '',
      inputs: [],
    };
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resolve_foreign_call', params: [call] }));
    const [response] = await once(req, 'response');
    return JSON.parse(await text(response));
  };

  const callOracle = async (port: number, sessionId: number) => {
    expect(await sendCall(port, sessionId)).toEqual(expect.objectContaining({ result: expect.anything() }));
  };

  /** Lists the kinds of database on disk, by the name of their directory without its random suffix. */
  const listDatabases = async () => {
    const entries = await readdir(tempDir, { withFileTypes: true });
    return entries.flatMap(entry => (entry.isDirectory() ? [entry.name.replace(/-\w+$/, '')] : []));
  };

  const listWorldStates = async () => (await listDatabases()).filter(name => name === 'aztec-world-state');

  it.each(['1', '2'])('deletes every database when stopped in the middle of tests (TXE_WORKERS=%s)', async workers => {
    const port = await startTXE(workers);
    await Promise.all([1, 2, 3].map(sessionId => callOracle(port, sessionId)));
    expect(await listWorldStates()).toHaveLength(3);

    txe.kill('SIGTERM');

    expect(await once(txe, 'exit')).toEqual([0, null]);
    expect(await listDatabases()).toEqual([]);
  });

  it.each(['1', '2'])(
    'deletes every database when stopped while sessions are being created (TXE_WORKERS=%s)',
    async workers => {
      const port = await startTXE(workers);
      const responses = [1, 2, 3].map(sessionId => sendCall(port, sessionId));
      await retryUntil(async () => (await listWorldStates()).length === 3, 'session creations to start', 10, 0.01);

      txe.kill('SIGTERM');

      expect(await once(txe, 'exit')).toEqual([0, null]);
      expect(await listDatabases()).toEqual([]);
      await Promise.allSettled(responses);
    },
  );

  it.each(['1', '2'])('deletes every database when stopped while setting up (TXE_WORKERS=%s)', async workers => {
    spawnTXE(workers);
    await retryUntil(
      async () => (await listDatabases()).includes('txe-shared-contracts'),
      'shared contract store to be created',
      10,
      0.01,
    );

    txe.kill('SIGTERM');

    expect(await once(txe, 'exit')).toEqual([0, null]);
    expect(await listDatabases()).toEqual([]);
  });

  it.each(['1', '2'])(
    'deletes the world state of a session that could not be created (TXE_WORKERS=%s)',
    async workers => {
      const port = await startTXE(workers, { BB_AVM_SIM_PATH: '/nonexistent/bb-avm-sim' });

      expect(await sendCall(port, 1)).toEqual(expect.objectContaining({ error: expect.anything() }));
      expect(await listWorldStates()).toEqual([]);
    },
  );

  it.each(['1', '2'])('deletes the databases of a test that ended (TXE_WORKERS=%s)', async workers => {
    const port = await startTXE(workers);
    await callOracle(port, 1);
    expect(await listWorldStates()).toHaveLength(1);

    agents[0].destroy();

    await retryFastUntil(async () => (await listWorldStates()).length === 0, 'world state to be deleted');
    expect(await listDatabases()).toEqual(['txe-shared-contracts']);
  });
});
