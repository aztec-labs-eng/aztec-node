import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { type RequestListener, type Server, createServer } from 'http';
import type { AddressInfo } from 'net';
import { gzipSync } from 'zlib';

import { HttpPostError, postJson } from './http-post.js';

const SECRET = 'secret-path-and-key';

describe('postJson', () => {
  const limits = { timeoutMs: 5000, maxBytes: 1000 };
  let server: Server;
  let handle: RequestListener;
  let openConnections: number;
  let url: string;

  beforeEach(async () => {
    openConnections = 0;
    server = createServer((req, res) => {
      openConnections++;
      res.on('close', () => openConnections--);
      req.resume();
      handle(req, res);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${SECRET}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const getError = async (request: Promise<unknown>): Promise<HttpPostError> => {
    const err = await request.then(
      () => undefined,
      err => err,
    );
    expect(err).toBeInstanceOf(HttpPostError);
    // Neither the message nor a cause.
    expect(`${err.message} ${JSON.stringify(err)} ${err.stack} ${String(err.cause)}`).not.toMatch(
      new RegExp(`${SECRET}|127\\.0\\.0\\.1`),
    );
    return err;
  };

  it('returns the status and the body', async () => {
    handle = (_req, res) => res.writeHead(418).end('teapot');
    expect(await postJson(url, {}, limits)).toEqual({ status: 418, body: 'teapot' });
  });

  it('does not follow a redirect', async () => {
    const paths: (string | undefined)[] = [];
    handle = (req, res) => {
      paths.push(req.url);
      res.writeHead(307, { location: '/elsewhere' }).end();
    };
    expect((await postJson(url, {}, limits)).status).toEqual(307);
    expect(paths).toEqual([`/${SECRET}`]);
  });

  it('stops reading an answer that is too long, compressed or not', async () => {
    handle = (_req, res) => {
      const write = () => {
        let hasRoom = !res.destroyed;
        while (hasRoom) {
          hasRoom = res.write('x'.repeat(10_000));
        }
      };
      res.on('drain', write);
      write();
    };
    expect(await getError(postJson(url, {}, limits))).toMatchObject({ canRetry: false });
    await retryFastUntil(() => openConnections === 0, 'the connection to close');

    handle = (_req, res) => res.setHeader('content-encoding', 'gzip').end(gzipSync('x'.repeat(100_000)));
    expect(await getError(postJson(url, {}, limits))).toMatchObject({ canRetry: false });
  });

  it.each([
    { name: 'no answer', respond: () => {} },
    { name: 'only the start of an answer', respond: (res: Parameters<RequestListener>[1]) => res.write('{') },
  ])('gives up in time with $name', async ({ respond }) => {
    handle = (_req, res) => respond(res);
    expect(await getError(postJson(url, {}, { ...limits, timeoutMs: 200 }))).toMatchObject({ canRetry: true });
    await retryFastUntil(() => openConnections === 0, 'the connection to close');
  });

  it('does not say where it could not connect', async () => {
    handle = (_req, res) => res.destroy();
    await getError(postJson(url, {}, limits));
    await getError(postJson(`http://127.0.0.1:1/${SECRET}`, {}, limits));
  });

  it('stops when it is told to', async () => {
    const stopping = new AbortController();
    handle = () => stopping.abort(new Error('Stopping'));
    await expect(postJson(url, {}, { ...limits, signal: stopping.signal })).rejects.toThrow('Stopping');
  });
});
