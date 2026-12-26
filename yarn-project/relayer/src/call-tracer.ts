import { partition } from '@aztec-labs/foundation/collection';
import { Semaphore } from '@aztec-labs/foundation/queue';
import {
  type Hex,
  type StateOverride,
  decodeAbiParameters,
  isAddressEqual,
  numberToHex,
  parseAbiParameters,
} from 'viem';

import { CallParticipants, type RawLog } from './call-participants.js';
import { describeError } from './errors.js';
import { HttpPostError, postJson } from './http-post.js';
import type { CanonicalL1State, RelayTransaction } from './l1-state.js';
import { SIMULATION_PROBE } from './simulation-probe.js';

/** Time that the L1 client can spend on a trace, in the format that it takes. */
const NODE_TIMEOUT = '5s';
/** Longer than that, so that the client is not still busy with a trace when the next one starts. */
const REQUEST_TIMEOUT_MS = 8000;
/** For all the requests of a call, and the time that it waits for the traces of others. */
const TRACE_TIMEOUT_MS = 25_000;
/** An answer has twice the bytes that {@link MAX_TRACE_SIZE} lets through, and some 5 MB of logs. */
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;
const MAX_CHECK_BYTES = 64 * 1024;

/**
 * Most that a trace can take, as {@link TRACE_SIZE_TRACER} counts it. With this, the calls that were made up to be as
 * expensive as possible took some 0.2 GB of memory and 0.4 seconds in geth.
 */
const MAX_TRACE_SIZE = 24 * 1024 * 1024;
const TOO_LARGE = 'RELAY_TRACE_TOO_LARGE';

/**
 * Adds up the bytes that `callTracer` would copy, without keeping them. A client copies the input and the output of each
 * call into its trace, and then copies the trace of each call into the one of its caller. So this counts each one as many
 * times as its depth, with something for the rest of the fields. It stops the execution once there are too many.
 *
 * Without this, a target could take down the L1 client: with 300,000 gas for calls with long inputs, a trace needs more
 * than 4 GB of memory. The timeout of the client does not prevent that.
 */
const TRACE_SIZE_TRACER = [
  '{size:0,depth:1,',
  'add:function(bytes){this.size+=bytes*this.depth;',
  `if(this.size>${MAX_TRACE_SIZE})throw '${TOO_LARGE}'},`,
  'enter:function(frame){this.depth++;this.add(500+frame.getInput().length)},',
  'exit:function(frame){this.add(frame.getOutput().length);this.depth--},',
  'fault:function(){},',
  'result:function(){return this.size}}',
].join('');

/** The types of calls that `callTracer` reports. Only a creation that failed can lack the address of what it called. */
const CREATIONS: ReadonlySet<unknown> = new Set(['CREATE', 'CREATE2']);

/** A call of a trace, with the calls that it made. */
type Frame = { type?: unknown; from?: unknown; to?: unknown; error?: unknown; calls?: unknown; logs?: unknown };

/** The call itself is why there is no trace of it, and not the L1 RPC. Another RPC would say the same. */
export abstract class UntraceableCallError extends Error {}

/** The gas of a call lets its trace take too much. Never depends on the state of L1. */
export class TraceGasLimitError extends UntraceableCallError {
  constructor(gasLimit: bigint, max: bigint) {
    super(`The gas limit ${gasLimit} of the transaction is above the ${max} that can be traced`);
    this.name = 'TraceGasLimitError';
  }
}

/** The calls of a transaction are too many or too long to trace them, in the current state of L1. */
export class TraceTooLargeError extends UntraceableCallError {
  constructor() {
    super('The calls of the transaction are too long to trace them');
    this.name = 'TraceTooLargeError';
  }
}

/**
 * The transaction failed in its trace. If it works in a simulation on the same block, its target can tell one from the
 * other, for example by a field of the block that nobody sets.
 */
export class TraceFailedError extends UntraceableCallError {
  constructor() {
    super('The transaction fails in its trace');
    this.name = 'TraceFailedError';
  }
}

/** No L1 RPC returned the trace. The message has no URLs. */
export class TraceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TraceError';
  }
}

export type CallTracerConfig = {
  /** L1 RPCs with `debug_traceCall`, in the order to try them. They can have credentials. */
  rpcUrls: readonly string[];
  /**
   * Most gas that a transaction can have to be traced, for L1 RPCs that do not take tracers written in JavaScript. If it
   * is set, this limit is the only one on the memory of a trace.
   */
  maxGas?: bigint;
};

/** What a transaction did. */
export type CallTrace = {
  participants: CallParticipants;
  /** Emitted by the contract that the transaction calls, and not by those that it calls in turn. */
  logs: RawLog[];
  /** What that contract calls, in lower case. */
  callees: string[];
};

type TracedTransaction = RelayTransaction & { value?: bigint; stateOverrides?: StateOverride };

type TraceBlock = Pick<CanonicalL1State, 'block' | 'nextBlock'>;

