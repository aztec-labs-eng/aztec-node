#!/usr/bin/env -S node --no-warnings
import { getEnv } from '@aztec-labs/foundation/config/env';
import { startHttpRpcServer } from '@aztec-labs/foundation/json-rpc/server';
import { createLogger } from '@aztec-labs/foundation/log';

import { createTXERpcServer } from '../rpc_server.js';

// Cap the native world-state thread pool before any import touches @aztec-labs/world-state.
// `MAX_WORLD_STATE_THREADS` reads HARDWARE_CONCURRENCY at module load and defaults to 16; the
// pool's worker threads inherit `process.env`, so setting the cap here covers every worker.
//
// CAVEAT: HARDWARE_CONCURRENCY is process-global — bb prove/verify, the LMDB reader pool, and
// the world-state native thread pool all read it. Safe at 2 today because TXE never proves or
// verifies and only performs light tree updates; raise it if that ever changes.
// eslint-disable-next-line no-restricted-properties -- sets a variable of the Node.js process
process.env.HARDWARE_CONCURRENCY ??= '2';

/**
 * Create and start a new TXE HTTP Server
 */
async function main() {
  const { TXE_PORT = 8080 } = getEnv();

  const logger = createLogger('txe:rpc');
  logger.info(`Setting up TXE...`);

  const txe = createTXERpcServer(logger);
  const httpServer = txe.then(({ server }) =>
    startHttpRpcServer(server, { host: '127.0.0.1', port: TXE_PORT, timeoutMs: 1e3 * 60 * 5 }),
  );

  // Registered before the TXE is set up, since setting it up already creates databases. `once`, so that sending the
  // same signal again ends the process right away should shutting down hang.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      logger.info(`Received ${signal}.`);
      void (async () => {
        try {
          // Stop listening first: until then, a TXE started next on the same port cannot bind it, and its clients
          // reach this one instead, which refuses new sessions.
          (await httpServer).close();
          await (await txe).shutdown();
        } catch (err) {
          logger.error('Failed to shut down cleanly', err);
        } finally {
          process.exit(0);
        }
      })();
    });
  }

  logger.info(`TXE listening on port ${(await httpServer).port}`);
}

main().catch(err => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
