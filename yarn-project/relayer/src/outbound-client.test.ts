import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { inspect } from '@aztec-labs/foundation/inspect';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash, L2Block } from '@aztec-labs/stdlib/block';
import { Buffer } from 'buffer';
import { mkdtemp, rm } from 'fs/promises';
import type { RequestListener, ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { createServer } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import type { TLSSocket } from 'tls';
import { runInThisContext } from 'vm';
import { gzipSync } from 'zlib';

import { AllowedHosts } from './allowed-hosts.js';
import {
  DEFAULT_OUTBOUND_LIMITS,
  type LookupContext,
  OutboundClient,
  type OutboundLimits,
  type OutboundProfile,
  type OutboundRequest,
} from './outbound-client.js';
import type { OutboundError } from './outbound-error.js';
import { OutboundLimiter } from './outbound-limiter.js';
import { isPublicAddress } from './public-address.js';
import { type OpenConnection, type OutboundNetwork, openConnection } from './public-connection.js';
import { type CapturedRequest, RelayRequestStore, openRelayRequestDatabase } from './request-store.js';
import { FakeAppServer, TEST_CERTIFICATE } from './test/fake_app_server.js';
import { makeCapturedRequest, makeExecutionPayload, makeRelayCore } from './test/requests.js';

const LOOPBACK = '127.0.0.1';
/** Another way to reach the same servers, that is not allowed. */
const MAPPED_LOOPBACK = '::ffff:127.0.0.1';

describe('OutboundClient', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const url = 'https://app.one.test/lookup?id=1';

  let dataDirectory: string;
  let database: AztecAsyncKVStore;
  let requests: RelayRequestStore;
  let blockNumber: number;

  let server: FakeAppServer;
  /** The servers of each host name. The others are at {@link server}. */
  let servers: Record<string, FakeAppServer>;
  /** Takes the place of the DNS servers. */
  let resolve: (hostname: string) => string[] | Promise<string[]>;
  let network: Partial<OutboundNetwork>;
  /** The last port that the client asked for. The servers of the tests cannot have it. */
  let requestedPort: number | undefined;
  /** Gets each connection before the client can use it. */
  let onSocket: (socket: TLSSocket) => void;

  let client: OutboundClient;
  let context: LookupContext;

  const openDatabase = async () => {
    database = await openRelayRequestDatabase({ dataDirectory, dataStoreMapSizeKb: 100_000 });
    requests = new RelayRequestStore(database, {
      deployment,
      initialBlockHash: BlockHash.ZERO,
      limits: { maxRequests: 1000, maxPayloadBytes: 10_000_000 },
    });
  };

  const connect: OpenConnection = (hostname, port, signal) => {
    requestedPort = port;
    const socket = openConnection(hostname, (servers[hostname] ?? server).port, signal, {
      resolve: async name => (await resolve(name)).map(address => ({ address, family: address.includes(':') ? 6 : 4 })),
      isAllowed: address => address === LOOPBACK,
      ca: TEST_CERTIFICATE,
      ...network,
    });
    onSocket(socket);
    return socket;
  };

  const makeClient = (limits: Partial<OutboundLimits> = {}, allowedHosts = AllowedHosts.ALL) =>
    (client = new OutboundClient({
      tracker: {
        get requests() {
          return requests;
        },
      },
      allowedHosts,
      limits: { ...DEFAULT_OUTBOUND_LIMITS, ...limits },
      connect,
    }));

  /** Saves a request of an app, and returns the context of its lookups. */
  const addRequest = async (app = 4): Promise<LookupContext> => {
    const payload = makeExecutionPayload();
    const core = { ...makeRelayCore(payload), app: AztecAddress.fromNumberUnsafe(app) };
    const request: CapturedRequest = makeCapturedRequest(deployment, { payload, core });
    blockNumber++;
    await requests.addBlock(await L2Block.random(BlockNumber(blockNumber), { txsPerBlock: 0 }), [request]);
    return { request, isExecutable: true };
  };

  const send = (request: Partial<OutboundRequest> = {}, lookup = context) =>
    client.send(lookup, { url, method: 'POST', ...request });

  /** Returns the error of a request that has to fail. */
  const fail = (request?: Partial<OutboundRequest>, lookup?: LookupContext): Promise<OutboundError> =>
    send(request, lookup).then(
      () => Promise.reject(new Error('The request did not fail')),
      err => err,
    );

  /** Answers with a start, and then with the same data until the other side closes the connection. */
  const flood = (res: ServerResponse, start: string, data: string) => {
    const socket = res.socket!;
    socket.write(start);
    const write = () => {
      let canWrite = true;
      while (canWrite) {
        canWrite = !socket.destroyed && socket.write(data);
      }
    };
    socket.on('drain', write);
    write();
  };

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), 'outbound-client-test-'));
    blockNumber = 0;
    await openDatabase();
    server = await FakeAppServer.start();
    servers = {};
    resolve = () => [LOOPBACK];
    network = {};
    requestedPort = undefined;
    onSocket = () => {};
    makeClient();
    context = await addRequest();
  });

  afterEach(async () => {
    await server.waitUntilUnused();
    await server.stop();
    await database.close();
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
  });

  it('sends a request and returns its response', async () => {
    server.respond = (_, res) => res.writeHead(201, { 'x-test': 'yes' }).end('{"data":"0xabcd"}');
    const body = '{"version":1}';
    const response = await send({ headers: { 'Content-Type': 'application/json' }, body });
    expect(response.status).toBe(201);
    expect(response.headers.get('x-test')).toBe('yes');
    expect(response.body.toString()).toBe('{"data":"0xabcd"}');
    expect(server.requests).toEqual([expect.objectContaining({ method: 'POST', url: '/lookup?id=1', body })]);
    expect(requestedPort).toBe(443);
  });

  it('takes the longest arguments that a call can have', async () => {
    const answer = JSON.stringify({ data: `0x${'ab'.repeat(65_536)}` });
    server.respond = (_, res) => res.end(answer);
    expect((await send()).body.toString()).toBe(answer);
  });

  describe('destination', () => {
    it.each([
      'http://app.one.test/',
      'https://user:password@app.one.test/',
      'https://app.one.test:8443/',
      'https://127.0.0.1/',
      'https://2130706433/',
      'https://[::1]/',
      `https://app.one.test/${'a'.repeat(20_000)}`,
    ])('does not connect to "%s"', async invalid => {
      expect(await fail({ url: invalid })).toMatchObject({ reason: 'invalid-url', retryAfterMs: undefined });
      expect(server.connectionCount).toBe(0);
    });

    it('does not connect to the network of the node', async () => {
      network = { isAllowed: isPublicAddress };
      expect(await fail()).toMatchObject({ reason: 'blocked-address', retryAfterMs: undefined });
      expect(server.connectionCount).toBe(0);
    });

    it('does not connect to a name if any of its addresses is not allowed', async () => {
      resolve = () => [LOOPBACK, LOOPBACK, LOOPBACK, MAPPED_LOOPBACK];
      expect((await fail()).reason).toBe('blocked-address');
      expect(server.connectionCount).toBe(0);
    });

    it('checks the addresses of a name each time that it connects', async () => {
      await send();
      resolve = () => [MAPPED_LOOPBACK];
      expect((await fail()).reason).toBe('blocked-address');
      expect(server.connectionCount).toBe(1);
    });

    it('fails if the name has no address', async () => {
      resolve = () => [];
      expect(await fail()).toMatchObject({ reason: 'no-response', retryAfterMs: expect.any(Number) });
    });

    it('tries another address if one does not work', async () => {
      // Nobody listens at this address, since the servers of the tests are only at the first one.
      network = { isAllowed: () => true };
      resolve = () => ['127.0.0.9', LOOPBACK];
      expect((await send()).status).toBe(200);
    });

    it('tries few of the addresses of a name', async () => {
      network = { isAllowed: () => true };
      resolve = () => [...times(20, i => `127.0.0.${i + 10}`), LOOPBACK];
      expect((await fail()).reason).toBe('no-response');
    });

    it('does not follow redirects', async () => {
      const other = await FakeAppServer.start();
      try {
        servers['other.two.test'] = other;
        for (const status of [301, 302, 303, 307, 308]) {
          server.respond = (_, res) => res.writeHead(status, { location: 'https://other.two.test/' }).end('moved');
          expect(await fail({}, await addRequest())).toMatchObject({ reason: 'redirect', retryAfterMs: undefined });
        }
        expect(other.connectionCount).toBe(0);
      } finally {
        await other.stop();
      }
    });
  });

  describe('with a list of hosts', () => {
    let resolved: string[];

    const allow = (hosts: string[], limits?: Partial<OutboundLimits>) =>
      makeClient(limits, AllowedHosts.fromSetting('RELAYER_ALLOWED_HTTP_HOSTS', hosts));

    beforeEach(() => {
      resolved = [];
      resolve = hostname => {
        resolved.push(hostname);
        return [LOOPBACK];
      };
      allow(['app.one.test', 'Bücher.two.test.']);
    });

    it.each([
      'https://app.one.test/',
      'https://APP.One.test/',
      'https://app.one.test./',
      'https://app.one.test:443/',
      'https://bücher.two.test/',
      'https://xn--bcher-kva.two.test/',
      'https://BÜCHER.TWO.TEST./',
    ])('reaches %s', async allowed => {
      expect((await send({ url: allowed })).status).toBe(200);
      expect(resolved).toHaveLength(1);
    });

    it.each([
      'https://one.test/',
      'https://x.app.one.test/',
      'https://xapp.one.test/',
      'https://X.App.One.Test/',
      'https://app.one.test.two.test/',
      'https://app.one.testing/',
      'https://app.one.tes/',
      'https://app-one.test/',
      'https://app.one.test../',
      'https://.app.one.test/',
      'https://app.one.test%2etwo.test/',
      'https://other.two.test/app.one.test?host=app.one.test#app.one.test',
      'https://bucher.two.test/',
      'https://OTHER.two.test/',
    ])('does not look for %s, nor uses an attempt', async other => {
      allow(['app.one.test', 'bücher.two.test'], { maxAttempts: 1 });
      expect(await fail({ url: other })).toMatchObject({ reason: 'host-not-allowed', retryAfterMs: undefined });
      await expect(client.createFetch(context)(other)).rejects.toMatchObject({ reason: 'host-not-allowed' });
      expect(resolved).toEqual([]);
      expect(requestedPort).toBeUndefined();
      expect(server.connectionCount).toBe(0);
      await send();
    });

    it('does not let requests for others take a place, with or without a profile', async () => {
      const limiter = new OutboundLimiter({ ...DEFAULT_OUTBOUND_LIMITS, maxConcurrent: 1 }, new DateProvider());
      const profile = { limiter, timeoutMs: 5000, maxRequestBytes: 1000, reservedAttempts: 0 };
      allow(['app.one.test'], { maxConcurrent: 1, destinationBurst: 1 });
      const other = 'https://other.one.test/';
      for (const lookup of [context, { ...context, profile }, { ...context, isExecutable: false }]) {
        await Promise.all(
          times(5, async () => expect((await fail({ url: other }, lookup)).reason).toBe('host-not-allowed')),
        );
      }
      expect((await send({}, { ...context, profile })).status).toBe(200);
    });

    it('still has the other rules for the hosts in the list', async () => {
      expect((await fail({ url: 'https://app.one.test:8443/' })).reason).toBe('invalid-url');
      expect((await fail({ url: 'http://app.one.test/' })).reason).toBe('invalid-url');
      server.respond = (_, res) => res.writeHead(302, { location: 'https://app.one.test/other' }).end();
      expect((await fail()).reason).toBe('redirect');
      network = { isAllowed: isPublicAddress };
      expect((await fail()).reason).toBe('blocked-address');
    });

    it('does not show the host in the error', async () => {
      const error = await fail({ url: 'https://secret.two.test/key' });
      expect(`${error.stack} ${inspect(error)}`).not.toContain('secret');
    });
  });

  describe('certificates', () => {
    it('rejects one from an unknown authority, whatever the environment says', async () => {
      network = { ca: undefined };
      // Jest gives the tests a copy of the environment, which Node.js does not read.
      const { env } = runInThisContext('process') as typeof process;
      env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      try {
        expect(await fail()).toMatchObject({ reason: 'no-response', code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
      } finally {
        delete env.NODE_TLS_REJECT_UNAUTHORIZED;
      }
      expect(server.requests).toEqual([]);
    });

    it('rejects one for another name', async () => {
      const error = await fail({ url: 'https://unknown.test/' });
      expect(error).toMatchObject({ reason: 'no-response', code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
      expect(server.requests).toEqual([]);
    });
  });

  it('only speaks HTTP/1.1, since the limits do not apply to HTTP/2', async () => {
    onSocket = socket => Object.defineProperty(socket, 'alpnProtocol', { get: () => 'h2', set: () => {} });
    expect(await fail()).toMatchObject({ reason: 'no-response', code: 'UNEXPECTED_PROTOCOL' });
  });

  describe('what it sends', () => {
    it('has nothing of the operator nor of earlier responses', async () => {
      server.respond = (_, res) => res.setHeader('set-cookie', 'session=1; Domain=one.test; Path=/').end('{}');
      await send({ method: 'GET' });
      await send({ method: 'GET' });
      expect(server.requests).toHaveLength(2);
      for (const { headers } of server.requests) {
        expect(headers).toEqual({
          host: 'app.one.test',
          connection: expect.any(String),
          'user-agent': 'aztec-relayer',
          'accept-encoding': 'identity',
        });
      }
    });

    it.each(['authorization', 'cookie', 'referer', 'x-api-key', 'accept-encoding', 'host'])(
      'cannot have the header %s',
      async name => {
        await expect(send({ headers: { [name]: 'value' } })).rejects.toThrow(name);
        await expect(client.createFetch(context)(url, { headers: { [name]: 'value' } })).rejects.toThrow(name);
        expect(server.connectionCount).toBe(0);
      },
    );

    it('is not longer than the limit', async () => {
      makeClient({ maxRequestBytes: 10 });
      expect(await fail({ body: 'a'.repeat(11) })).toMatchObject({ reason: 'request-too-large' });
      expect(server.connectionCount).toBe(0);
      await send({ body: 'a'.repeat(10) });
    });
  });

  describe('responses over the limits', () => {
    const chunked = 'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n';
    const chunkedError = 'HTTP/1.1 500 Error\r\ntransfer-encoding: chunked\r\n\r\n';
    const filler = 'a'.repeat(1000);

    it.each([
      ['a body', chunked, `3e8\r\n${filler}\r\n`],
      ['the body of an error', chunkedError, `3e8\r\n${filler}\r\n`],
      ['tiny chunks', chunked, '1\r\na\r\n'.repeat(1000)],
      ['extensions of chunks', chunked, `1;${filler}\r\na\r\n`],
      ['headers', 'HTTP/1.1 200 OK\r\n', `x-header: ${filler}\r\n`],
      ['trailers', `${chunked}0\r\n`, `x-trailer: ${filler}\r\n`],
      ['interim responses', '', `HTTP/1.1 103 Early Hints\r\nlink: ${filler}\r\n\r\n`],
    ])('stops at %s', async (_, start, data) => {
      makeClient({ timeoutMs: 60_000, maxResponseBytes: 100_000 });
      server.respond = (_, res) => flood(res, start, data);
      expect(await fail()).toMatchObject({ reason: 'response-too-large', retryAfterMs: undefined });
      await server.waitUntilUnused();
    });

    it('accepts a body as long as the limit, and not one byte more', async () => {
      makeClient({ maxResponseBytes: 100_000 });
      server.respond = (_, res) => res.end('a'.repeat(100_000));
      expect((await send()).body).toHaveLength(100_000);
      server.respond = (_, res) => res.end('a'.repeat(100_001));
      expect((await fail()).reason).toBe('response-too-large');
    });

    it('does not accept headers over 16 KiB', async () => {
      server.respond = (_, res) => res.setHeader('x-header', 'a'.repeat(20_000)).end();
      expect((await fail()).reason).toBe('response-too-large');
    });

    it('does not wait for the body of a redirect', async () => {
      makeClient({ timeoutMs: 60_000 });
      const redirect = `HTTP/1.1 302 Found\r\nlocation: ${url}\r\ntransfer-encoding: chunked\r\n\r\n`;
      server.respond = (_, res) => flood(res, redirect, `3e8\r\n${filler}\r\n`);
      expect((await fail()).reason).toBe('redirect');
      await server.waitUntilUnused();
    });

    it('does not accept compressed ones', async () => {
      const bomb = gzipSync(Buffer.alloc(10_000_000));
      server.respond = (_, res) => res.setHeader('content-encoding', 'gzip').end(bomb);
      expect(await fail()).toMatchObject({ reason: 'unsupported-encoding', retryAfterMs: undefined });
    });
  });

  describe('time', () => {
    const slowServers: [string, RequestListener][] = [
      ['no answer', () => {}],
      ['slow headers', (_, res) => dripFeed(res, 'HTTP/1.1 200 OK\r\nx-slow: ', 'a')],
      ['a slow body', (_, res) => dripFeed(res, 'HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\n', 'a')],
    ];

    /** Sends one byte after another, so that the connection is never idle. */
    const dripFeed = (res: ServerResponse, start: string, data: string) => {
      const socket = res.socket!;
      socket.write(start);
      const timer = setInterval(() => socket.write(data), 20);
      socket.on('close', () => clearInterval(timer));
    };

    it.each(slowServers)('has a limit for a server with %s', async (_, respond) => {
      makeClient({ timeoutMs: 300 });
      server.respond = respond;
      expect(await fail()).toMatchObject({ reason: 'timeout', retryAfterMs: expect.any(Number) });
      await server.waitUntilUnused();
    });

    it('has a limit for a DNS server that does not answer', async () => {
      makeClient({ timeoutMs: 300 });
      resolve = () => new Promise(() => {});
      expect((await fail()).reason).toBe('timeout');
    });

    it('has a limit for a server that does not finish the TLS handshake', async () => {
      makeClient({ timeoutMs: 300 });
      const silent = createServer().listen(0, LOOPBACK);
      const closed = new Promise<void>(resolve =>
        silent.once('connection', socket => socket.resume().once('close', () => resolve())),
      );
      await new Promise(resolve => silent.once('listening', resolve));
      const { port } = silent.address() as AddressInfo;
      Object.defineProperty(server, 'port', { value: port });
      expect((await fail()).reason).toBe('timeout');
      await closed;
      silent.close();
    });

    it.each(slowServers)('stops when the caller aborts, for a server with %s', async (_, respond) => {
      makeClient({ timeoutMs: 60_000 });
      server.respond = respond;
      const controller = new AbortController();
      const result = fail({ signal: controller.signal });
      await retryFastUntil(() => server.requests.length > 0, 'request');
      controller.abort();
      expect((await result).name).toBe('AbortError');
      await server.waitUntilUnused();
    });

    it('has a limit if the client does not notice that the connection closed', async () => {
      makeClient({ timeoutMs: 300 });
      // As if it had closed just before the client started to listen to it.
      onSocket = socket =>
        socket.once('secureConnect', () => {
          const on = socket.on.bind(socket);
          socket.on = ((event: string, listener: () => void) =>
            event === 'close' ? socket : on(event, listener)) as typeof socket.on;
          socket.destroy();
        });
      expect((await fail()).reason).toBe('timeout');
    }, 5000);

    it('does not connect if the caller aborts while the attempt is recorded', async () => {
      const controller = new AbortController();
      const recordLookupAttempt = requests.recordLookupAttempt.bind(requests);
      requests.recordLookupAttempt = async (id, limit) => {
        const attempt = await recordLookupAttempt(id, limit);
        controller.abort();
        return attempt;
      };
      expect((await fail({ signal: controller.signal })).name).toBe('AbortError');
      expect(requestedPort).toBeUndefined();
    });

    it('does not use an attempt if the caller aborts before', async () => {
      makeClient({ maxAttempts: 1 });
      expect((await fail({ signal: AbortSignal.abort() })).name).toBe('AbortError');
      await send();
    });
  });

  describe('attempts', () => {
    it('are shared by all the servers of a relay request, and survive a restart', async () => {
      makeClient({ maxAttempts: 3 });
      server.respond = (_, res) => res.writeHead(500).end();
      expect((await fail()).reason).toBe('http-status');
      expect((await fail({ url: 'https://gateway.two.test/' })).reason).toBe('http-status');

      await database.close();
      await openDatabase();
      makeClient({ maxAttempts: 3 });
      expect((await fail()).reason).toBe('http-status');
      expect(await fail()).toMatchObject({ reason: 'no-attempts-left', retryAfterMs: undefined });
      expect(server.requests).toHaveLength(3);

      expect((await fail({}, await addRequest())).reason).toBe('http-status');
    });

    it('count from before the request leaves', async () => {
      makeClient({ maxAttempts: 1 });
      let attemptAtConnection: number | undefined;
      resolve = async () => {
        attemptAtConnection = await requests.recordLookupAttempt(context.request.id, 1);
        return [LOOPBACK];
      };
      await send();
      // As if the process had stopped there: the attempt was already in the database.
      expect(attemptAtConnection).toBeUndefined();
    });

    it('leave one for when the relay request can be executed', async () => {
      makeClient({ maxAttempts: 3, reservedAttempts: 1 });
      const early = { ...context, isExecutable: false };
      await send({}, early);
      await send({}, early);
      expect((await fail({}, early)).reason).toBe('no-attempts-left');
      await send();
      expect((await fail()).reason).toBe('no-attempts-left');
    });

    it('give the place of an early lookup to a request that needs it, unless somebody waits for it', async () => {
      makeClient({ maxConcurrent: 1 });
      const respond = server.respond;
      server.respond = () => {};
      let isNeeded = true;
      const early = { ...context, isExecutable: false, isNeeded: () => isNeeded };
      const stopped = fail({}, early);
      await retryFastUntil(() => server.requests.length > 0, 'request');
      expect((await fail({}, await addRequest())).reason).toBe('busy');
      isNeeded = false;
      server.respond = respond;
      await send({}, await addRequest());
      expect(await stopped).toMatchObject({ reason: 'preempted', retryAfterMs: expect.any(Number) });
    });

    it('are not used while there are too many requests', async () => {
      makeClient({ maxAttempts: 1, maxConcurrentPerDestination: 1 });
      server.respond = () => {};
      const controller = new AbortController();
      const pending = fail({ signal: controller.signal }, await addRequest());
      await retryFastUntil(() => server.requests.length > 0, 'request');
      expect(await fail()).toMatchObject({ reason: 'busy', retryAfterMs: expect.any(Number) });
      controller.abort();
      await pending;

      server.respond = (_, res) => res.end('{}');
      expect((await send()).status).toBe(200);
    });

    it.each<[string, (socket: TLSSocket) => void]>([
      ['closes', socket => socket.destroy()],
      ['has an answer', socket => socket.unshift('HTTP/1.1 200 OK\r\n\r\n')],
    ])('open one connection each, even if it %s before the client sends the request', async (_, meddle) => {
      onSocket = socket => socket.once('secureConnect', () => meddle(socket));
      let lookupCount = 0;
      resolve = () => {
        lookupCount++;
        return [LOOPBACK];
      };
      expect((await fail()).reason).toBe('no-response');
      expect(lookupCount).toBe(1);
      expect(server.connectionCount).toBe(1);
    });

    it('open one connection each, even if the server closes it at once', async () => {
      server.greet = socket => socket.destroy();
      expect((await fail()).reason).toBe('no-response');
      expect(server.connectionCount).toBe(1);
    });
  });

  it('does not delay a healthy server because of a slow one, whatever its subdomains and apps', async () => {
    const healthy = await FakeAppServer.start();
    try {
      makeClient({ maxConcurrent: 5, maxConcurrentPerDestination: 4, maxConcurrentPerApp: 2 });
      servers['app.two.test'] = healthy;
      server.respond = () => {};
      const controller = new AbortController();
      const contexts = await timesAsync(10, i => addRequest(100 + i));
      const slow = contexts.map((lookup, i) =>
        fail({ url: `https://host${i}.one.test/`, signal: controller.signal }, lookup),
      );
      await retryFastUntil(() => server.requests.length === 4, 'slow requests');
      expect((await send({ url: 'https://app.two.test/' })).status).toBe(200);
      controller.abort();
      const errors = await Promise.all(slow);
      expect(errors.filter(({ reason }) => reason === 'busy')).toHaveLength(6);
    } finally {
      await healthy.stop();
    }
  });

  describe('with a profile', () => {
    const makeProfile = (overrides: Partial<OutboundProfile> = {}): OutboundProfile => ({
      timeoutMs: 5000,
      maxRequestBytes: 10,
      reservedAttempts: 1,
      limiter: new OutboundLimiter({ ...DEFAULT_OUTBOUND_LIMITS, maxConcurrent: 1 }, new DateProvider()),
      ...overrides,
    });

    it('does not stop an early lookup if the request has no place anyway', async () => {
      makeClient({ destinationBurst: 2, destinationIntervalMs: 60_000 });
      const profile = makeProfile();
      const answers: ServerResponse[] = [];
      server.respond = (_, res) => void answers.push(res);
      const early = send({}, { ...context, profile, isExecutable: false });
      const other = send({}, await addRequest());
      await retryFastUntil(() => answers.length === 2, 'requests');
      expect((await fail({}, { ...(await addRequest()), profile })).reason).toBe('busy');
      answers.forEach(res => res.end('{}'));
      expect((await early).status).toBe(200);
      expect((await other).status).toBe(200);
    });

    it('uses its limits', async () => {
      makeClient({ maxAttempts: 3, maxRequestBytes: 5, timeoutMs: 5000 });
      const profile = makeProfile({ reservedAttempts: 2 });
      await send({ body: Buffer.alloc(10) }, { ...context, profile, isExecutable: false });
      expect((await fail({ body: Buffer.alloc(11) }, { ...context, profile })).reason).toBe('request-too-large');
      expect((await fail({ body: Buffer.alloc(6) })).reason).toBe('request-too-large');
      expect((await fail({}, { ...context, profile, isExecutable: false })).reason).toBe('no-attempts-left');

      server.respond = () => {};
      expect((await fail({}, { ...context, profile: makeProfile({ timeoutMs: 100 }) })).reason).toBe('timeout');
    });

    it('takes a place of its own and a shared one', async () => {
      makeClient({ maxConcurrentPerApp: 100, maxConcurrentPerDestination: 100, maxConcurrent: 2 });
      const profile = makeProfile();
      server.respond = () => {};
      const controller = new AbortController();
      const { signal } = controller;
      const slow = fail({ signal }, { ...context, profile });
      await retryFastUntil(() => server.requests.length === 1, 'the first request');
      expect((await fail({}, { ...(await addRequest()), profile })).reason).toBe('busy');

      const ordinary = fail({ signal }, await addRequest());
      await retryFastUntil(() => server.requests.length === 2, 'the second request');
      expect((await fail({}, { ...(await addRequest()), profile: makeProfile() })).reason).toBe('busy');
      controller.abort();
      await Promise.all([slow, ordinary]);

      server.respond = (_, res) => res.end();
      await send({}, { ...context, profile });
    });
  });

  describe('error statuses', () => {
    const respondWith = (status: number, headers = {}) => {
      server.respond = (_, res) => res.writeHead(status, headers).end('details');
    };

    it.each([408, 429, 500, 503])('says when to try again after a %s', async status => {
      respondWith(status);
      const error = await fail();
      expect(error).toMatchObject({ reason: 'http-status', response: { status } });
      expect(error.retryAfterMs).toBeGreaterThan(0);
      expect(error.response!.body.toString()).toBe('details');
    });

    it.each([400, 401, 404, 422])('does not try again after a %s', async status => {
      respondWith(status);
      expect(await fail()).toMatchObject({ reason: 'http-status', retryAfterMs: undefined });
    });

    it.each([429, 502, 503])('says when to try again after a compressed %s, without reading it', async status => {
      // The rest of the body never arrives, so reading it would take until the time is over.
      server.respond = (_, res) =>
        res.writeHead(status, { 'content-encoding': 'gzip', 'retry-after': '60' }).write(gzipSync('details'));
      const error = await fail();
      expect(error).toMatchObject({ reason: 'http-status', retryAfterMs: 60_000, response: { status } });
      expect(error.response!.body).toHaveLength(0);
      await server.waitUntilUnused();
    });

    it('waits for longer after each failure, up to a limit', async () => {
      makeClient({ initialRetryDelayMs: 100, maxRetryDelayMs: 2000 });
      respondWith(500);
      const delays = await timesAsync(6, async () => (await fail()).retryAfterMs!);
      expect(delays[2]).toBeGreaterThan(delays[0]);
      expect(delays[4]).toBeGreaterThan(delays[2]);
      expect(Math.max(...delays)).toBeLessThanOrEqual(2000);
    });

    it.each([
      ['seconds', () => '60'],
      ['a date', () => new Date(Date.now() + 61_000).toUTCString()],
    ])('waits for what the server asks in %s, up to a limit', async (_, getRetryAfter) => {
      respondWith(503, { 'retry-after': getRetryAfter() });
      const { retryAfterMs } = await fail();
      expect(retryAfterMs).toBeGreaterThan(55_000);
      expect(retryAfterMs).toBeLessThan(65_000);
      makeClient({ initialRetryDelayMs: 1, maxRetryDelayMs: 30_000 });
      expect((await fail()).retryAfterMs).toBe(30_000);
    });

    it.each(['', '-5', '0', 'soon', '1e9', '9'.repeat(400)])('is not confused by a wait of "%s"', async value => {
      respondWith(503, { 'retry-after': value });
      const { retryAfterMs } = await fail();
      expect(retryAfterMs).toBeGreaterThan(0);
      expect(retryAfterMs).toBeLessThanOrEqual(DEFAULT_OUTBOUND_LIMITS.maxRetryDelayMs);
    });
  });

  it('keeps what the app and the server chose out of its errors when they are logged', async () => {
    server.respond = (_, res) => res.writeHead(500, 'secret-status', { 'x-secret': 'secret' }).end('secret');
    const errors = [
      await fail({ url: 'https://secret.one.test/secret?secret' }),
      await fail({ url: 'https://secret.test/secret?secret' }),
      await fail({ url: 'http://secret.one.test/secret?secret' }),
    ];
    resolve = () => Promise.reject(Object.assign(new Error('queryA ENOTFOUND secret.test'), { code: 'ENOTFOUND' }));
    errors.push(await fail());
    for (const error of errors) {
      expect(inspect(error)).not.toContain('secret');
    }
  });

  describe('createFetch', () => {
    it('sends what a library gives to fetch', async () => {
      server.respond = (_, res) => res.end(Buffer.from([0, 1, 255]));
      const body = new TextEncoder().encode('frame').buffer;
      const headers = { 'content-type': 'application/octet-stream', 'x-oxide-tee': '0x1234' };
      const response = await client.createFetch(context)(url, { method: 'POST', headers, body });
      expect(response.ok).toBe(true);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0, 1, 255]));
      expect(server.requests).toMatchObject([
        { method: 'POST', url: '/lookup?id=1', body: 'frame', headers: expect.objectContaining(headers) },
      ]);
    });

    it('returns the responses with an error status', async () => {
      server.respond = (_, res) => res.writeHead(503, { 'x-oxide-router-error': 'no-tee-routable' }).end('details');
      const response = await client.createFetch(context)(url);
      expect(response.status).toBe(503);
      expect(response.headers.get('x-oxide-router-error')).toBe('no-tee-routable');
      expect(await response.text()).toBe('details');
    });

    it('rejects a URL as any other request does', async () => {
      const invalid = ['https://user:password@app.one.test/', '/relative', 'https://app.one.test:8443/'];
      for (const input of invalid) {
        const { reason } = await client
          .createFetch(context)(input)
          .catch(err => err);
        expect(reason).toBe('invalid-url');
      }
    });

    it.each([205, 600, 999])('fails like any other request after a status of %s', async status => {
      server.respond = (_, res) =>
        res.socket!.end(`HTTP/1.1 ${status} Odd\r\ncontent-length: 1\r\nconnection: close\r\n\r\na`);
      await expect(client.createFetch(context)(url)).rejects.toMatchObject({ reason: 'no-response' });
    });

    it('does not follow redirects even if asked to, and has the same limits', async () => {
      makeClient({ maxAttempts: 1 });
      server.respond = (_, res) => res.writeHead(302, { location: url }).end();
      const fetch = client.createFetch(context);
      await expect(fetch(url, { redirect: 'follow' })).rejects.toMatchObject({ reason: 'redirect' });
      await expect(fetch(url)).rejects.toMatchObject({ reason: 'no-attempts-left' });
    });

    it('fails as fetch does when its signal aborts', async () => {
      server.respond = () => {};
      const controller = new AbortController();
      const result = client.createFetch(context)(url, { signal: controller.signal });
      const failure = expect(result).rejects.toMatchObject({ name: 'AbortError' });
      await retryFastUntil(() => server.requests.length > 0, 'request');
      controller.abort();
      await failure;
    });
  });
});
