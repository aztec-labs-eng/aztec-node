import { createLogger } from '@aztec-labs/foundation/log';

import { getRelayTestServerConfigFromEnv } from './config.js';
import { RelayTestServer } from './server.js';

const log = createLogger('relay-testing:server');
const server = new RelayTestServer(getRelayTestServerConfigFromEnv(), log);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    log.info(`Stopping on ${signal}`);
    void server.stop();
  });
}

await server.start();
