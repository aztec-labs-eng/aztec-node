import { LruMap, compactArray } from '@aztec-labs/foundation/collection';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { DateProvider, execWithSignal } from '@aztec-labs/foundation/timer';
import { type LookupInputs, RelayPayloadType } from '@aztec-labs/relay-lib';
import { Buffer } from 'buffer';

import type { ArgsHandler, ArgsHandlerLimits, ArgsLookup, EarlyLookupTiming, FoundArgs } from './args-handler.js';
import type { ExecutionPolicy } from './execution-policy.js';
import type { ExpectedProof } from './expected-proofs.js';
import { HttpHandler } from './http-handler.js';
import type { CanonicalL1State } from './l1-state.js';
import type { EarlyLookupStatus } from './metrics.js';
import { OutboundClient, type OutboundClientDeps } from './outbound-client.js';
import { OxideHandler, type OxideHandlerDeps } from './oxide-handler.js';
import { RelayRejectedError, type RelayResult, toRelayResult } from './rejection.js';
import { L1ResolverHandler } from './resolver-handler.js';
import type { RelayLookupConfig } from './settings.js';

/** Limits that the handlers without their own ones share. A quote gets old in a minute, even if nothing else changes. */
const SHARED_LIMITS: ArgsHandlerLimits = { timeoutMs: 30_000, maxArgsAgeMs: 60_000, maxRunning: 32 };

/** Each result can have up to 256 KiB. */
const MAX_RESULTS = 128;

/** How many of those results can be of early lookups, if there are any. */
const MAX_EARLY_RESULTS = 32;

/** Arguments that can be used until some time, when they get too old. */
export type CurrentArgs = { args: Buffer; endsAtMs: number };

type RunningLookup = { controller: AbortController; limits: ArgsHandlerLimits };

type RunningEarlyLookup = RunningLookup & {
  inputsHash: string;
  /** Whether a request that can be executed waits for it. If so, that one has the place of both. */
  isNeeded: boolean;
  /** Resolves when it ends, however it does. */
  ended: Promise<void>;
};

type LookupOutcome = { inputsHash: string; found: FoundArgs; endsAt: number };

/**
 * Runs the lookups of arguments, and remembers what they return for a while. The results are only for the inputs that
 * they were asked with: where the request and its messages are, their witnesses, and the payload. They are only in
 * memory, so a restart asks again, with the attempts that the request has left.
 *
 * Early lookups are for requests that still wait for a proof, with the inputs that they will have if it lands. Whoever
 * executes a request only gets what they found by asking with the inputs that it has on L1, which have to be the same.
 * They only use places that nobody else needs, and lose them as soon as somebody does.
 */
export class ArgsLookups {
  private readonly running = new Map<string, RunningLookup>();
  private readonly hasEarlyLookups: boolean;
  private readonly outcomes: LruMap<string, LookupOutcome>;
  private readonly earlyRunning = new Map<string, RunningEarlyLookup>();
  private readonly earlyOutcomes = new LruMap<string, LookupOutcome>(MAX_EARLY_RESULTS);

  /**
   * @param handlers - By the type of the payloads that each one handles.
   * @param policy - Says which requests the relayer executes. Nothing is asked for others, whoever wants it.
   * @param opts.hasEarlyLookups - Whether to leave some places for the results of early lookups.
   */
  constructor(
    private readonly handlers: Partial<Record<number, ArgsHandler>>,
    private readonly policy: ExecutionPolicy,
    private readonly dateProvider = new DateProvider(),
    { hasEarlyLookups = false }: { hasEarlyLookups?: boolean } = {},
  ) {
    this.hasEarlyLookups = hasEarlyLookups;
    this.outcomes = new LruMap(MAX_RESULTS - (hasEarlyLookups ? MAX_EARLY_RESULTS : 0));
  }

  /** Returns when the early lookups for a type of payload can start, or undefined if it has none. */
  public getEarlyTiming(payloadType: number): EarlyLookupTiming | undefined {
    return this.hasEarlyLookups ? this.handlers[payloadType]?.earlyTiming : undefined;
  }

  /** Returns whether an early lookup for a request and some inputs found its arguments, or still can. */
  public getEarlyStatus(id: Fr, inputs: LookupInputs): EarlyLookupStatus {
    if (!this.hasEarly(id, inputs)) {
      return 'missing';
    }
    return this.earlyRunning.has(id.toString()) ? 'running' : 'ready';
  }

