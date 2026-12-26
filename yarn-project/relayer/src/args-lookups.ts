import { LruMap } from '@aztec-labs/foundation/collection';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { DateProvider, execWithSignal } from '@aztec-labs/foundation/timer';
import { type LookupInputs, RelayPayloadType } from '@aztec-labs/relay-lib';
import { Buffer } from 'buffer';

import type { ArgsHandler, ArgsHandlerLimits, ArgsLookup, FoundArgs } from './args-handler.js';
import { HttpHandler } from './http-handler.js';
import type { CanonicalL1State } from './l1-state.js';
import { OutboundClient, type OutboundClientDeps } from './outbound-client.js';
import { OxideHandler, type OxideHandlerDeps } from './oxide-handler.js';
import { RelayRejectedError, type RelayResult, toRelayResult } from './rejection.js';
import { L1ResolverHandler } from './resolver-handler.js';
import type { RelayLookupConfig } from './settings.js';

/** Limits that the handlers without their own ones share. A quote gets old in a minute, even if nothing else changes. */
const SHARED_LIMITS: ArgsHandlerLimits = { timeoutMs: 30_000, maxArgsAgeMs: 60_000, maxRunning: 32 };

/** Each result can have up to 256 KiB. */
const MAX_RESULTS = 128;

type RunningLookup = { controller: AbortController; limits: ArgsHandlerLimits };
type LookupOutcome = { inputsHash: string; found: FoundArgs; endsAt: number };

/**
 * Runs the lookups of arguments, and remembers what they return for a while. The results are only for the inputs that
 * they were asked with: where the request and its messages are, their witnesses, and the payload. They are only in
 * memory, so a restart asks again, with the attempts that the request has left.
 */
export class ArgsLookups {
  private readonly running = new Map<string, RunningLookup>();
  private readonly outcomes = new LruMap<string, LookupOutcome>(MAX_RESULTS);

  /** @param handlers - By the type of the payloads that each one handles. */
  constructor(
    private readonly handlers: Partial<Record<number, ArgsHandler>>,
    private readonly dateProvider = new DateProvider(),
  ) {}

  public canHandle(payloadType: number): boolean {
    return this.handlers[payloadType] !== undefined;
  }

  /** Returns whether a lookup for a request has to wait until others end. */
  public isBusyFor(id: Fr, payloadType: number): boolean {
    const limits = this.getLimits(payloadType);
    const running = [...this.running.values()].filter(lookup => lookup.limits === limits);
    return running.length >= limits.maxRunning && !this.getCurrent(id);
  }

  /**
   * Returns the arguments of a request if they were asked for with the same inputs not long ago, and they can still be
   * used on an L1 state. Never throws.
   */
  public getArgs(id: Fr, inputs: LookupInputs, state: CanonicalL1State): Promise<RelayResult<Buffer | undefined>> {
    return toRelayResult(async () => {
      const outcome = this.getCurrent(id);
      if (!outcome || outcome.inputsHash !== hashInputs(inputs)) {
        return undefined;
      }
      const { args, isValidOn } = outcome.found;
      return !isValidOn || (await isValidOn(state)) ? args : undefined;
    });
  }

  /**
   * Looks up the arguments of a request, for {@link getArgs} to return them. If there is another lookup for the same
   * request, which can only be for other inputs, stops it. Never throws.
   */
  public async run(lookup: ArgsLookup): Promise<RelayResult<void>> {
    const { request, inputs } = lookup;
    const id = request.id.toString();
    const startedAt = this.dateProvider.now();
    const controller = new AbortController();
    const limits = this.getLimits(inputs.payload.payloadType);
    this.running.get(id)?.controller.abort();
    this.running.set(id, { controller, limits });
    this.outcomes.delete(id);
    try {
      return await toRelayResult(async () => {
        const found = await this.callHandler(lookup, controller.signal, limits.timeoutMs);
        if (!controller.signal.aborted) {
          const endsAt = startedAt + limits.maxArgsAgeMs;
          this.outcomes.set(id, { inputsHash: hashInputs(inputs), found, endsAt });
        }
      });
    } finally {
      if (this.running.get(id)?.controller === controller) {
        this.running.delete(id);
      }
    }
  }

  private getCurrent(id: Fr): LookupOutcome | undefined {
    const outcome = this.outcomes.get(id.toString());
    return outcome && this.dateProvider.now() < outcome.endsAt ? outcome : undefined;
  }

  private getLimits(payloadType: number): ArgsHandlerLimits {
    return this.handlers[payloadType]?.limits ?? SHARED_LIMITS;
  }

  private async callHandler(lookup: ArgsLookup, replaced: AbortSignal, timeoutMs: number): Promise<FoundArgs> {
    const { payloadType } = lookup.inputs.payload;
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
 */
export function createArgsLookups(
  { l1Resolvers, appServers, oxide }: RelayLookupConfig,
  deps: OutboundClientDeps & Pick<OxideHandlerDeps, 'chain' | 'outbox' | 'getL1State'>,
): ArgsLookups {
  const client = appServers || oxide ? new OutboundClient(deps) : undefined;
  const appClient = appServers ? client : undefined;
  const handlers = {
    [RelayPayloadType.L1_RESOLVER]: l1Resolvers ? new L1ResolverHandler(appClient) : undefined,
    [RelayPayloadType.PLAIN_HTTP]: appClient && new HttpHandler(appClient),
    [RelayPayloadType.OXIDE_WITHDRAWAL]:
      client && oxide ? new OxideHandler({ ...deps, client, config: oxide }) : undefined,
  };
  return new ArgsLookups(handlers, deps.dateProvider);
}

function hashInputs(inputs: LookupInputs): string {
  return sha256(Buffer.from(jsonStringify(inputs))).toString('hex');
}
