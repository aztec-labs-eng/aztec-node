import { aztecNodeConfigMappings } from '@aztec-labs/aztec-node/config';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DEFAULT_P2P_PORT } from '@aztec-labs/p2p/config';
import { relayerConfigMappings } from '@aztec-labs/relayer/config';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { Command } from 'commander';
import { readFile } from 'fs/promises';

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

  it('has the relayer off by default and lets a flag or the environment choose its mode', () => {
    const getMode = (...args: string[]) => {
      const cmd = buildCommandWith(['RELAYER']);
      cmd.parse(['node', 'cli', ...args]);
      return extractRelevantOptions(cmd.opts(), aztecNodeConfigMappings, 'node').relayerMode;
    };
    expect(getMode()).toBe('off');
    expect(getMode('--relayer.mode', 'prove')).toBe('prove');
    expect(() => getMode('--relayer.mode', 'true')).toThrow();

    process.env.RELAYER_MODE = 'both';
    expect(getMode()).toBe('both');
    expect(getMode('--relayer.mode', 'collect')).toBe('collect');
  });

  it('has a flag for each setting of the relayer, whose name does not repeat the one of the section', () => {
    const cmd = buildCommandWith(['RELAYER']);
    const flags = cmd.options.map(({ long }) => long!);
    expect(flags.every(flag => flag.startsWith('--relayer.') && !flag.startsWith('--relayer.relayer'))).toBe(true);
    expect(new Set(flags).size).toEqual(flags.length);
    expect(cmd.options.map(option => option.attributeName().split('.')[1]).sort()).toEqual(
      Object.keys(relayerConfigMappings).sort(),
    );
  });

  it('does not give the settings of the relayer to other components', () => {
    const parse = (...args: string[]) => {
      const cmd = buildCommandWith(['RELAYER']);
      cmd.parse(['node', 'cli', '--relayer.id', 'name', ...args]);
      return extractRelevantOptions(cmd.opts(), { id: { description: '' }, mode: { description: '' } }, 'other');
    };
    expect(parse('--relayer.mode', 'both')).toEqual({});
  });

  it('turns on and off with a flag what the relayer does', () => {
    const cmd = buildCommandWith(['RELAYER']);
    cmd.parse(['node', 'cli', '--relayer.vanillaEnabled', 'false', '--relayer.oxideEnabled', 'true']);
    expect(extractRelevantOptions(cmd.opts(), aztecNodeConfigMappings, 'node')).toMatchObject({
      relayerVanillaEnabled: false,
      relayerOxideEnabled: true,
    });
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
    expect(getLists('--relayer.allowedApps', '')).toEqual([[], unset, unset, unset]);
    expect(getLists('--relayer.proverLatencyTipsAllowedApps', `${app},${other}`)).toEqual([
      unset,
      [app, other],
      unset,
      unset,
    ]);
    expect(getLists('--relayer.allowedHttpHosts', '')).toEqual([unset, unset, [], unset]);
    expect(getLists('--relayer.allowedOxidePortals', '')).toEqual([unset, unset, unset, []]);

    process.env.RELAYER_ALLOWED_APPS = '';
    process.env.PROVER_LATENCY_TIPS_ALLOWED_APPS = ' , ';
    process.env.RELAYER_ALLOWED_HTTP_HOSTS = '';
    process.env.RELAYER_ALLOWED_OXIDE_PORTALS = '';
    expect(getLists()).toEqual([[], [], [], []]);
    expect(getLists('--relayer.allowedApps', app.toString())).toEqual([[app], [], [], []]);
    expect(getLists('--relayer.allowedOxidePortals', portal.toString())).toEqual([[], [], [], [portal]]);
  });

  it('passes the relayer flags to the config of the node', () => {
    const [vault, payee, publisher] = [1, 2, 3].map(() => EthAddress.random());
    const app = AztecAddress.fromNumberUnsafe(5);
    process.env.RELAYER_PAYEE_ADDRESS = payee.toString();
    const cmd = buildCommandWith(['RELAYER']);
    cmd.parse([
      ...['node', 'cli', '--relayer.mode', 'both'],
      ...['--relayer.vaultAddress', vault.toString()],
      ...['--relayer.publisherAddresses', publisher.toString()],
      ...['--relayer.executionRoute', 'public'],
      ...['--relayer.minProfitWei', '1000000000000000000'],
      ...['--relayer.executionAuthorityIds', '0,2'],
      ...['--relayer.maxInFlightWei', '2000000000000000000'],
      ...['--relayer.executionTimingByApp', `${app}:mempool`],
    ]);
    expect(extractRelevantOptions(cmd.opts(), aztecNodeConfigMappings, 'node')).toMatchObject({
      relayerMode: 'both',
      relayerVaultAddress: vault,
      relayerPayeeAddress: payee,
      relayerPublisherAddresses: [publisher],
      relayerExecutionRoute: 'public',
      relayerMinProfitWei: 10n ** 18n,
      relayerExecutionAuthorityIds: [0, 2],
      relayerMaxInFlightWei: 2n * 10n ** 18n,
      relayerExecutionTimingByApp: [{ app, timing: 'mempool' }],
    });
  });

  it('lets a flag of the relayer turn off the fast mode, which is on if nothing says otherwise', () => {
    const getFast = (...flags: string[]) => {
      const cmd = buildCommandWith(['RELAYER']);
      cmd.parse(['node', 'cli', ...flags]);
      return extractRelevantOptions(cmd.opts(), aztecNodeConfigMappings, 'node').relayerPrivateRpcFast;
    };
    expect(getFast()).toBeUndefined();
    expect(getFast('--relayer.privateRpcFast', 'false')).toBe(false);
    expect(getFast('--relayer.privateRpcFast', 'true')).toBe(true);
  });

  it('reads in how many blocks a private endpoint can include each execution of the relayer', () => {
    const cmd = buildCommandWith(['RELAYER']);
    cmd.parse(['node', 'cli', '--relayer.privateRpcMaxBlocks', '1']);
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
    expect(parse('--relayer.privateRpcUrl', '').relayerPrivateRpcUrl!.getValue()).toBe('');
    for (const flag of ['minProfitWei', 'partialProofsMinProfitWei']) {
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

  it('has the defaults of the admin API that the guide for operators of relayers has', async () => {
    const guide = await readFile(new URL('../../../relayer/docs/operator-guide.md', import.meta.url), 'utf-8');
    const documented = [...guide.matchAll(/^\| `(AZTEC_\w+)` \| ([^|]+) \|/gm)].map(([, name, value]) => ({
      option: Object.values(aztecStartOptions)
        .flat()
        .find(({ env }) => env === name),
      value,
    }));
    expect(documented).not.toHaveLength(0);
    for (const { option, value } of documented) {
      expect(option).toBeDefined();
      // Words are for an option without a default of its own.
      expect(/^\d+$/.test(value) ? value : undefined).toEqual(option!.defaultValue?.toString());
    }
  });
});
