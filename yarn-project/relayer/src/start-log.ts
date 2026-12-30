import type { RelayerVault } from '@aztec-labs/stdlib/interfaces/server';
import { formatEther } from 'viem';

import { describeRelayRoute } from './sender-config.js';
import type { ExecutionSettings, RelayerSettings } from './settings.js';

const MODE_DESCRIPTIONS: Record<RelayerSettings['mode'], string> = {
  execute: 'The relayer executes requests, settles them and collects what it is owed',
  prove: 'The relayer asks for proofs that latency tips pay for, settles requests and collects what it is owed',
  both: 'The relayer executes requests, asks for proofs that latency tips pay for, settles and collects what it is owed',
  collect: 'The relayer starts no new work, and only settles requests and collects what it is owed',
};

type StartLogLine = { message: string; context?: object };

/** Says what a relayer does with its settings, for the logs. Has no secrets, nor anything of a URL but its server. */
export function describeRelayerSettings(settings: RelayerSettings, vault: RelayerVault): StartLogLine[] {
  const { mode, payee, publishers, maxInFlightWei, execution, exitShare, inactive } = settings;
  const vaultOrigin = vault.source === 'default' ? 'the default of this release' : 'from RELAYER_VAULT_ADDRESS';
  const lines: StartLogLine[] = [
    {
      message: `The relayer works with the vault at ${vault.address}, ${vaultOrigin}`,
      context: { vault: vault.address, vaultSource: vault.source },
    },
    { message: `${MODE_DESCRIPTIONS[mode]}. RELAYER_MODE is '${mode}'`, context: { mode, payee, publishers } },
    ...(execution ? describeExecution(execution) : []),
  ];
  if (maxInFlightWei !== undefined) {
    lines.push({
      message: `The node can have ${formatEther(maxInFlightWei)} ETH in flight for executions and partial proofs at once`,
      context: { maxInFlightWei },
    });
  }
  if (exitShare !== undefined) {
    lines.push({
      message:
        'Exits can pay for the proof that makes them possible, which then only goes in a bundle with them, to the ' +
        `builders with the use guarded. ${exitShare} of what they are worth counts to start one`,
      context: { exitShare },
    });
  }
  if (inactive.length > 0) {
    lines.push({
      message: `These settings do nothing with that mode, and can stay: ${inactive.join(', ')}`,
      context: { inactive },
    });
  }
  return lines;
}

function describeExecution({
  policy,
  worker,
  sender: { route },
  lookups,
  proofBundles,
  noBundlesReason,
}: ExecutionSettings): StartLogLine[] {
  const { timing, timingByApp } = policy.rules;
  const own = [...(timingByApp ?? [])].map(([app, timing]) => `${app} with '${timing}'`);
  const unused = policy.getAppsWithUnusedTiming();
  const isOn = (value: unknown) => (value ? 'on' : 'off');
  const hosts = lookups.allowedHosts.describe();
  const lines: StartLogLine[] = [
    {
      message: describeRelayRoute(route),
      context: { route: route.type, fast: route.type === 'protect' ? route.fast : undefined },
    },
    {
      message: proofBundles
        ? 'The relayer offers its executions in bundles with the proofs of the node'
        : `The relayer offers its executions apart from the proofs, since ${noBundlesReason ?? 'there are no bundles'}`,
    },
    {
      message:
        `The relayer executes requests with the timing '${timing}'` +
        (own.length > 0 ? `, except those of these apps: ${own.join(', ')}` : ''),
    },
    {
      message:
        `Where the relayer looks for arguments: L1 resolvers ${isOn(lookups.l1Resolvers)}, gateways ` +
        `${isOn(lookups.gateways)}, servers of apps ${isOn(lookups.appServers)}, Oxide ${isOn(lookups.oxide)}. ` +
        `The servers that strangers choose can be ${hosts}`,
    },
  ];
  if (worker.atomicExecutionEnabled) {
    lines.push({
      message:
        'Atomic execution via executeAndSettle is enabled for eligible REQUIRE_PROVEN requests on verified executors; ' +
        'guarded proof exits stay on execute',
      context: { atomicExecutionEnabled: true },
    });
  }
  if (unused.length > 0) {
    lines.push({
      message: `RELAYER_EXECUTION_TIMING_BY_APP does nothing for these apps, which are not in RELAYER_ALLOWED_APPS: ${unused.join(', ')}`,
      context: { apps: unused },
    });
  }
  return lines;
}
