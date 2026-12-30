import type { EnvVar } from '@aztec-labs/foundation/config';
import { isDeepStrictEqual } from 'util';

import { type RelayerConfig, relayerConfigMappings } from './config.js';
import { getRelayerWork } from './relayer-mode.js';

type Setting = keyof RelayerConfig;

const EXECUTION_SETTINGS: Setting[] = [
  'relayerExecutionRoute',
  'relayerPrivateRpcUrl',
  'relayerPrivateRpcFast',
  'relayerPrivateRpcMaxBlocks',
  'relayerMinProfitWei',
  'relayerExecutionPriorityFeePercentile',
  'relayerExecutionPriorityFeeBlockCount',
  'relayerExecutionTiming',
  'relayerExecutionTimingByApp',
  'relayerMonitoringWindowS',
  'relayerAtomicExecutionEnabled',
  'relayerVanillaEnabled',
  'relayerL1ResolversEnabled',
  'relayerCcipReadEnabled',
  'relayerAppServersEnabled',
  'relayerAllowedHttpHosts',
  'relayerOxideEnabled',
  'relayerAllowedOxidePortals',
  'relayerOxideAttestationTimeoutMs',
  'relayerOxideFinalizationTimeoutMs',
  'relayerProofBundlesEnabled',
  'relayerBundleSimulationMaxGas',
];

const PARTIAL_PROOF_SETTINGS: Setting[] = [
  'relayerPartialProofsMinProfitWei',
  'relayerPartialProofsProvingTimeS',
  'proverLatencyTipsAllowedApps',
];

const EXIT_SETTINGS: Setting[] = ['relayerPartialProofsExits', 'relayerPartialProofsExitShare'];

/**
 * For the executions and for the proofs. The apps of the executions also limit the latency tips that pay for proofs, unless
 * these have a list.
 */
const SHARED_SETTINGS: Setting[] = ['relayerExecutionAuthorityIds', 'relayerAllowedApps', 'relayerMaxInFlightWei'];

/**
 * Returns the names of the settings that the operator changed and that do nothing with the mode of the relayer, for the
 * logs. They are not an error, so that an operator only has to change the mode to stop some of the work.
 */
export function getInactiveSettings(config: RelayerConfig): EnvVar[] {
  const { executes, provesForTips } = getRelayerWork(config.relayerMode);
  const unused = [
    ...(executes ? [] : EXECUTION_SETTINGS),
    ...(provesForTips ? [] : PARTIAL_PROOF_SETTINGS),
    ...(executes && provesForTips ? [] : EXIT_SETTINGS),
    ...(executes || provesForTips ? [] : SHARED_SETTINGS),
  ];
  return unused
    .filter(
      name => config[name] !== undefined && !isDeepStrictEqual(config[name], relayerConfigMappings[name].defaultValue),
    )
    .map(name => relayerConfigMappings[name].env!);
}
