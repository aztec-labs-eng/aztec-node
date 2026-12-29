import type { ExitPlanner } from '@aztec-labs/ethereum/private-bundles';
import { compactArray, maxBy } from '@aztec-labs/foundation/collection';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { backoffGenerator } from '@aztec-labs/foundation/retry';
import { InterruptibleSleep } from '@aztec-labs/foundation/sleep';
import { DateProvider, Timer, execWithSignal, withTimeout } from '@aztec-labs/foundation/timer';
import type { KeystoreManager } from '@aztec-labs/node-keystore';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import type {
  CollectPendingResult,
  PendingCollection,
  ProofSpendLimit,
  PublishedProofCounter,
  RelayerApi,
  RelayerState,
  RelayerStatus,
  RelayerVault,
} from '@aztec-labs/stdlib/interfaces/server';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';

import { RelayDeploymentError } from './deployment.js';
import { describeError } from './errors.js';
import { RelayerMetrics } from './metrics.js';
import type { RelayerAccounts } from './settings.js';
import type { SettlementWorker } from './settlement-worker.js';

const DEFAULT_STOP_TIMEOUT_MS = 10_000;

/** A part of the relayer, such as the one that tracks requests or the one that executes them. */
export interface RelayerComponent {
  /** Identifies the component in logs and errors. */
  readonly name: string;

  /**
   * Starts the component. Should return as soon as its background work is running, and that work has to handle its own
   * errors. If this or another component throws, all are stopped and then started again later.
   */
  start(deployment: RelayDeployment): Promise<void>;

  /** Stops the component. Is also called if `start` threw, or if it takes too long and the node is stopping. */
  stop(): Promise<void>;

  /** Returns whether the background work of the component is failing. One that does not have this never reports it. */
  getHealth?(): RelayerComponentHealth;
}

export type RelayerComponentHealth = {
  /** False while the component cannot do its work and tries again. */
  isWorking: boolean;
  /** The last error, even if the component works again. Must not have URLs or keys. */
  lastError?: RelayerStatus['lastError'];
};

export type RelayerServiceDeps = {
  settings: RelayerAccounts;
  vault: RelayerVault;
  /** Throws if the node could not start with this relayer and the given accounts. */
  checkKeyStore: (keyStoreManager: KeystoreManager) => void;
  /** Checks that the relayer can work with its vault and accounts. Runs until it succeeds. */
  verifyDeployment: () => Promise<RelayDeployment>;
  /** Started in order after the deployment is verified, and stopped in reverse. */
  components: RelayerComponent[];
  /** What the components use while the service exists. Closed after they stop for good. */
  stores: AsyncDisposable;
  /** One of the components, for the prover of the node. */
  publishedProofCounter: PublishedProofCounter;
  /** One of the components, which knows what the operator is owed. */
  collector: Pick<SettlementWorker, 'getPendingCollection' | 'collectPending'>;
  /** One of the components, if the prover of the node can use it. */
  exitPlanner?: ExitPlanner;
  /** Limits the partial proofs of the node. Works from the start until the stores are closed. */
  proofSpendLimit: ProofSpendLimit;
  telemetry?: TelemetryClient;
  dateProvider?: DateProvider;
  log?: Logger;
  /** Seconds to wait before each new attempt. */
  retryBackoff?: Generator<number>;
  /** How long `stop` waits for the components in total. */
  stopTimeoutMs?: number;
};

/**
 * Runs the relayer of a node next to its other roles. Nothing that goes wrong here reaches them: `start` returns right
 * away, errors only show up in the status and in the logs, and `stop` does not wait for longer than its timeout.
 */