  /** Returns whether a lookup for a request has to wait until others end. */
  public isBusyFor(id: Fr, payloadType: number): boolean {
    const key = id.toString();
    const hasResult = this.getCurrent(this.outcomes, id) ?? this.getCurrent(this.earlyOutcomes, id);
    return !hasResult && !this.earlyRunning.has(key) && this.isFull(this.getLimits(payloadType));
  }

  /** Returns whether a lookup for a request can start now, once its inputs are known. */
  public canRun(id: Fr, inputs: LookupInputs): boolean {
    return this.hasEarly(id, inputs) || !this.isFull(this.getLimits(inputs.payload.payloadType), id);
  }

  /**
   * Returns whether there is a place for an early lookup, which can use half of those that nobody else does. If its
   * request has another one, it can use the place of that one.
   */
  public canRunEarly(id: Fr, payloadType: number): boolean {
    const limits = this.getLimits(payloadType);
    const early = this.getEarlyRunning(limits).filter(([other]) => other !== id.toString()).length;
    return early < limits.maxRunning / 2 && early + this.countRunning(limits) < limits.maxRunning;
  }

  /** Returns whether an early lookup for a request found its arguments, or still can. */
  public hasEarly(id: Fr, inputs?: LookupInputs): boolean {
    const early = this.earlyRunning.get(id.toString()) ?? this.getCurrent(this.earlyOutcomes, id);
    return early !== undefined && (!inputs || early.inputsHash === hashInputs(inputs));
  }

  /**
   * Returns the arguments of a request if they were asked for with the same inputs not long ago, and they can still be
   * used on an L1 state. Never throws.
   */
  public getArgs(id: Fr, inputs: LookupInputs, state: CanonicalL1State): Promise<RelayResult<CurrentArgs | undefined>> {
    return toRelayResult(async () => {
      const key = id.toString();
      const inputsHash = hashInputs(inputs);
      const early = this.getCurrent(this.earlyOutcomes, id);
      if (early?.inputsHash === inputsHash) {
        // From now on it is like any other, so that early lookups of others do not take its place.
        this.earlyOutcomes.delete(key);
        this.outcomes.set(key, early);
      }
      const outcome = this.getCurrent(this.outcomes, id);
      if (outcome?.inputsHash !== inputsHash) {
        return undefined;
      }
      const { found, endsAt } = outcome;
      const { args, isValidOn } = found;
      return !isValidOn || (await isValidOn(state)) ? { args, endsAtMs: endsAt } : undefined;
    });
  }

  /** Returns whether there are arguments for a request, whatever the inputs that they were found with. */
  public hasFound(id: Fr): boolean {
    return (this.getCurrent(this.earlyOutcomes, id) ?? this.getCurrent(this.outcomes, id)) !== undefined;
  }

  /** Returns when the first of the early lookups that run for some requests ends, or undefined if there is none. */
  public getEarlyEnd(ids: Fr[]): Promise<void> | undefined {
    const ends = compactArray(ids.map(id => this.earlyRunning.get(id.toString())?.ended));
    return ends.length > 0 ? Promise.race(ends) : undefined;
  }

  /**
   * Returns the arguments that were already found for the inputs that a request will have right after a proof, if they can
   * be used then. Asks nobody, and leaves them for whoever executes the request later. Never throws.
   */
  public getArgsAfterProof(
    id: Fr,
    inputs: LookupInputs,
    state: CanonicalL1State,
    proof: ExpectedProof,
  ): Promise<RelayResult<CurrentArgs | undefined>> {
    return toRelayResult(async () => {
      const inputsHash = hashInputs(inputs);
      const outcome = [this.earlyOutcomes, this.outcomes]
        .map(outcomes => this.getCurrent(outcomes, id))
        .find(outcome => outcome?.inputsHash === inputsHash);
      if (!outcome) {
        return undefined;
      }
      const { args, isValidOn } = outcome.found;
      return !isValidOn || (await isValidOn(state, proof)) ? { args, endsAtMs: outcome.endsAt } : undefined;
    });
  }

