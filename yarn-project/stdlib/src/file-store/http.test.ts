import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { executeTimeout, withTimeout } from '@aztec-labs/foundation/timer';
import { once } from 'node:events';
import { type RequestListener, type Server, createServer } from 'node:http';

import { HttpFileStore } from './http.js';

describe('HttpFileStore.readIfExists', () => {
  let server: Server | undefined;

  const serve = async (handler: RequestListener) => {
    server = createServer(handler).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected a TCP server address');
    }
    return new HttpFileStore(`http://127.0.0.1:${address.port}`, undefined, { retryBackoff: [0] });
  };

  afterEach(async () => {
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });

  it.each(['stalled', 'truncated'])('returns missing after GET 404 headers with a %s body', async bodyState => {
    const requests: (string | undefined)[] = [];
    const bodyClosed = promiseWithResolvers<void>();
    const store = await serve((req, res) => {
      requests.push(req.method);
      if (req.method === 'HEAD' || requests.length > 2) {
        res.end('file');
        return;
      }
      res.once('close', () => bodyClosed.resolve());
      res.writeHead(404, { 'Content-Length': 100 });
      res.write('missing', () => {
        if (bodyState === 'truncated') {
          res.destroy();
        }
      });
    });

    const read = executeTimeout(signal => store.readIfExists('index.json', signal), 2000);
    await expect(read).resolves.toBeUndefined();
    await withTimeout(bodyClosed.promise, 2000, 'GET 404 body was left open');
    expect(requests).toEqual(['HEAD', 'GET']);
  });

  it('retries a successful GET whose body is interrupted and returns the complete next response', async () => {
    const requests: (string | undefined)[] = [];
    const store = await serve((req, res) => {
      requests.push(req.method);
      if (req.method === 'GET' && requests.length === 2) {
        res.writeHead(200, { 'Content-Length': 100 });
        res.write('partial', () => res.destroy());
      } else {
        res.end('complete index');
      }
    });

    const result = await executeTimeout(signal => store.readIfExists('index.json', signal), 2000);
    expect(result?.toString()).toBe('complete index');
    expect(requests).toEqual(['HEAD', 'GET', 'GET']);
  });

  it('closes an unfinished error response before retrying GET', async () => {
    const requests: (string | undefined)[] = [];
    const bodyClosed = promiseWithResolvers<void>();
    const store = await serve((req, res) => {
      requests.push(req.method);
      if (req.method === 'GET' && requests.length === 2) {
        res.once('close', () => bodyClosed.resolve());
        res.writeHead(503).write('unavailable');
      } else {
        res.end('complete index');
      }
    });

    const result = await executeTimeout(signal => store.readIfExists('index.json', signal), 2000);
    expect(result?.toString()).toBe('complete index');
    await withTimeout(bodyClosed.promise, 2000, 'Failed GET body was left open');
    expect(requests).toEqual(['HEAD', 'GET', 'GET']);
  });
});
