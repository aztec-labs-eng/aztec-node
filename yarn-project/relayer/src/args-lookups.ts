import { LruMap } from '@aztec-labs/foundation/collection';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { DateProvider, execWithSignal } from '@aztec-labs/foundation/timer';
import { type LookupInputs, RelayPayloadType } from '@aztec-labs/relay-lib';
import { Buffer } from 'buffer';

import type { ArgsHandler, ArgsLookup } from './args-handler.js';
import { HttpHandler } from './http-handler.js';
import { OutboundClient, type OutboundClientDeps } from './outbound-client.js';
import { RelayRejectedError, type RelayResult, toRelayResult } from './rejection.js';
import { L1ResolverHandler } from './resolver-handler.js';
import type { RelayLookupConfig } from './settings.js';

/** Most lookups at once. */
const MAX_RUNNING = 32;

/** Time for a whole lookup, which can take several requests. */
const LOOKUP_TIMEOUT_MS = 30_000;

/** How long arguments can be used after they were asked for, even if nothing else changes, since a quote gets old. */
const MAX_ARGS_AGE_MS = 60_000;

/** Each result can have up to 256 KiB. */
const MAX_RESULTS = 128;

type LookupOutcome = { inputsHash: string; args: Buffer; endsAt: number };

/**
 * Runs the lookups of arguments, and remembers what they return for a while. The results are only for the inputs that
 * they were asked with: where the request and its messages are, their witnesses, and the payload. They are only in
 * memory, so a restart asks again, with the attempts that the request has left.
 */
export class ArgsLookups {
  private readonly running = new Map<string, AbortController>();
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
  public isBusyFor(id: Fr): boolean {
    return this.running.size >= MAX_RUNNING && !this.getCurrent(id);
  }

  /** Returns the arguments of a request if they were asked for with the same inputs not long ago. */
  public getArgs(id: Fr, inputs: LookupInputs): Buffer | undefined {
    const outcome = this.getCurrent(id);
    return outcome && outcome.inputsHash === hashInputs(inputs) ? outcome.args : undefined;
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
    this.running.get(id)?.abort();
    this.running.set(id, controller);
    this.outcomes.delete(id);
    try {
      return await toRelayResult(async () => {
        const args = await this.callHandler(lookup, controller.signal);
        if (!controller.signal.aborted) {
          this.outcomes.set(id, { inputsHash: hashInputs(inputs), args, endsAt: startedAt + MAX_ARGS_AGE_MS });
        }
      });
    } finally {
      if (this.running.get(id) === controller) {
        this.running.delete(id);
      }
    }
  }

  private getCurrent(id: Fr): LookupOutcome | undefined {
    const outcome = this.outcomes.get(id.toString());
    return outcome && this.dateProvider.now() < outcome.endsAt ? outcome : undefined;
  }

  private async callHandler(lookup: ArgsLookup, replaced: AbortSignal): Promise<Buffer> {
    const { payloadType } = lookup.inputs.payload;
    const handler = this.handlers[payloadType];
    if (!handler) {
      throw new RelayRejectedError('lookup-failed', 'never', `No handler for payloads of type ${payloadType}`);
    }
    const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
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

/** Creates the handlers that the operator wants, which share a client for the servers of apps. */
export function createArgsLookups(
  { l1Resolvers, appServers }: RelayLookupConfig,
  deps: OutboundClientDeps,
): ArgsLookups {
  const client = appServers ? new OutboundClient(deps) : undefined;
  const handlers = {
    [RelayPayloadType.L1_RESOLVER]: l1Resolvers ? new L1ResolverHandler(client) : undefined,
    [RelayPayloadType.PLAIN_HTTP]: client && new HttpHandler(client),
  };
  return new ArgsLookups(handlers, deps.dateProvider);
}

function hashInputs(inputs: LookupInputs): string {
  return sha256(Buffer.from(jsonStringify(inputs))).toString('hex');
}
