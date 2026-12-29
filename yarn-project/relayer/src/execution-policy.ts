import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ExecutionPayload, RelayPayloadType, decodeOxideWithdrawal } from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { AllowedApps } from './allowed-apps.js';
import { AllowedHosts } from './allowed-hosts.js';
import type { RelayerConfig } from './config.js';
import { RelayerConfigError } from './errors.js';
import { RelayRejectedError } from './rejection.js';

export type ExecutionRules = {
  apps: AllowedApps;
  /** Whether to execute each kind of payload. Has all of them, so that somebody has to decide about a new one. */
  payloadTypes: Readonly<Record<RelayPayloadType, boolean>>;
  /** The servers that a payload can name. */
  hosts: AllowedHosts;
  /** The L1 portals whose withdrawals from Oxide are finalized. All of them if it is not set. */
  oxidePortals?: readonly EthAddress[];
};

export type ExecutionPolicyConfig = Pick<
  RelayerConfig,
  | 'relayerAllowedApps'
  | 'relayerVanillaEnabled'
  | 'relayerL1ResolversEnabled'
  | 'relayerAppServersEnabled'
  | 'relayerAllowedHttpHosts'
  | 'relayerOxideEnabled'
  | 'relayerAllowedOxidePortals'
>;

/** What a policy looks at. The ID of a request commits to all of it, so the answer never changes for a request. */
export type PolicySubject = { app: AztecAddress; payload: Readonly<ExecutionPayload> };

/**
 * Which requests an operator executes. Every request passes this when it is found, before it is simulated on L2 or
 * anything is asked for it, and again before each lookup of its arguments and each signature.
 *
 * It is only about executions. What the relayer proves, settles and collects does not depend on it, not even for a
 * request that it executed when the operator had other rules.
 */
export class ExecutionPolicy {
  constructor(public readonly rules: ExecutionRules) {}

  /**
   * @throws RelayRejectedError if the operator does not execute a request.
   * @throws RelayCodecError if it says that it is a withdrawal from Oxide, but its call is not exactly that.
   */
  public assertAllows({ app, payload }: PolicySubject): void {
    const { apps, payloadTypes, hosts, oxidePortals } = this.rules;
    const { payloadType } = payload;
    if (!apps.has({ app })) {
      throw new RelayRejectedError('app-not-allowed', 'never', `The operator does not allow the app ${app}`);
    }
    if (!isKnownType(payloadType, payloadTypes) || !payloadTypes[payloadType]) {
      throw notAllowed(`payloads of type ${RelayPayloadType[payloadType] ?? payloadType}`);
    }
    if (payloadType === RelayPayloadType.OXIDE_WITHDRAWAL) {
      const { portal } = decodeOxideWithdrawal(payload);
      if (oxidePortals && !oxidePortals.some(allowed => allowed.equals(portal))) {
        throw notAllowed(`withdrawals from the Oxide portal ${portal}`);
      }
    }
    if (!hosts.hasServerOf(payload)) {
      throw notAllowed('the server that the request needs');
    }
  }
}

/**
 * Returns the policy of an operator.
 * @throws RelayerConfigError with the setting to fix.
 */
export function resolveExecutionPolicy(config: ExecutionPolicyConfig): ExecutionPolicy {
  const { relayerAllowedOxidePortals: oxidePortals } = config;
  if (oxidePortals?.length === 0) {
    throw new RelayerConfigError(
      'RELAYER_ALLOWED_OXIDE_PORTALS has no portals. List at least one, or unset it to allow all of them.',
    );
  }
  return new ExecutionPolicy({
    apps: AllowedApps.fromSetting('RELAYER_ALLOWED_APPS', config.relayerAllowedApps),
    payloadTypes: {
      [RelayPayloadType.VANILLA]: config.relayerVanillaEnabled,
      [RelayPayloadType.OXIDE_WITHDRAWAL]: config.relayerOxideEnabled,
      [RelayPayloadType.L1_RESOLVER]: config.relayerL1ResolversEnabled,
      [RelayPayloadType.PLAIN_HTTP]: config.relayerAppServersEnabled,
    },
    hosts: AllowedHosts.fromSetting('RELAYER_ALLOWED_HTTP_HOSTS', config.relayerAllowedHttpHosts),
    oxidePortals,
  });
}

function isKnownType(type: number, known: ExecutionRules['payloadTypes']): type is RelayPayloadType {
  return Object.hasOwn(known, type);
}

function notAllowed(what: string): RelayRejectedError {
  return new RelayRejectedError('payload-not-allowed', 'never', `The operator does not allow ${what}`);
}
