import { getConfigFromMappings } from '@aztec-labs/foundation/config';

import { type SharedNodeConfig, sharedNodeConfigMappings } from './index.js';

describe('shared node config', () => {
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    env = process.env;
    process.env = {};
  });

  afterEach(() => {
    process.env = env;
  });

  it('defaults auto-shutdown to false', () => {
    const config = getConfigFromMappings<SharedNodeConfig>(sharedNodeConfigMappings);

    expect(config.enableAutoShutdown).toBe(false);
  });

  it('parses ENABLE_AUTO_SHUTDOWN', () => {
    process.env.ENABLE_AUTO_SHUTDOWN = 'true';

    const config = getConfigFromMappings<SharedNodeConfig>(sharedNodeConfigMappings);

    expect(config.enableAutoShutdown).toBe(true);
  });

  it('parses SYNC_MODE', () => {
    process.env.SYNC_MODE = 'force-snapshot';

    const config = getConfigFromMappings<SharedNodeConfig>(sharedNodeConfigMappings);

    expect(config.syncMode).toBe('force-snapshot');
  });

  it('rejects an unknown SYNC_MODE, naming the variable and the accepted values', () => {
    process.env.SYNC_MODE = 'snapshots';

    expect(() => getConfigFromMappings<SharedNodeConfig>(sharedNodeConfigMappings)).toThrow(
      /SYNC_MODE.*must be one of full, snapshot, force-snapshot/,
    );
  });
});
