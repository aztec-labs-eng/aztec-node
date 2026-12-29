import { aztecNodeConfigMappings } from '@aztec-labs/aztec-node/config';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DEFAULT_P2P_PORT } from '@aztec-labs/p2p/config';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { Command } from 'commander';

import { aztecStartOptions } from './aztec_start_options.js';
import { addOptions, extractRelevantOptions } from './util.js';

function buildCommandWith(categories: (keyof typeof aztecStartOptions)[]): Command {
  const cmd = new Command('start');
  for (const cat of categories) {
    addOptions(cmd, aztecStartOptions[cat]);
  }
  return cmd;
}

describe('aztec_start_options commander integration', () => {
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    env = process.env;
    process.env = {};
  });

  afterEach(() => {
    process.env = env;
  });

  it('maps simple flags to expected option keys', () => {
    const cmd = buildCommandWith(['API', 'MISC']);
    cmd.parse(['node', 'cli', '--network', 'testnet', '--port', '1234']);
    const opts = cmd.opts();
    expect(opts.network).toBe('testnet');
    expect(opts.port).toBe(1234);
  });

  it('reads from the env', () => {
    process.env.NETWORK = 'testnet';
    const cmd = buildCommandWith(['API', 'MISC']);
    cmd.parse(['node', 'cli', '--port', '1234']);
    const opts = cmd.opts();
    expect(opts.network).toBe('testnet');
    expect(opts.port).toBe(1234);
  });

  it('maps namespaced flags to dotted keys', () => {
    const cmd = buildCommandWith(['P2P SUBSYSTEM']);
    cmd.parse(['node', 'cli', '--p2p.listenAddress', '1.2.3.4']);
    const opts = cmd.opts();
    expect(opts['p2p.listenAddress']).toBe('1.2.3.4');
  });

  it('has the relayer off by default and lets a flag or the environment enable it', () => {
    const isEnabled = (...args: string[]) => {
      const cmd = buildCommandWith(['RELAYER']);
      cmd.parse(['node', 'cli', ...args]);
      return cmd.opts().relayerEnabled;
    };
    expect(isEnabled()).toBe(false);
    expect(isEnabled('--relayer-enabled')).toBe(true);

    process.env.RELAYER_ENABLED = 'true';
    expect(isEnabled()).toBe(true);
    expect(isEnabled('--relayer-enabled', 'false')).toBe(false);
  });

  it('tells an operator with an empty list of apps, hosts or portals from one without a list', () => {
    const getLists = (...args: string[]) => {
      const cmd = buildCommandWith(['RELAYER']);
      cmd.parse(['node', 'cli', ...args]);
      const config = extractRelevantOptions(cmd.opts(), aztecNodeConfigMappings, 'node');
      const { relayerAllowedApps, proverLatencyTipsAllowedApps, relayerAllowedHttpHosts, relayerAllowedOxidePortals } =
        config;
      return [relayerAllowedApps, proverLatencyTipsAllowedApps, relayerAllowedHttpHosts, relayerAllowedOxidePortals];
    };
    const [app, other] = [5, 6].map(AztecAddress.fromNumberUnsafe);
    const portal = EthAddress.random();
    const unset = undefined;
    expect(getLists()).toEqual([unset, unset, unset, unset]);
    expect(getLists('--relayer.relayerAllowedApps', '')).toEqual([[], unset, unset, unset]);
    expect(getLists('--relayer.proverLatencyTipsAllowedApps', `${app},${other}`)).toEqual([
      unset,
      [app, other],
      unset,
      unset,
    ]);
    expect(getLists('--relayer.relayerAllowedHttpHosts', '')).toEqual([unset, unset, [], unset]);
    expect(getLists('--relayer.relayerAllowedOxidePortals', '')).toEqual([unset, unset, unset, []]);

    process.env.RELAYER_ALLOWED_APPS = '';
    process.env.PROVER_LATENCY_TIPS_ALLOWED_APPS = ' , ';
    process.env.RELAYER_ALLOWED_HTTP_HOSTS = '';
    process.env.RELAYER_ALLOWED_OXIDE_PORTALS = '';
    expect(getLists()).toEqual([[], [], [], []]);
    expect(getLists('--relayer.relayerAllowedApps', app.toString())).toEqual([[app], [], [], []]);
    expect(getLists('--relayer.relayerAllowedOxidePortals', portal.toString())).toEqual([[], [], [], [portal]]);
  });

  it('passes the relayer flags to the config of the node', () => {
    const [vault, payee, publisher] = [1, 2, 3].map(() => EthAddress.random());
    process.env.RELAYER_PAYEE_ADDRESS = payee.toString();
    const cmd = buildCommandWith(['RELAYER']);
    cmd.parse([
      ...['node', 'cli', '--relayer-enabled'],
      ...['--relayer.relayerVaultAddress', vault.toString()],
      ...['--relayer.relayerPublisherAddresses', publisher.toString()],
      ...['--relayer.relayerExecutionRoute', 'ordinary'],
      ...['--relayer.relayerMinProfitWei', '1000000000000000000'],
      ...['--relayer.relayerExecutionAuthorityIds', '0,2'],
      ...['--relayer.relayerMaxInFlightWei', '2000000000000000000'],
    ]);
    expect(extractRelevantOptions(cmd.opts(), aztecNodeConfigMappings, 'node')).toMatchObject({
      relayerEnabled: true,
      relayerVaultAddress: vault,
      relayerPayeeAddress: payee,
      relayerPublisherAddresses: [publisher],
      relayerExecutionRoute: 'ordinary',
      relayerMinProfitWei: 10n ** 18n,
      relayerExecutionAuthorityIds: [0, 2],
      relayerMaxInFlightWei: 2n * 10n ** 18n,
    });
  });

  it('lets a flag of the relayer turn off the fast mode, which is on if nothing says otherwise', () => {
    const getFast = (...flags: string[]) => {
      const cmd = buildCommandWith(['RELAYER']);
      cmd.parse(['node', 'cli', ...flags]);
      return extractRelevantOptions(cmd.opts(), aztecNodeConfigMappings, 'node').relayerPrivateRpcFast;
    };
    expect(getFast()).toBeUndefined();
    expect(getFast('--relayer.relayerPrivateRpcFast', 'false')).toBe(false);
    expect(getFast('--relayer.relayerPrivateRpcFast', 'true')).toBe(true);
  });

  it('reads in how many blocks a private endpoint can include each execution of the relayer', () => {
    const cmd = buildCommandWith(['RELAYER']);
    cmd.parse(['node', 'cli', '--relayer.relayerPrivateRpcMaxBlocks', '1']);
    const options = extractRelevantOptions(cmd.opts(), aztecNodeConfigMappings, 'node');
    expect(options.relayerPrivateRpcMaxBlocks).toBe(1);
  });

  it('does not take an empty flag of the relayer for one that is not there', () => {
    const parse = (...flags: string[]) => {
      const cmd = buildCommandWith(['RELAYER']);
      cmd.parse(['node', 'cli', ...flags]);
      return extractRelevantOptions(cmd.opts(), aztecNodeConfigMappings, 'node');
    };
    expect(parse().relayerPrivateRpcUrl).toBeUndefined();
    expect(parse('--relayer.relayerPrivateRpcUrl', '').relayerPrivateRpcUrl!.getValue()).toBe('');
    for (const flag of ['relayerMinProfitWei', 'relayerPartialProofsMinProfitWei']) {
      expect(() => parse(`--relayer.${flag}`, '')).toThrow('MIN_PROFIT_WEI is empty');
    }

    process.env.RELAYER_PRIVATE_RPC_URL = '';
    expect(parse().relayerPrivateRpcUrl!.getValue()).toBe('');
  });

  it('parses array values for comma-separated flags', () => {
    const cmd = buildCommandWith(['ETHEREUM']);
    cmd.parse(['node', 'cli', '--l1-rpc-urls', 'http://a, http://b']);
    const opts = cmd.opts();
    expect(opts.l1RpcUrls).toEqual(['http://a', 'http://b']);
  });

  it('parses the RPC CORS allowed origins flag', () => {
    const cmd = buildCommandWith(['API']);
    cmd.parse(['node', 'cli', '--rpc-cors-allowed-origins', 'https://app1.example.com, https://app2.example.com']);

    expect(cmd.opts().rpcCorsAllowedOrigins).toEqual(['https://app1.example.com', 'https://app2.example.com']);
  });

  it('parses RPC CORS allowed headers from the environment', () => {
    process.env.RPC_CORS_ALLOWED_HEADERS = 'content-type, x-api-key';
    const cmd = buildCommandWith(['API']);
    cmd.parse(['node', 'cli']);

    expect(cmd.opts().rpcCorsAllowedHeaders).toEqual(['content-type', 'x-api-key']);
  });

  it('parses RPC HTTP timeouts from the environment', () => {
    process.env.RPC_HTTP_KEEP_ALIVE_TIMEOUT_MS = '65000';
    process.env.RPC_HTTP_HEADERS_TIMEOUT_MS = '66000';
    const cmd = buildCommandWith(['API']);
    cmd.parse(['node', 'cli']);

    expect(cmd.opts().rpcHttpKeepAliveTimeoutMs).toBe(65_000);
    expect(cmd.opts().rpcHttpHeadersTimeoutMs).toBe(66_000);
  });

  it('uses the Node.js defaults for RPC HTTP timeouts', () => {
    const cmd = buildCommandWith(['API']);
    cmd.parse(['node', 'cli']);

    expect(cmd.opts().rpcHttpKeepAliveTimeoutMs).toBe(5_000);
    expect(cmd.opts().rpcHttpHeadersTimeoutMs).toBe(60_000);
  });

  it('enables public credentialed CORS from the environment', () => {
    process.env.RPC_CORS_ALLOW_ANY_ORIGIN = 'true';
    const cmd = buildCommandWith(['API']);
    cmd.parse(['node', 'cli']);

    expect(cmd.opts().rpcCorsAllowAnyOrigin).toBe(true);
  });

  it('parses SecretValue arrays from env for ETHEREUM consensus keys', () => {
    process.env.L1_CONSENSUS_HOST_API_KEYS = 'k1, k2';
    const cmd = buildCommandWith(['ETHEREUM']);
    cmd.parse(['node', 'cli']);
    const opts = cmd.opts();
    const keys = opts.l1ConsensusHostApiKeys as SecretValue<string>[];
    expect(Array.isArray(keys)).toBe(true);
    expect(keys.map(k => k.getValue())).toEqual(['k1', 'k2']);
  });

  it('does not set l1RpcUrls and l1ChainId by default', () => {
    const cmd = buildCommandWith(['ETHEREUM']);
    cmd.parse(['node', 'cli']);
    const opts = cmd.opts();
    expect(opts.l1ChainId).toBeUndefined();
    expect(opts.l1RpcUrls).toBeUndefined();
  });

  it('uses defaults when flags are missing (numeric defaults)', () => {
    const cmd = buildCommandWith(['API']);
    cmd.parse(['node', 'cli']);
    const opts = cmd.opts();
    expect(opts.port).toBe(8080);
    expect(opts.adminPort).toBe(8880);
  });

  it('uses environment variables when flags are missing', () => {
    process.env.AZTEC_PORT = '9090';
    const cmd = buildCommandWith(['API']);
    cmd.parse(['node', 'cli']);
    const opts = cmd.opts();
    // Parsed through parseVal into a number
    expect(opts.port).toBe(9090);
    expect(typeof opts.port).toBe('number');
  });

  it('respects TEST_ACCOUNTS env var for local network', () => {
    process.env.TEST_ACCOUNTS = 'false';
    const cmd = buildCommandWith(['LOCAL_NETWORK']);
    cmd.parse(['node', 'cli']);
    const opts = cmd.opts();
    expect(opts['localNetwork.testAccounts']).toBe(false);
  });

  it('defaults testAccounts to true for local network', () => {
    const cmd = buildCommandWith(['LOCAL_NETWORK']);
    cmd.parse(['node', 'cli']);
    const opts = cmd.opts();
    expect(opts['localNetwork.testAccounts']).toBe(true);
  });

  it('parses optional boolean flag values', () => {
    const cmd = buildCommandWith(['P2P SUBSYSTEM']);

    expect(cmd.parse(['node', 'cli', '--p2p-enabled']).opts().p2pEnabled).toBe(true);
    expect(cmd.parse(['node', 'cli', '--p2p-enabled', 'false']).opts().p2pEnabled).toBe(false);
    expect(cmd.parse(['node', 'cli']).opts().p2pEnabled).toBe(false);
  });

  it('treats --reset-admin-api-key passed without a value as true', () => {
    const cmd = buildCommandWith(['API']);

    // The flag is a boolean toggle; passed bare it must reset the key, not silently no-op.
    expect(cmd.parse(['node', 'cli', '--reset-admin-api-key']).opts().resetAdminApiKey).toBe(true);
    expect(cmd.parse(['node', 'cli', '--reset-admin-api-key', 'false']).opts().resetAdminApiKey).toBe(false);
    expect(cmd.parse(['node', 'cli']).opts().resetAdminApiKey).toBe(false);
  });

  it('uses numeric defaults from P2P mappings', () => {
    const cmd = buildCommandWith(['P2P SUBSYSTEM']);
    cmd.parse(['node', 'cli']);
    const opts = cmd.opts();
    expect(opts['p2p.p2pPort']).toBe(DEFAULT_P2P_PORT);
    expect(typeof opts['p2p.p2pPort']).toBe('number');
  });
});