export class RelayerService implements RelayerApi {
  /** Keeps the latency tips that the prover of the node can win. Throws while the relayer does not run. */
  public readonly publishedProofCounter: PublishedProofCounter;
  /** Prepares exits for the prover of the node, if the operator wants that. Has none while the relayer does not run. */
  public readonly exitPlanner: ExitPlanner | undefined;
  /** Limits what the partial proofs of the node can cost, also while the relayer does not run. Rejects once it stops. */
  public readonly proofSpendLimit: ProofSpendLimit;
  private readonly collector: RelayerServiceDeps['collector'];
  private readonly settings: RelayerAccounts;
  private readonly vault: RelayerVault;
  private readonly components: RelayerComponent[];
  private readonly stores: AsyncDisposable;
  private readonly checkKeyStore: RelayerServiceDeps['checkKeyStore'];
  private readonly verifyDeployment: () => Promise<RelayDeployment>;
  private readonly dateProvider: DateProvider;
  private readonly log: Logger;
  private readonly retryBackoff: Generator<number>;
  private readonly stopTimeoutMs: number;

  private readonly stopping = new AbortController();
  private readonly retrySleep = new InterruptibleSleep();
  /** Components to stop, in the order they were started. Includes one that is starting or that failed to. */
  private activeComponents: RelayerComponent[] = [];
  private runPromise: Promise<void> | undefined;
  private componentsStopPromise: Promise<boolean> | undefined;
  private stopPromise: Promise<void> | undefined;

  private state: RelayerState = 'stopped';
  private lastError: RelayerStatus['lastError'];
  private deployment: RelayDeployment | undefined;

  constructor(deps: RelayerServiceDeps) {
    this.settings = deps.settings;
    this.vault = deps.vault;
    this.components = deps.components;
    this.stores = deps.stores;
    this.publishedProofCounter = deps.publishedProofCounter;
    this.collector = deps.collector;
    this.exitPlanner = deps.exitPlanner;
    this.proofSpendLimit = deps.proofSpendLimit;
    this.checkKeyStore = deps.checkKeyStore;
    this.verifyDeployment = deps.verifyDeployment;
    this.dateProvider = deps.dateProvider ?? new DateProvider();
    this.log = deps.log ?? createLogger('relayer');
    this.retryBackoff = deps.retryBackoff ?? backoffGenerator();
    this.stopTimeoutMs = deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    new RelayerMetrics(deps.telemetry ?? getTelemetryClient(), () => this.getState());
  }

  /** Starts the relayer in the background. Does nothing if it was already started, even if it has been stopped since. */
  public start(): void {
    if (this.runPromise || this.stopPromise) {
      this.log.debug('Relayer already started or stopped, ignoring start');
      return;
    }
    this.state = 'starting';
    this.runPromise = this.run();
  }

  /** Stops the relayer for good. Never throws. */
  public stop(): Promise<void> {
    this.stopPromise ??= this.doStop();
    return this.stopPromise;
  }

  /**
   * Checks accounts that the node is about to load while it runs. The relayer keeps the ones it has until a restart, but
   * the node would then not start if they were shared or missing.
   * @throws RelayerConfigError with the setting to fix.
   */
  public validateReloadedKeyStore(keyStoreManager: KeystoreManager): void {
    this.checkKeyStore(keyStoreManager);
  }

  public getStatus(): Promise<RelayerStatus> {
    const health = this.getHealth();
    const failing = this.state === 'running' ? health.filter(({ isWorking }) => !isWorking) : [];
    const errors = compactArray((failing.length > 0 ? failing : health).map(({ lastError }) => lastError));
    if (this.lastError && failing.length === 0) {
      errors.push(this.lastError);
    }
    return Promise.resolve({
      state: this.getState(),
      lastError: maxBy(errors, ({ timestamp }) => timestamp),
      deployment: this.deployment,
      vault: this.vault,
      publishers: this.settings.publishers,
      payee: this.settings.payee,
    });
  }

  public getPendingCollection(): Promise<PendingCollection> {
    return Promise.resolve(this.collector.getPendingCollection());
  }

  public collectPending(): Promise<CollectPendingResult> {
    return this.collector.collectPending();
  }

  private getHealth(): RelayerComponentHealth[] {
    return compactArray(this.components.map(component => component.getHealth?.()));
  }

  /** A component that fails after it started tries again by itself, without starting the others again. */
  private getState(): RelayerState {
    const isWorking = this.state !== 'running' || this.getHealth().every(({ isWorking }) => isWorking);
    return isWorking ? this.state : 'retrying';
  }