  /**
   * Looks up the arguments of a request, for {@link getArgs} to return them. If there is another lookup for the same
   * request, which can only be for other inputs, stops it. If there is an early one for the same inputs, waits for it,
   * and only asks again if it fails. Never throws.
   */
  public async run(lookup: Omit<ArgsLookup, 'early'>): Promise<RelayResult<void>> {
    const { request, inputs, state, signal } = lookup;
    const id = request.id.toString();
    const controller = new AbortController();
    const limits = this.getLimits(inputs.payload.payloadType);
    const inputsHash = hashInputs(inputs);
    this.running.get(id)?.controller.abort();
    this.outcomes.delete(id);
    // One that ended after the last call to getArgs, which takes those that it finds.
    const ready = this.getCurrent(this.earlyOutcomes, request.id);
    this.earlyOutcomes.delete(id);
    if (ready?.inputsHash === inputsHash) {
      this.outcomes.set(id, ready);
      return { status: 'ok', value: undefined };
    }
    const early = this.earlyRunning.get(id);
    if (early?.inputsHash === inputsHash) {
      early.isNeeded = true;
    } else {
      this.stopEarly(id);
    }
    this.running.set(id, { controller, limits });
    this.makeRoom(limits);
    try {
      return await toRelayResult(async () => {
        if (early?.isNeeded && (await this.waitForEarly(id, early, controller, signal))) {
          return;
        }
        const startedAt = this.dateProvider.now();
        const found = await this.callHandler({ request, inputs, state, signal }, controller.signal, limits.timeoutMs);
        if (!controller.signal.aborted) {
          this.outcomes.set(id, { inputsHash, found, endsAt: startedAt + limits.maxArgsAgeMs });
        }
      });
    } finally {
      if (this.running.get(id)?.controller === controller) {
        this.running.delete(id);
      }
    }
  }

  /**
   * Looks up the arguments that a request will need if a proof lands, in a place that {@link canRunEarly} says that there
   * is. If there is another early lookup for the same request, stops it, unless somebody waits for it. Never throws.
   * @param lookup - Its inputs have the witnesses for the root that the proof would write to the Outbox.
   */
  public async runEarly(lookup: Omit<ArgsLookup, 'early'>, proof: ExpectedProof): Promise<RelayResult<void>> {
    const { request, inputs } = lookup;
    const id = request.id.toString();
    const { payloadType } = inputs.payload;
    if (this.running.has(id) || !this.canRunEarly(request.id, payloadType)) {
      return toRelayResult(() =>
        Promise.reject(new RelayRejectedError('lookup-failed', 'after-error', 'Too many lookups', { isBusy: true })),
      );
    }
    this.stopEarly(id);
    this.earlyOutcomes.delete(id);
    const controller = new AbortController();
    const limits = this.getLimits(payloadType);
    const { promise: ended, resolve: end } = promiseWithResolvers<void>();
    const running: RunningEarlyLookup = {
      controller,
      limits,
      inputsHash: hashInputs(inputs),
      isNeeded: false,
      ended,
    };
    this.earlyRunning.set(id, running);
    const startedAt = this.dateProvider.now();
    try {
      return await toRelayResult(async () => {
        const early = { proof, isNeeded: () => running.isNeeded };
        const found = await this.callHandler({ ...lookup, early }, controller.signal, limits.timeoutMs);
        if (!controller.signal.aborted) {
          const endsAt = startedAt + limits.maxArgsAgeMs;
          this.earlyOutcomes.set(id, { inputsHash: running.inputsHash, found, endsAt });
        }
      });
    } finally {
      if (this.earlyRunning.get(id) === running) {
        this.earlyRunning.delete(id);
      }
      end();
    }
  }

