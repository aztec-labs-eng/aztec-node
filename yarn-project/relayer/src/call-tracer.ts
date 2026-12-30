import { asyncPool } from '@aztec-labs/foundation/async-pool';
import { compactArray, partition } from '@aztec-labs/foundation/collection';
import { HttpPostError, postJson } from '@aztec-labs/foundation/http-post';
import { Semaphore } from '@aztec-labs/foundation/queue';
import {
  type Hex,
  type StateOverride,
  decodeAbiParameters,
  isAddressEqual,
  isHex,
  numberToHex,
  parseAbiParameters,
  size,
  slice,
} from 'viem';

import { CallParticipants, type RawLog } from './call-participants.js';
import { describeError } from './errors.js';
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
/** Several times what the longest code takes, with two characters per byte. */
const MAX_CODE_ANSWER_BYTES = 1024 * 1024;
const MAX_CONCURRENT_CODE_REQUESTS = 8;

/** Start of the code of an account that delegates to another one, whose address comes next (EIP-7702). */
const DELEGATION_PREFIX = '0xef0100';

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
  private lastRequestId = 0;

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
   * Returns the addresses of all the calls of a transaction, those in their logs, and those whose code runs in an account
   * that delegates to them, which the trace does not show.
   * @param tx - Has to call a contract.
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
      const { participants, callees } = collectParticipants(root, maxParticipants);
      if (!isAddress(root.from, tx.sender) || !isAddress(root.to, tx.to)) {
        throw new TraceError('The trace is not the one of the transaction');
      } else if (root.error !== undefined) {
        throw new TraceFailedError();
      }
      // With too many, more of them would make no difference.
      if (!participants.isOverLimit) {
        const delegates = await this.findDelegates(url, tx.to, callees.toArray(), state, signal);
        delegates.forEach(address => participants.add(address));
      }
      return {
        participants,
        logs: asArray<RawLog>(root.logs),
        callees: asArray<Frame>(root.calls).map(({ to }) => String(to).toLowerCase()),
      };
    });
  }

  /**
   * Returns the addresses that some accounts delegate to. A transaction without authorizations cannot change that, so it
   * is enough to look before it. Clients do not follow a second delegation, so neither does this.
   * @param contract - One of the accounts that has code for sure, to notice an RPC that does not find any.
   */
  private async findDelegates(
    url: string,
    contract: Hex,
    accounts: Hex[],
    state: TraceBlock,
    signal: AbortSignal,
  ): Promise<Hex[]> {
    const delegates = await asyncPool(MAX_CONCURRENT_CODE_REQUESTS, accounts, async account => {
      const code = await this.getCode(url, account, state, signal);
      if (code === '0x' && isAddressEqual(account, contract)) {
        throw new TraceError('The L1 RPC does not find the code of the contract that the transaction calls');
      }
      return code.toLowerCase().startsWith(DELEGATION_PREFIX) && size(code) === 23 ? slice(code, 3) : undefined;
    });
    return compactArray(delegates);
  }

  private async getCode(url: string, address: Hex, { block }: TraceBlock, signal: AbortSignal): Promise<Hex> {
    const params = [address, { blockHash: block.hash }];
    const answer = await this.request(url, 'eth_getCode', params, MAX_CODE_ANSWER_BYTES, signal);
    if (answer.status === 'error' || !isHex(answer.result)) {
      throw new TraceError('The L1 RPC did not return the code of an account' + describeAnswer(answer));
    }
    return answer.result;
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
    const { participants } = collectParticipants(root, 100);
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
    const other = await this.requestTrace(url, probe, otherBlock, 'callTracer', MAX_CHECK_BYTES, signal);
    if (other.status === 'ok') {
      throw new TraceError('debug_traceCall of the L1 RPC ignores the hash of the block');
    }
    await this.getCode(url, contract, state, signal);
    const otherParams = [contract, { blockHash: otherBlock.block.hash }];
    const otherCode = await this.request(url, 'eth_getCode', otherParams, MAX_CODE_ANSWER_BYTES, signal);
    if (otherCode.status === 'ok') {
      throw new TraceError('eth_getCode of the L1 RPC ignores the hash of the block');
    }
  }

  private async traceWith(url: string, tx: TracedTransaction, state: TraceBlock, signal: AbortSignal): Promise<Frame> {
    if (this.config.maxGas === undefined) {
      const answer = await this.requestTrace(url, tx, state, TRACE_SIZE_TRACER, MAX_CHECK_BYTES, signal);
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
    const answer = await this.requestTrace(url, tx, state, 'callTracer', MAX_ANSWER_BYTES, signal);
    if (answer.status === 'error' || !isObject(answer.result)) {
      throw new TraceError('The L1 RPC did not return the trace of the call' + describeAnswer(answer));
    }
    return answer.result;
  }

  private requestTrace(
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
    return this.request(url, 'debug_traceCall', [tx, { blockHash: block.hash }, options], maxBytes, signal);
  }

  private async request(
    url: string,
    method: 'debug_traceCall' | 'eth_getCode',
    params: unknown[],
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<RpcAnswer> {
    const id = ++this.lastRequestId;
    const body = { jsonrpc: '2.0', id, method, params };
    try {
      const answer = await postJson(url, body, { timeoutMs: REQUEST_TIMEOUT_MS, maxBytes, signal });
      return parseAnswer(answer, method, id);
    } catch (err) {
      throw err instanceof HttpPostError ? new TraceError(`The L1 RPC did not answer ${method}: ${err.message}`) : err;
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

/** Some servers send their errors with an HTTP status of failure, or without an ID, but a result needs both right. */
function parseAnswer({ status, body }: { status: number; body: string }, method: string, id: number): RpcAnswer {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    throw new TraceError(`The L1 RPC did not answer ${method} with JSON (HTTP status ${status})`);
  }
  if (isObject(answer) && isObject(answer.error) && (answer.id ?? id) === id) {
    return { status: 'error', code: Number(answer.error.code), message: String(answer.error.message) };
  }
  const isSuccess = status >= 200 && status <= 299;
  if (!isSuccess || !isObject(answer) || answer.id !== id || answer.result === undefined || answer.result === null) {
    throw new TraceError(`The L1 RPC did not give a valid answer to ${method} (HTTP status ${status})`);
  }
  return { status: 'ok', result: answer.result };
}

/** Leaves out the message of the RPC, which can repeat its URL. */
function describeAnswer(answer: RpcAnswer): string {
  return answer.status === 'error' ? ` (JSON-RPC error ${answer.code})` : '';
}

/**
 * Returns who takes part in a trace, and which of them it calls, up to a limit. Walks it without recursion, since a target
 * can make a thousand calls one inside the other.
 */
function collectParticipants(root: Frame, max: number): { participants: CallParticipants; callees: CallParticipants } {
  const [participants, callees] = [new CallParticipants(max), new CallParticipants(max)];
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const frame = pending.pop();
    if (!isObject(frame) || typeof frame.type !== 'string') {
      throw new TraceError('The L1 RPC returned something that is not a trace');
    }
    const { type, from, to, error } = frame;
    participants.add(from);
    if (to !== undefined || error === undefined || !CREATIONS.has(type)) {
      participants.add(to);
      callees.add(to);
    }
    asArray<RawLog>(frame.logs).forEach(log => participants.addLog(log));
    asArray(frame.calls).forEach(call => pending.push(call));
  }
  return { participants, callees };
}

/** Returns a list of a trace, which clients leave out if it is empty. Its items are not checked. */
function asArray<T = unknown>(value: unknown): T[] {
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