/**
 * Finds the addresses that take part in a transaction with `debug_traceCall`, in the same block where it is simulated.
 *
 * Uses its own requests and not a viem client, so that no error has a URL, answers have a limit, and a transaction that
 * makes an RPC fail is not sent to it again.
 */
export class CallTracer {
  /** One at a time, since each trace can take a lot of memory in the L1 client. */
  private readonly slot = new Semaphore(1);
  /** The RPCs that have shown that they can trace. */
  private readonly checked = new Set<string>();

  constructor(
    private readonly config: CallTracerConfig,
    private readonly timeoutMs = TRACE_TIMEOUT_MS,
  ) {}

  /**
   * Checks that some RPC can trace a transaction on a state. Asks again even if it could before.
   * @throws TraceError if none can.
   */
  public async check(state: TraceBlock, signal?: AbortSignal): Promise<void> {
    this.checked.clear();
    await this.withRpc(state, signal, () => Promise.resolve());
  }

  /**
   * Returns the addresses of all the calls of a transaction, and those in their logs.
   * @param maxParticipants - It stops adding addresses once there are more.
   * @throws UntraceableCallError if it is not safe to trace it or it fails there, and TraceError if no RPC can trace it.
   */
  public trace(
    tx: RelayTransaction,
    state: TraceBlock,
    maxParticipants: number,
    signal?: AbortSignal,
  ): Promise<CallTrace> {
    const { maxGas } = this.config;
    if (maxGas !== undefined && tx.gasLimit > maxGas) {
      return Promise.reject(new TraceGasLimitError(tx.gasLimit, maxGas));
    }
    return this.withRpc(state, signal, async (url, signal) => {
      const root = await this.traceWith(url, tx, state, signal);
      const participants = collectParticipants(root, maxParticipants);
      if (!isAddress(root.from, tx.sender) || !isAddress(root.to, tx.to)) {
        throw new TraceError('The trace is not the one of the transaction');
      } else if (root.error !== undefined) {
        throw new TraceFailedError();
      }
      return {
        participants,
        logs: asArray<RawLog>(root.logs),
        callees: asArray<Frame>(root.calls).map(({ to }) => String(to).toLowerCase()),
      };
    });
  }