  private async run(): Promise<void> {
    const { signal } = this.stopping;
    while (!signal.aborted) {
      try {
        this.deployment = await execWithSignal(() => this.verifyDeployment(), signal);
        await this.startComponents(this.deployment);
        this.state = 'running';
        this.log.info('Relayer running', {
          ...this.deployment,
          vaultSource: this.vault.source,
          publishers: this.settings.publishers,
        });
        return;
      } catch (err) {
        if (signal.aborted || !(await this.handleStartError(err)) || signal.aborted) {
          return;
        }
      }
      await this.retrySleep.sleep(this.retryBackoff.next().value * 1000);
    }
  }

  private async startComponents(deployment: RelayDeployment): Promise<void> {
    const { signal } = this.stopping;
    for (const component of this.components) {
      signal.throwIfAborted();
      this.activeComponents.push(component);
      try {
        await component.start(deployment);
      } catch (err) {
        throw new Error(`Relayer component ${component.name} failed to start: ${describeError(err)}`, { cause: err });
      }
    }
    signal.throwIfAborted();
  }

  /** Records why the relayer could not start. Returns whether to try again. */
  private async handleStartError(err: unknown): Promise<boolean> {
    const message = describeError(err);
    this.lastError = { message, timestamp: this.dateProvider.now() };

    if (err instanceof RelayDeploymentError) {
      this.state = 'misconfigured';
      this.log.error(`Relayer cannot run: ${message}`, undefined, { canRecover: err.canRecover });
      return err.canRecover;
    }

    this.state = 'retrying';
    this.log.warn(`Relayer could not start, will try again: ${message}`);
    if (await this.stopComponents()) {
      return true;
    }
    // Starting again a component that is still running could make it do its work twice.
    if (!this.stopping.signal.aborted) {
      this.state = 'failed';
      this.log.error('Relayer cannot run until the node restarts, since a component did not stop');
    }
    return false;
  }

  private async doStop(): Promise<void> {
    const timer = new Timer();
    this.stopping.abort();
    this.retrySleep.interrupt();
    if (this.runPromise) {
      // Leaves time to stop the components that did start if another one hangs.
      await this.settles(this.runPromise, 'its startup', this.stopTimeoutMs / 2);
    }
    await this.stopComponents(this.stopTimeoutMs - timer.ms());
    const closing = Promise.resolve(this.stores[Symbol.asyncDispose]());
    await this.settles(closing, 'the stores', Math.max(0, this.stopTimeoutMs - timer.ms()));
    this.state = 'stopped';
    this.log.info('Relayer stopped');
  }

  /** Stops the active components, or waits for them if they are already stopping. Returns whether all stopped. */
  private stopComponents(timeoutMs = this.stopTimeoutMs): Promise<boolean> {
    this.componentsStopPromise ??= this.doStopComponents(timeoutMs).finally(
      () => (this.componentsStopPromise = undefined),
    );
    return this.componentsStopPromise;
  }

  private async doStopComponents(timeoutMs: number): Promise<boolean> {
    const timer = new Timer();
    const components = this.activeComponents.splice(0).reverse();
    let allStopped = true;
    for (const [i, component] of components.entries()) {
      // One that hangs only uses its share, so that the rest still have time to stop.
      const shareMs = Math.max(0, timeoutMs - timer.ms()) / (components.length - i);
      const stopping = (async () => await component.stop())();
      const stopped = await this.settles(stopping, `component ${component.name}`, shareMs);
      allStopped &&= stopped;
    }
    return allStopped;
  }

  /** Waits for part of the relayer to stop. Returns false if it fails or takes too long. */
  private async settles(promise: Promise<void>, name: string, timeoutMs: number): Promise<boolean> {
    try {
      await withTimeout(promise, timeoutMs, `did not stop in ${Math.round(timeoutMs)}ms`, { unref: true });
      return true;
    } catch (err) {
      this.log.error(`Error stopping ${name} of the relayer: ${describeError(err)}`);
      return false;
    }
  }
}