  /** Waits for an early lookup, and returns whether it found the arguments. */
  private async waitForEarly(
    id: string,
    early: RunningEarlyLookup,
    controller: AbortController,
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      await execWithSignal(() => early.ended, AbortSignal.any([signal, controller.signal]));
    } catch {
      // The lookup that replaces this one may be waiting for it too.
      if (!controller.signal.aborted) {
        early.controller.abort();
      }
      throw new RelayRejectedError('lookup-failed', 'after-error', 'The request needs another lookup');
    }
    const outcome = this.earlyOutcomes.get(id);
    if (outcome?.inputsHash !== early.inputsHash) {
      return false;
    }
    this.earlyOutcomes.delete(id);
    this.outcomes.set(id, outcome);
    return true;
  }

  private stopEarly(id: string): void {
    this.earlyRunning.get(id)?.controller.abort();
    this.earlyRunning.delete(id);
  }

  /** Stops the last early lookups that nobody needs, until all the others have a place. */
  private makeRoom(limits: ArgsHandlerLimits): void {
    const early = this.getEarlyRunning(limits);
    while (early.length > 0 && early.length + this.countRunning(limits) > limits.maxRunning) {
      this.stopEarly(early.pop()![0]);
    }
  }

  /** Returns whether the lookups that are not early take all the places, except for the one of a request. */
  private isFull(limits: ArgsHandlerLimits, except?: Fr): boolean {
    return this.countRunning(limits, except) >= limits.maxRunning;
  }

  private countRunning(limits: ArgsHandlerLimits, except?: Fr): number {
    const key = except?.toString();
    return [...this.running].filter(([id, lookup]) => lookup.limits === limits && id !== key).length;
  }

  /** Returns the early lookups that have a place of their own, by the ID of their request. */
  private getEarlyRunning(limits: ArgsHandlerLimits): [string, RunningEarlyLookup][] {
    return [...this.earlyRunning].filter(([, lookup]) => lookup.limits === limits && !lookup.isNeeded);
  }

  private getCurrent(outcomes: LruMap<string, LookupOutcome>, id: Fr): LookupOutcome | undefined {
    const outcome = outcomes.get(id.toString());
    return outcome && this.dateProvider.now() < outcome.endsAt ? outcome : undefined;
  }

  private getLimits(payloadType: number): ArgsHandlerLimits {
    return this.handlers[payloadType]?.limits ?? SHARED_LIMITS;
  }

  private async callHandler(lookup: ArgsLookup, replaced: AbortSignal, timeoutMs: number): Promise<FoundArgs> {
    const { request, inputs } = lookup;
    const { payload } = inputs;
    this.policy.assertAllows({ app: request.core.app, payload });
    const { payloadType } = payload;
    const handler = this.handlers[payloadType];
    if (!handler) {
      throw new RelayRejectedError('lookup-failed', 'never', `No handler for payloads of type ${payloadType}`);
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([lookup.signal, replaced, timeout]);
    try {
      // The calls to L1 do not notice the signal.
      return await execWithSignal(signal => handler.lookUp({ ...lookup, signal }), signal);
    } catch (err) {
      if (timeout.aborted) {
        throw new RelayRejectedError('lookup-failed', 'after-error', 'The lookup took too long');
      }
      if (replaced.aborted) {
        throw new RelayRejectedError('lookup-failed', 'after-error', 'The request needs another lookup');
      }
      throw err;
    }
  }
}

/**
 * Creates the handlers that the operator wants. They share a client for the servers that strangers choose, which does not
 * exist if none of them needs it.
 * @param deps.hasEarlyLookups - Whether something runs early lookups.
 */
export function createArgsLookups(
  { l1Resolvers, gateways, appServers, allowedHosts, oxide }: RelayLookupConfig,
  deps: Omit<OutboundClientDeps, 'allowedHosts'> &
    Pick<OxideHandlerDeps, 'chain' | 'outbox' | 'getL1State'> & { policy: ExecutionPolicy; hasEarlyLookups?: boolean },
): ArgsLookups {
  const client = gateways || appServers || oxide ? new OutboundClient({ ...deps, allowedHosts }) : undefined;
  const handlers = {
    [RelayPayloadType.L1_RESOLVER]: l1Resolvers ? new L1ResolverHandler(gateways ? client : undefined) : undefined,
    [RelayPayloadType.PLAIN_HTTP]: client && appServers ? new HttpHandler(client) : undefined,
    [RelayPayloadType.OXIDE_WITHDRAWAL]:
      client && oxide ? new OxideHandler({ ...deps, client, config: oxide }) : undefined,
  };
  return new ArgsLookups(handlers, deps.policy, deps.dateProvider, { hasEarlyLookups: deps.hasEarlyLookups });
}

function hashInputs(inputs: LookupInputs): string {
  return sha256(Buffer.from(jsonStringify(inputs))).toString('hex');
}
