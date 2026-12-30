import { type ConfigMappingsType, getConfigFromMappings, numberConfigHelper } from '@aztec-labs/foundation/config';

/** Where the server listens. */
export type RelayTestServerConfig = {
  port: number;
  host: string;
};

export const relayTestServerConfigMappings: ConfigMappingsType<RelayTestServerConfig> = {
  port: {
    env: 'RELAY_TEST_SERVER_PORT',
    description: 'Port of the server that resolves the arguments of test relay requests.',
    ...numberConfigHelper(8080),
  },
  host: {
    env: 'RELAY_TEST_SERVER_HOST',
    description: 'Address that the server listens on.',
    defaultValue: '0.0.0.0',
  },
};

/** Reads the configuration of the server from the environment. */
export function getRelayTestServerConfigFromEnv(): RelayTestServerConfig {
  return getConfigFromMappings(relayTestServerConfigMappings);
}
