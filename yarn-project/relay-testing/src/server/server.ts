import { LruMap } from '@aztec-labs/foundation/collection';
import type { Logger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { Timer } from '@aztec-labs/foundation/timer';
import { Buffer } from 'buffer';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'http';
import { setTimeout as delay } from 'timers/promises';
import { type Hex, keccak256 } from 'viem';

import { computeAnswer } from '../answers.js';
import { MAX_DELAY_MS, type ServerScenario, parseServerScenario } from '../scenarios.js';
import type { RelayTestServerConfig } from './config.js';
import { parseQuestion } from './question.js';

/** What the server takes from strangers, since anyone can reach it. */
export type RelayTestServerLimits = {
  /** Most requests at once. The server answers more than these with status 503, which relayers try again. */
  maxConcurrentRequests: number;
  /** The longest body that relayers send. */
  maxBodyBytes: number;
  /** Time for a client to send a whole request. */
  requestTimeoutMs: number;
  /** How many relay requests the server remembers the failures of. It forgets the least recent ones first. */
  maxTrackedRequests: number;
};

const DEFAULT_LIMITS: RelayTestServerLimits = {
  maxConcurrentRequests: 32,
  maxBodyBytes: 256 * 1024,
  requestTimeoutMs: 10_000,
  maxTrackedRequests: 10_000,
};

const MAX_URL_LENGTH = 256;
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_CONNECTIONS = 512;

/** Longer than load balancers keep a connection that is not in use, so that they never send a request to a closed one. */
const KEEP_ALIVE_TIMEOUT_MS = 620_000;

/** Longer than any answer that relayers read. */
const LARGE_RESPONSE_PADDING = 300 * 1024;

const JSON_TYPE = 'application/json';

type Answer = { status: number; body: string; contentType?: string; headers?: Record<string, string> };

/**
 * Answers the questions of test relay requests, both as the server of a request and as the gateway of a resolver, in the
 * way that the path of the URL says. The answer to a question is always the same and everyone can compute it, so there
 * is nothing to protect here other than the server itself. It makes no requests, and logs nothing that clients send
 * other than the scenario and the ID of the relay request.
 *
 * It speaks HTTP, for something in front of it that has the certificate. How many times it failed for each request is
 * only in memory, so there can be only one of it behind a host name.
 */
export class RelayTestServer {
  private readonly server: Server;
  private readonly limits: RelayTestServerLimits;
  private readonly failures: LruMap<string, number>;
  private readonly stopping = new AbortController();
  private activeRequests = 0;

  constructor(
    private readonly config: RelayTestServerConfig,
    private readonly log: Logger,
    limits: Partial<RelayTestServerLimits> = {},
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.failures = new LruMap(this.limits.maxTrackedRequests);
    const { requestTimeoutMs } = this.limits;
    this.server = createServer(
      {
        maxHeaderSize: MAX_HEADER_BYTES,
        requestTimeout: requestTimeoutMs,
        headersTimeout: requestTimeoutMs,
        connectionsCheckingInterval: Math.min(requestTimeoutMs, 1000),
        keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
      },
      (req, res) => void this.handle(req, res),
    );
    this.server.maxConnections = MAX_CONNECTIONS;
  }

  /** Starts listening, and returns the port. */
  public async start(): Promise<number> {
    const { promise, resolve, reject } = promiseWithResolvers<void>();
    this.server.once('error', reject).listen(this.config.port, this.config.host, resolve);
    await promise;
    const address = this.server.address();
    const port = typeof address === 'object' && address ? address.port : this.config.port;
    this.log.info(`Relay test server listening on port ${port}`, { port });
    return port;
  }

  /** Stops listening, and drops the requests that wait for a delay. */
  public async stop(): Promise<void> {
    this.stopping.abort();
    const { promise, resolve } = promiseWithResolvers<void>();
    this.server.close(() => resolve());
    this.server.closeAllConnections();
    await promise;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A client that leaves is not an error of the server.
    req.on('error', () => {});
    res.on('error', () => {});
    if (req.url === '/health') {
      return send(res, { status: 200, body: '{"status":"ok"}' });
    }
    if (this.activeRequests >= this.limits.maxConcurrentRequests) {
      return reject(res, 503, 'Too many requests');
    }
    this.activeRequests++;
    try {
      await this.handleQuestion(req, res);
    } catch (err) {
      if (!res.destroyed) {
        this.log.error('Failed to answer a request', { error: err instanceof Error ? err.name : 'unknown' });
        reject(res, 500, 'Internal error');
      }
    } finally {
      this.activeRequests--;
    }
  }

  private async handleQuestion(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const timer = new Timer();
    const { url = '', method, headers } = req;
    if (url.length > MAX_URL_LENGTH) {
      return reject(res, 414, 'The URL is too long');
    }
    const scenario = readScenario(url);
    if (!scenario) {
      return reject(res, 404, 'There is no such scenario');
    }
    if (method !== 'POST') {
      return reject(res, 405, 'Only POST is supported', { allow: 'POST' });
    }
    if (headers['content-type']?.split(';')[0].trim().toLowerCase() !== JSON_TYPE) {
      return reject(res, 415, 'Only JSON is supported');
    }
    const body = await this.readBody(req);
    if (!body) {
      return reject(res, 413, 'The body is too long');
    }
    const question = parseQuestion(body);
    if (!question) {
      return reject(res, 400, 'The body is not a test relay request');
    }
    const { requestId } = question;
    const answer = await this.answer(scenario, requestId, computeAnswer(question.question), res);
    send(res, answer);
    this.log.info(`Answered relay request with status ${answer.status}`, {
      scenario,
      requestId,
      status: answer.status,
      durationMs: Math.round(timer.ms()),
    });
  }

  private async answer(scenario: ServerScenario, requestId: Hex, answer: Hex, res: ServerResponse): Promise<Answer> {
    const body = JSON.stringify({ data: answer });
    const [type, value] = scenario.split('-');
    if (type === 'delay') {
      await this.wait(Number(value), res);
      return { status: 200, body };
    }
    if (type === 'fail') {
      const key = `${requestId}:${scenario}`;
      const failures = this.failures.get(key) ?? 0;
      if (failures < Number(value)) {
        this.failures.set(key, failures + 1);
        return { status: 503, body: '{"error":"Failing on purpose"}' };
      }
      return { status: 200, body };
    }
    switch (scenario) {
      case 'bad-json':
        return { status: 200, body: body.slice(0, body.length / 2) };
      case 'bad-hex':
        return { status: 200, body: JSON.stringify({ data: answer.slice(0, -1) }) };
      case 'bad-type':
        return { status: 200, body, contentType: 'text/html' };
      case 'bad-status':
        return { status: 404, body };
      case 'wrong-answer':
        return { status: 200, body: JSON.stringify({ data: keccak256(answer) }) };
      case 'too-large':
        return { status: 200, body: JSON.stringify({ padding: '0'.repeat(LARGE_RESPONSE_PADDING), data: answer }) };
      default:
        return { status: 200, body };
    }
  }

  /** Waits, unless the client leaves or the server stops first. */
  private async wait(ms: number, res: ServerResponse): Promise<void> {
    const left = new AbortController();
    const leave = () => left.abort();
    res.once('close', leave);
    try {
      await delay(Math.min(ms, MAX_DELAY_MS), undefined, {
        signal: AbortSignal.any([left.signal, this.stopping.signal]),
      });
    } finally {
      res.off('close', leave);
    }
  }

  /** Reads the body of a request. Returns undefined if it is longer than the limit, without reading the rest. */
  private async readBody(req: IncomingMessage): Promise<Buffer | undefined> {
    const { maxBodyBytes } = this.limits;
    if (Number(req.headers['content-length'] ?? 0) > maxBodyBytes) {
      return undefined;
    }
    const chunks: Buffer[] = [];
    let length = 0;
    // Stopping in the middle must not close the connection, which still needs its answer.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > maxBodyBytes) {
        return undefined;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
}

/** Reads the scenario in a path, which can have a segment of zeros before it. The query is only there for its length. */
function readScenario(url: string): ServerScenario | undefined {
  const [, name] = /^\/(?:0*\/)?([^/]+)$/.exec(url.split('?')[0]) ?? [];
  return name === undefined ? undefined : parseServerScenario(name);
}

/** Answers a request that the server did not read in full, so its connection cannot be used again. */
function reject(res: ServerResponse, status: number, error: string, headers: Record<string, string> = {}): void {
  send(res, { status, body: JSON.stringify({ error }), headers: { ...headers, connection: 'close' } });
}

function send(res: ServerResponse, { status, body, contentType = JSON_TYPE, headers = {} }: Answer): void {
  res
    .writeHead(status, { ...headers, 'content-type': contentType, 'content-length': Buffer.byteLength(body) })
    .end(body);
}