  /** Runs something with the first RPC that works. Each one is only tried once. */
  private async withRpc<T>(
    state: TraceBlock,
    outerSignal: AbortSignal | undefined,
    run: (url: string, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
    await this.slot.acquire();
    try {
      let lastError: unknown;
      // First those that worked, so that one that does not is not checked again for each call.
      const [checked, others] = partition([...this.config.rpcUrls], url => this.checked.has(url));
      for (const url of [...checked, ...others]) {
        if (signal.aborted) {
          break;
        }
        try {
          if (!this.checked.has(url)) {
            await this.checkRpc(url, state, signal);
            this.checked.add(url);
          }
          return await run(url, signal);
        } catch (err) {
          if (err instanceof UntraceableCallError) {
            throw err;
          }
          lastError = err;
        }
      }
      outerSignal?.throwIfAborted();
      throw signal.aborted
        ? new TraceError(`No L1 RPC traced the call in ${this.timeoutMs}ms`)
        : new TraceError(describeError(lastError));
    } finally {
      this.slot.release();
    }
  }

  /** Checks that an RPC runs a transaction in the block that it is asked for, and shows all of its calls and logs. */
  private async checkRpc(url: string, state: TraceBlock, signal: AbortSignal): Promise<void> {
    const { nextBlock, block } = state;
    const { ethRecipient, silentCallee, tokenSender, tokenRecipient, contract, ...tx } = SIMULATION_PROBE;
    const fees = { maxFeePerGas: nextBlock.baseFee, maxPriorityFeePerGas: 0n };
    const probe: TracedTransaction = { ...tx, ...fees, to: contract, data: '0x' };
    const root = await this.traceWith(url, probe, state, signal);
    const participants = collectParticipants(root, 100);
    if (![ethRecipient, silentCallee, tokenSender, tokenRecipient].every(address => participants.has(address))) {
      throw new TraceError('debug_traceCall of the L1 RPC does not return all the calls and logs');
    }

    const log = asArray<RawLog>(root.logs).find(({ data }) => data.length === 2 + 4 * 64);
    const seen = log && decodeAbiParameters(parseAbiParameters('uint256, uint256, uint256, bytes32'), log.data);
    const expected = [nextBlock.number, nextBlock.timestamp, nextBlock.baseFee, block.hash];
    if (!seen || !expected.every((value, i) => value === seen[i])) {
      throw new TraceError('debug_traceCall of the L1 RPC ignores the number, the time or the base fee of the block');
    }

    // One that ignored the hash would use its last block, which can be the same one by chance.
    const otherBlock = { ...state, block: { ...block, hash: numberToHex(BigInt(block.hash) ^ 1n, { size: 32 }) } };
    const other = await this.request(url, probe, otherBlock, 'callTracer', MAX_CHECK_BYTES, signal);
    if (other.status === 'ok') {
      throw new TraceError('debug_traceCall of the L1 RPC ignores the hash of the block');
    }
  }

  private async traceWith(url: string, tx: TracedTransaction, state: TraceBlock, signal: AbortSignal): Promise<Frame> {
    if (this.config.maxGas === undefined) {
      const answer = await this.request(url, tx, state, TRACE_SIZE_TRACER, MAX_CHECK_BYTES, signal);
      const size = answer.status === 'ok' ? answer.result : undefined;
      // Some clients go on to the end whatever the tracer throws.
      if ((answer.status === 'error' && answer.message.includes(TOO_LARGE)) || Number(size) > MAX_TRACE_SIZE) {
        throw new TraceTooLargeError();
      }
      if (typeof size !== 'number' || !(size >= 0)) {
        throw new TraceError(
          'The L1 RPC did not run the JavaScript tracer that measures a call before its trace' + describeAnswer(answer),
        );
      }
    }
    const answer = await this.request(url, tx, state, 'callTracer', MAX_ANSWER_BYTES, signal);
    if (answer.status === 'error' || !isObject(answer.result)) {
      throw new TraceError('The L1 RPC did not return the trace of the call' + describeAnswer(answer));
    }
    return answer.result;
  }

  private async request(
    url: string,
    {
      sender,
      to,
      data,
      gasLimit,
      value = 0n,
      stateOverrides = [],
      maxFeePerGas,
      maxPriorityFeePerGas,
    }: TracedTransaction,
    { block, nextBlock }: TraceBlock,
    tracer: string,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<RpcAnswer> {
    const tx = {
      from: sender,
      to,
      data,
      value: numberToHex(value),
      gas: numberToHex(gasLimit),
      maxFeePerGas: numberToHex(maxFeePerGas),
      maxPriorityFeePerGas: numberToHex(maxPriorityFeePerGas),
    };
    const options = {
      tracer,
      ...(tracer === 'callTracer' ? { tracerConfig: { withLog: true } } : {}),
      timeout: NODE_TIMEOUT,
      blockOverrides: {
        number: numberToHex(nextBlock.number),
        time: numberToHex(nextBlock.timestamp),
        baseFeePerGas: numberToHex(nextBlock.baseFee),
      },
      ...(stateOverrides.length > 0 ? { stateOverrides: formatOverrides(stateOverrides) } : {}),
    };
    const params = [tx, { blockHash: block.hash }, options];
    const body = { jsonrpc: '2.0', id: 1, method: 'debug_traceCall', params };
    try {
      const answer = await postJson(url, body, { timeoutMs: REQUEST_TIMEOUT_MS, maxBytes, signal });
      return parseAnswer(answer.body, answer.status);
    } catch (err) {
      throw err instanceof HttpPostError ? new TraceError(`The L1 RPC did not trace the call: ${err.message}`) : err;
    }
  }
}

function formatOverrides(overrides: StateOverride) {
  return Object.fromEntries(
    overrides.map(({ address, balance, code }) => [
      address,
      { ...(balance === undefined ? {} : { balance: numberToHex(balance) }), ...(code ? { code } : {}) },
    ]),
  );
}

type RpcAnswer = { status: 'ok'; result: unknown } | { status: 'error'; code: number; message: string };

function parseAnswer(body: string, status: number): RpcAnswer {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    throw new TraceError(`The L1 RPC did not answer debug_traceCall with JSON (HTTP status ${status})`);
  }
  if (isObject(answer) && isObject(answer.error)) {
    return { status: 'error', code: Number(answer.error.code), message: String(answer.error.message) };
  }
  if (!isObject(answer) || answer.result === undefined || answer.result === null) {
    throw new TraceError(`The L1 RPC did not give a valid answer to debug_traceCall (HTTP status ${status})`);
  }
  return { status: 'ok', result: answer.result };
}

/** Leaves out the message of the RPC, which can repeat its URL. */
function describeAnswer(answer: RpcAnswer): string {
  return answer.status === 'error' ? ` (JSON-RPC error ${answer.code})` : '';
}

/** Walks a trace without recursion, since a target can make a thousand calls one inside the other. */
function collectParticipants(root: Frame, max: number): CallParticipants {
  const participants = new CallParticipants(max);
  const pending: Frame[] = [root];
  for (let frame = pending.pop(); frame; frame = pending.pop()) {
    if (!isObject(frame) || typeof frame.type !== 'string') {
      throw new TraceError('The L1 RPC returned something that is not a trace');
    }
    const { type, from, to, error } = frame;
    participants.add(from);
    if (to !== undefined || error === undefined || !CREATIONS.has(type)) {
      participants.add(to);
    }
    asArray<RawLog>(frame.logs).forEach(log => participants.addLog(log));
    asArray<Frame>(frame.calls).forEach(call => pending.push(call));
  }
  return participants;
}

/** Returns a list of a trace, which clients leave out if it is empty. Its items are not checked. */
function asArray<T>(value: unknown): T[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TraceError('The L1 RPC returned something that is not a trace');
  }
  return value;
}

function isAddress(value: unknown, expected: Hex): boolean {
  return typeof value === 'string' && isAddressEqual(value as Hex, expected);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
