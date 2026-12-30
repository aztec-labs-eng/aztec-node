import { RelayPayloadType } from '@aztec-labs/relay-lib';

import { AllowedApps } from '../allowed-apps.js';
import { AllowedHosts } from '../allowed-hosts.js';
import { ExecutionPolicy, type ExecutionRules } from '../execution-policy.js';

/** What a test changes of a policy that allows everything. */
export type TestRules = Partial<Omit<ExecutionRules, 'payloadTypes'>> & {
  payloadTypes?: Partial<ExecutionRules['payloadTypes']>;
};

/** Returns a policy that executes everything that this version can, once a block has it, except for what the rules say. */
export function makeExecutionPolicy({ payloadTypes, ...rules }: TestRules = {}): ExecutionPolicy {
  return new ExecutionPolicy({
    apps: AllowedApps.ALL,
    hosts: AllowedHosts.ALL,
    timing: 'l2-block',
    ...rules,
    payloadTypes: {
      [RelayPayloadType.VANILLA]: true,
      [RelayPayloadType.OXIDE_WITHDRAWAL]: true,
      [RelayPayloadType.L1_RESOLVER]: true,
      [RelayPayloadType.PLAIN_HTTP]: true,
      ...payloadTypes,
    },
  });
}
