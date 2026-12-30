import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ExecutionPayload, RelayPayloadType, decodeOxideWithdrawal } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { RelayerTimingConfig } from '@aztec-labs/stdlib/interfaces/server';

import { AllowedApps } from './allowed-apps.js';
import { AllowedHosts } from './allowed-hosts.js';
import type { RelayerConfig } from './config.js';
import { RelayerConfigError } from './errors.js';
import { RelayRejectedError } from './rejection.js';
import type { AppTiming, RelayTiming } from './worker-config.js';

export type ExecutionRules = {
  apps: AllowedApps;
  /** Whether to execute each kind of payload. Has all of them, so that somebody has to decide about a new one. */
  payloadTypes: Readonly<Record<RelayPayloadType, boolean>>;
  /** The servers that a payload can name. */
  hosts: AllowedHosts;
  /** The L1 portals whose withdrawals from Oxide are finalized. All of them if it is not set. */
  oxidePortals?: readonly EthAddress[];
  /** When to execute the requests of the apps that are not in `timingByApp`. */
  timing: RelayTiming;
  /** By the address of the app. It does not say if the app is allowed. */
  timingByApp?: ReadonlyMap<string, RelayTiming>;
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
  | 'relayerExecutionTiming'
  | 'relayerExecutionTimingByApp'
>;

/** What a policy looks at. The ID of a request commits to all of it, so the answer never changes for a request. */
export type PolicySubject = { app: AztecAddress; payload: Readonly<ExecutionPayload> };

/**
 * Which requests an operator executes, and when. Every request passes this when it is found, before it is simulated on
 * L2 or anything is asked for it, and again before each lookup of its arguments and each signature.
 *
 * It is only about executions. What the relayer proves, settles and collects does not depend on it, not even for a
 * request that it executed when the operator had other rules.
 */
export class ExecutionPolicy {
  constructor(private current: ExecutionRules) {}

  public get rules(): ExecutionRules {
    return this.current;
  }

  public getConfig(): RelayerTimingConfig {
    const { timing, timingByApp } = this.rules;
    return {
      relayerExecutionTiming: timing,
      relayerExecutionTimingByApp: Array.from(timingByApp ?? [], ([app, timing]) => ({
        app: AztecAddress.fromStringUnsafe(app),
        timing,
      })),
    };
  }

  /** Build the proposed rules before the node touches any settings in a mixed admin update. */
  public validateConfig(
    { relayerExecutionTiming, relayerExecutionTimingByApp: entries }: Partial<RelayerTimingConfig>,
    hasPendingSource: boolean,
  ): ExecutionRules {
    const next = new ExecutionPolicy({
      ...this.rules,
      timing: relayerExecutionTiming ?? this.rules.timing,
      timingByApp:
        entries === undefined ? this.rules.timingByApp : resolveTimingByApp(entries.length ? entries : undefined),
    });
    if (next.usesMempool && !hasPendingSource) {
      throw new RelayerConfigError('Cannot execute from the mempool without a pending transaction source.');
    }
    return next.rules;
  }

  /** Merge against the latest state in case a different update finished during node reconfiguration. */
  public updateConfig(config: Partial<RelayerTimingConfig>, hasPendingSource: boolean): void {
    this.current = this.validateConfig(config, hasPendingSource);
  }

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

  /** Returns when the requests of an app can be executed, if it is allowed. */
  public getTiming(app: AztecAddress): RelayTiming {
    return this.getTimingOf(app.toString());
  }

  /** Whether the requests of any app that is allowed can be executed before a block has them. */
  public get usesMempool(): boolean {
    const { apps, timing, timingByApp } = this.rules;
    const timings = apps.apps
      ? [...apps.apps].map(app => this.getTimingOf(app))
      : [timing, ...(timingByApp?.values() ?? [])];
    return timings.includes('mempool');
  }

  /** Returns the apps with a timing of their own that does nothing, since they are not allowed. */
  public getAppsWithUnusedTiming(): string[] {
    const { apps, timingByApp } = this.rules;
    return [...(timingByApp?.keys() ?? [])].filter(app => apps.apps && !apps.apps.has(app));
  }

  private getTimingOf(app: string): RelayTiming {
    return this.rules.timingByApp?.get(app) ?? this.rules.timing;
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
    timing: config.relayerExecutionTiming,
    timingByApp: resolveTimingByApp(config.relayerExecutionTimingByApp),
  });
}

function resolveTimingByApp(entries: AppTiming[] | undefined): ExecutionRules['timingByApp'] {
  if (entries?.length === 0) {
    throw new RelayerConfigError(
      'RELAYER_EXECUTION_TIMING_BY_APP has no apps. List at least one, or unset it to use RELAYER_EXECUTION_TIMING for all.',
    );
  }
  const timings = new Map<string, RelayTiming>();
  for (const { app, timing } of entries ?? []) {
    if (app.isZero() || app.equals(AztecAddress.NULL_MSG_SENDER)) {
      throw new RelayerConfigError('RELAYER_EXECUTION_TIMING_BY_APP needs the address of an L2 app.');
    }
    if (timings.has(app.toString())) {
      throw new RelayerConfigError(`RELAYER_EXECUTION_TIMING_BY_APP has the app ${app} more than once.`);
    }
    timings.set(app.toString(), timing);
  }
  return timings;
}

function isKnownType(type: number, known: ExecutionRules['payloadTypes']): type is RelayPayloadType {
  return Object.hasOwn(known, type);
}

function notAllowed(what: string): RelayRejectedError {
  return new RelayRejectedError('payload-not-allowed', 'never', `The operator does not allow ${what}`);
}
