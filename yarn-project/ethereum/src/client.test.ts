import { startHttpRpcServer } from '@aztec-labs/foundation/json-rpc/server';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { sleep } from '@aztec-labs/foundation/sleep';
import { getErrorCause } from '@aztec-labs/foundation/types';
import { type Server, createServer } from 'node:http';
import {
  BlockNotFoundError,
  HttpRequestError,
  RpcRequestError,
  TimeoutError,
  TransactionReceiptNotFoundError,
  UnknownRpcError,
  createPublicClient,
  toHex,
} from 'viem';
import { foundry, sepolia } from 'viem/chains';

import { createEthereumChain } from './chain.js';
import {
  L1RpcError,
  L1RpcNullResultError,
  createExtendedL1Client,
  getL1RpcErrorCode,
  getL1RpcHttpStatus,
  getPublicClient,
  getRpcUrlsFromClient,
  isAlreadyKnownTxError,
  isL1RpcHttpStatus,
  isTransientL1RpcError,
  makeL1HttpTransport,
} from './client.js';
import type { L1RpcGraderConfig } from './l1_reader.js';
import type { L1RpcGrader } from './l1_rpc_grader.js';
import { type RecordingRpcServer, RpcErrorAnswer, startRecordingRpcServer } from './test/recording_rpc_server.js';

describe('createExtendedL1Client polling', () => {
  const originalPollingInterval = process.env.L1_VIEM_POLLING_INTERVAL_MS;

  beforeEach(() => {
    delete process.env.L1_VIEM_POLLING_INTERVAL_MS;
  });

  afterEach(() => {
    if (originalPollingInterval === undefined) {
      delete process.env.L1_VIEM_POLLING_INTERVAL_MS;
    } else {
      process.env.L1_VIEM_POLLING_INTERVAL_MS = originalPollingInterval;
    }
  });

  const privateKey = `0x${'01'.repeat(32)}`;
  const rpcUrls = ['http://127.0.0.1:8545'];

  it('defaults to short polling on Anvil', () => {
    expect(createExtendedL1Client(rpcUrls, privateKey, foundry).pollingInterval).toBe(100);
  });

  it('preserves explicit polling intervals, including zero', () => {
    expect(createExtendedL1Client(rpcUrls, privateKey, foundry, 250).pollingInterval).toBe(250);
    expect(createExtendedL1Client(rpcUrls, privateKey, foundry, 0).pollingInterval).toBe(0);
  });

  it('uses the configured polling interval on public chains', () => {
    process.env.L1_VIEM_POLLING_INTERVAL_MS = '250';
    expect(createExtendedL1Client(rpcUrls, privateKey, sepolia).pollingInterval).toBe(250);
    expect(createExtendedL1Client(rpcUrls, privateKey, sepolia, 0).pollingInterval).toBe(0);
  });

  it('defaults to one-second polling on public chains', () => {
    expect(createExtendedL1Client(rpcUrls, privateKey, sepolia).pollingInterval).toBe(1000);
  });
});

async function startRateLimitedL1Server(opts: { jsonRpcBody: boolean }): Promise<{ server: Server; url: string }> {
  const server = createServer((_req, res) => {
    if (opts.jsonRpcBody) {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'rate limited' } }));
    } else {
      res.writeHead(429, { 'content-type': 'text/plain' });
      res.end('Too Many Requests');
    }
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected L1 test server to listen on a TCP port');
  }
  return { server, url: `http://127.0.0.1:${address.port}` };
}

describe('makeL1HttpTransport', () => {
  let l1Server: Server | undefined;
  let rpcHttpServer: Awaited<ReturnType<typeof startHttpRpcServer>> | undefined;

  afterEach(() => {
    rpcHttpServer?.close();
    l1Server?.close();
    rpcHttpServer = undefined;
    l1Server = undefined;
  });

  const getChainIdError = async (jsonRpcBody: boolean) => {
    const l1 = await startRateLimitedL1Server({ jsonRpcBody });
    l1Server = l1.server;
    const l1Client = createPublicClient({
      chain: foundry,
      transport: makeL1HttpTransport([l1.url]),
    });

    try {
      await l1Client.getChainId();
    } catch (err) {
      return err;
    }
    throw new Error('Expected getChainId to fail');
  };

  it('wraps transport errors while preserving the HTTP status in the cause chain', async () => {
    const error = await getChainIdError(false);

    expect(error).toBeInstanceOf(L1RpcError);
    expect(error).toMatchObject({ message: 'L1 RPC request failed' });
    expect(String(error)).toEqual('L1RpcError: L1 RPC request failed');
    expect(getL1RpcHttpStatus(error)).toBe(429);
    expect(isL1RpcHttpStatus(error, 429)).toBe(true);
  });

  it('surfaces the JSON-RPC error code when a non-2xx response carries a JSON-RPC error body', async () => {
    const error = await getChainIdError(true);

    expect(error).toBeInstanceOf(L1RpcError);
    expect(getL1RpcErrorCode(error)).toBe(-32005);
    expect(getL1RpcHttpStatus(error)).toBeUndefined();
  });
});

describe('makeL1HttpTransport with an RPC that answers null', () => {
  const block = { number: '0x10', hash: `0x${'11'.repeat(32)}`, timestamp: '0x1', transactions: [] };
  const answers = new Map<string, unknown>([
    ['eth_getBlockByNumber', block],
    ['eth_getTransactionCount', '0x5'],
    ['eth_call', '0x01'],
    ['debug_traceTransaction', { type: 'CALL' }],
  ]);

  let servers: RecordingRpcServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.map(server => server.close()));
    servers = [];
  });

  const startServers = async (opts: { secondAnswersNull?: boolean } = {}) => {
    const nullServer = await startRecordingRpcServer({ answer: () => null });
    const otherServer = await startRecordingRpcServer({
      answer: method => (opts.secondAnswersNull ? null : answers.get(method)),
    });
    servers.push(nullServer, otherServer);
    const client = createPublicClient({
      chain: foundry,
      transport: makeL1HttpTransport([nullServer.url, otherServer.url]),
    });
    return { client, nullServer, otherServer };
  };

  type Client = Awaited<ReturnType<typeof startServers>>['client'];
  const txHash = `0x${'22'.repeat(32)}` as const;

  it('fails over to the next URL when the latest block is null', async () => {
    const { client, otherServer } = await startServers();

    const latest = await client.getBlock();

    expect(latest.number).toBe(16n);
    expect(otherServer.methods).toEqual(['eth_getBlockByNumber']);
  });

  it.each<[string, (client: Client) => Promise<unknown>, unknown]>([
    ['the finalized block', client => client.getBlock({ blockTag: 'finalized' }).then(b => b.number), 16n],
    ['getTransactionCount', client => client.getTransactionCount({ address: `0x${'33'.repeat(20)}` }), 5],
    ['eth_call', client => client.call({ to: `0x${'33'.repeat(20)}`, data: '0x' }).then(r => r.data), '0x01'],
    [
      'debug_traceTransaction with the call tracer',
      client =>
        client.request({ method: 'debug_traceTransaction', params: [txHash, { tracer: 'callTracer' }] } as never),
      { type: 'CALL' },
    ],
  ])('fails over to the next URL when %s returns null', async (_name, call, expected) => {
    const { client, otherServer } = await startServers();

    await expect(call(client)).resolves.toEqual(expected);
    expect(otherServer.methods).toHaveLength(1);
  });

  it.each<
    [string, (client: Client) => Promise<unknown>, typeof BlockNotFoundError | typeof TransactionReceiptNotFoundError]
  >([
    ['a block by number', client => client.getBlock({ blockNumber: 16n }), BlockNotFoundError],
    ['the pending block', client => client.getBlock({ blockTag: 'pending' }), BlockNotFoundError],
    [
      'a transaction receipt',
      client => client.getTransactionReceipt({ hash: txHash }),
      TransactionReceiptNotFoundError,
    ],
  ])('does not fail over when %s is null', async (_name, call, notFoundError) => {
    const { client, otherServer } = await startServers();

    await expect(call(client)).rejects.toThrow(notFoundError);
    expect(otherServer.methods).toEqual([]);
  });

  it('does not fail over when a custom tracer returns null', async () => {
    const { client, otherServer } = await startServers();

    const trace = await client.request({
      method: 'debug_traceTransaction',
      params: [txHash, { tracer: '{ result: function() { return null; } }' }],
    } as never);

    expect(trace).toBeNull();
    expect(otherServer.methods).toEqual([]);
  });

  it('rejects with an L1RpcError after retrying when every URL returns null', async () => {
    const { client, nullServer, otherServer } = await startServers({ secondAnswersNull: true });

    const error = await client.getBlock().catch(err => err);

    expect(error).toBeInstanceOf(L1RpcError);
    expect(getErrorCause(error, L1RpcNullResultError)).toBeDefined();
    expect(nullServer.methods.length).toBeGreaterThan(1);
    expect(otherServer.methods.length).toBeGreaterThan(1);
    for (const err of [error, getErrorCause(error, L1RpcNullResultError)]) {
      expect(err.message).not.toContain('127.0.0.1');
    }
  });

  it('does not retry a request whose caller disables retries, as viem does for sends', async () => {
    const { client, nullServer, otherServer } = await startServers({ secondAnswersNull: true });

    const error = await client
      .request({ method: 'eth_sendRawTransaction', params: ['0x01'] }, { retryCount: 0 })
      .catch(err => err);

    expect(getErrorCause(error, L1RpcNullResultError)).toBeDefined();
    expect(nullServer.methods).toEqual(['eth_sendRawTransaction']);
    expect(otherServer.methods).toEqual(['eth_sendRawTransaction']);
  });

  it('keeps every URL visible to getRpcUrlsFromClient', async () => {
    const { client, nullServer, otherServer } = await startServers();

    expect(getRpcUrlsFromClient(client)).toEqual([nullServer.url, otherServer.url]);
  });
});

describe('makeL1HttpTransport with a node that already knows a sent tx', () => {
  let servers: RecordingRpcServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.map(server => server.close()));
    servers = [];
  });

  it('stops at that URL when the next one fails the send differently', async () => {
    const knows = await startRecordingRpcServer({
      answer: () => Promise.reject(new RpcErrorAnswer(-32000, 'already known')),
    });
    const other = await startRecordingRpcServer({
      answer: () => Promise.reject(new RpcErrorAnswer(-32601, 'method not found')),
    });
    servers.push(knows, other);
    const client = createPublicClient({ chain: foundry, transport: makeL1HttpTransport([knows.url, other.url]) });

    const error = await client.request({ method: 'eth_sendRawTransaction', params: ['0x02'] }).catch(err => err);

    expect(isAlreadyKnownTxError(error)).toBe(true);
    expect(other.methods).toEqual([]);
  });
});

describe('makeL1HttpTransport with a grader', () => {
  const graderConfig: L1RpcGraderConfig = {
    l1RpcGraderIntervalMS: 60_000,
    l1RpcGraderProbeTimeoutMS: 1_000,
    l1RpcGraderMaxBlocksBehind: 2,
    l1RpcGraderThreshold: 1,
    l1RpcGraderWindow: 1,
    l1RpcGraderKeepDemoted: false,
  };
  const address = `0x${'33'.repeat(20)}` as const;

  let servers: RecordingRpcServer[] = [];
  let graders: L1RpcGrader[] = [];

  afterEach(async () => {
    await Promise.all(graders.map(grader => grader.stop()));
    await Promise.all(servers.map(server => server.close()));
    servers = [];
    graders = [];
  });

  /** An L1 node at `height` that answers eth_getBalance with `balance`, or fails it when undefined. */
  type FakeNode = {
    height: bigint;
    balance?: bigint;
    onBalance?: () => Promise<void>;
    onBlockNumber?: () => Promise<void>;
    sendError?: string;
  };

  const startServer = async (node: FakeNode) => {
    const server = await startRecordingRpcServer({
      answer: async method => {
        switch (method) {
          case 'eth_chainId':
            return toHex(foundry.id);
          case 'eth_blockNumber':
            await node.onBlockNumber?.();
            return toHex(node.height);
          case 'eth_getBalance':
            await node.onBalance?.();
            if (node.balance === undefined) {
              throw new Error('balance not available');
            }
            return toHex(node.balance);
          case 'eth_sendRawTransaction':
            throw new RpcErrorAnswer(-32000, node.sendError ?? 'send not available');
          default:
            throw new Error(`unexpected method ${method}`);
        }
      },
    });
    servers.push(server);
    return server;
  };

  const makeClient = async (urls: string[], config: Partial<L1RpcGraderConfig> = {}) => {
    const transport = makeL1HttpTransport(urls, {
      grader: { config: { ...graderConfig, ...config }, chainId: foundry.id },
    });
    const client = createPublicClient({ chain: foundry, transport });
    if (transport.grader) {
      graders.push(transport.grader);
      // Let the grader finish the round it runs on start, and drive it by hand from here on.
      await transport.grader.stop();
    }
    return { client, grader: transport.grader };
  };

  const balanceRequests = (server: RecordingRpcServer) => server.methods.filter(m => m === 'eth_getBalance').length;

  it('does not start a grader for a single URL', async () => {
    const server = await startServer({ height: 100n, balance: 1n });
    const { grader } = await makeClient([server.url]);

    expect(grader).toBeUndefined();
    await sleep(50);
    expect(server.methods).toEqual([]);
  });

  it('does not start a grader unless asked to', async () => {
    const lagging = await startServer({ height: 10n, balance: 1n });
    const healthy = await startServer({ height: 100n, balance: 2n });
    const transport = makeL1HttpTransport([lagging.url, healthy.url]);

    expect(transport.grader).toBeUndefined();
    await sleep(50);
    expect([...lagging.methods, ...healthy.methods]).toEqual([]);
  });

  it('sends requests to the configured first URL until the first round of probes completes', async () => {
    const probeHeld = promiseWithResolvers<void>();
    const first = await startServer({ height: 10n, balance: 1n });
    const second = await startServer({ height: 100n, balance: 2n, onBlockNumber: () => probeHeld.promise });
    const transport = makeL1HttpTransport([first.url, second.url], {
      grader: { config: graderConfig, chainId: foundry.id },
    });
    if (transport.grader) {
      graders.push(transport.grader);
    }
    const client = createPublicClient({ chain: foundry, transport });

    try {
      await expect(client.getBalance({ address })).resolves.toBe(1n);
    } finally {
      probeHeld.resolve();
    }
  });

  it('does not send requests to a lagging URL', async () => {
    const lagging = await startServer({ height: 10n, balance: 1n });
    const healthy = await startServer({ height: 100n });
    const { client, grader } = await makeClient([lagging.url, healthy.url]);
    await grader!.probeAll();

    await expect(client.getBalance({ address })).rejects.toThrow(L1RpcError);
    expect(balanceRequests(healthy)).toBeGreaterThan(0);
    expect(balanceRequests(lagging)).toBe(0);
    expect(getRpcUrlsFromClient(client)).toEqual([lagging.url, healthy.url]);
  });

  it('tries a lagging URL after the healthy ones when asked to keep it', async () => {
    const lagging = await startServer({ height: 10n, balance: 1n });
    const healthy = await startServer({ height: 100n });
    const { client, grader } = await makeClient([lagging.url, healthy.url], { l1RpcGraderKeepDemoted: true });
    await grader!.probeAll();

    // The healthy URL fails the request, so the lagging URL answering it shows it was tried after the healthy one.
    await expect(client.getBalance({ address })).resolves.toBe(1n);
    expect(balanceRequests(healthy)).toBe(1);
    expect(balanceRequests(lagging)).toBe(1);
  });

  it('sends requests to a URL again once it catches up', async () => {
    const node = { height: 10n, balance: 1n };
    const recovering = await startServer(node);
    const healthy = await startServer({ height: 100n, balance: 2n });
    const { client, grader } = await makeClient([recovering.url, healthy.url]);
    await grader!.probeAll();
    await expect(client.getBalance({ address })).resolves.toBe(2n);

    node.height = 100n;
    await grader!.probeAll();
    await expect(client.getBalance({ address })).resolves.toBe(1n);
  });

  it('fails requests with an L1RpcError when every URL is on the wrong chain', async () => {
    const first = await startServer({ height: 100n, balance: 1n });
    const second = await startServer({ height: 100n, balance: 2n });
    const transport = makeL1HttpTransport([first.url, second.url], {
      grader: { config: graderConfig, chainId: foundry.id + 1 },
    });
    const client = createPublicClient({ chain: foundry, transport });
    graders.push(transport.grader!);
    await transport.grader!.stop();
    await transport.grader!.probeAll();

    await expect(client.getBalance({ address })).rejects.toThrow(
      new L1RpcError(`No configured L1 RPC URL is on the expected chain (${foundry.id + 1})`),
    );
    expect(balanceRequests(first) + balanceRequests(second)).toBe(0);
  });

  it('stops at a graded URL that already knows a sent tx', async () => {
    const lagging = await startServer({ height: 10n });
    const knows = await startServer({ height: 100n, sendError: 'already known' });
    const other = await startServer({ height: 100n, sendError: 'transaction type not supported' });
    const { client, grader } = await makeClient([lagging.url, knows.url, other.url]);
    await grader!.probeAll();

    const error = await client.request({ method: 'eth_sendRawTransaction', params: ['0x02'] }).catch(err => err);

    expect(isAlreadyKnownTxError(error)).toBe(true);
    expect(knows.methods).toContain('eth_sendRawTransaction');
    expect([...lagging.methods, ...other.methods]).not.toContain('eth_sendRawTransaction');
  });

  it('keeps the order a request started with when the order changes mid-request', async () => {
    const reached = promiseWithResolvers<void>();
    const release = promiseWithResolvers<void>();
    const first: FakeNode = {
      height: 100n,
      onBalance: () => {
        reached.resolve();
        return release.promise;
      },
    };
    const firstServer = await startServer(first);
    const secondServer = await startServer({ height: 100n, balance: 2n });
    const { client, grader } = await makeClient([firstServer.url, secondServer.url], { l1RpcGraderKeepDemoted: true });

    const balance = client.getBalance({ address });
    await reached.promise;
    // The first URL falls behind while the request waits on it, so the order flips to [second, first].
    first.height = 10n;
    await grader!.probeAll();
    release.resolve();

    await expect(balance).resolves.toBe(2n);
    expect(balanceRequests(firstServer)).toBe(1);
    expect(balanceRequests(secondServer)).toBe(1);
  });
});

/** Builds an error shaped like the one a send gets when the node answers with a JSON-RPC error. */
function makeSendError(message: string, code = -32000) {
  const rpcError = new RpcRequestError({
    body: { method: 'eth_sendRawTransaction', params: ['0x02'] },
    error: { code, message },
    url: 'http://localhost:8545',
  });
  return new UnknownRpcError(new L1RpcError('L1 RPC request failed', { cause: rpcError }));
}

describe('isAlreadyKnownTxError', () => {
  it.each([
    ['geth, reth and nethermind', 'already known'],
    ['besu', 'Known transaction'],
    ['erigon', 'ALREADY_EXISTS: already known'],
    ['anvil', 'transaction already imported'],
  ])('matches the error %s return for a tx already in their pool', (_, message) => {
    expect(isAlreadyKnownTxError(makeSendError(message))).toBe(true);
  });

  it.each([
    'nonce too low: next nonce 1, tx nonce 0',
    'replacement transaction underpriced',
    'unknown transaction',
    'insufficient funds for gas * price + value',
  ])('does not match %s', message => {
    expect(isAlreadyKnownTxError(makeSendError(message))).toBe(false);
  });

  it('matches through a cause chain deeper than the transport error', () => {
    const err = new Error('Failed to send L1 transaction', { cause: makeSendError('already known') });
    expect(isAlreadyKnownTxError(err)).toBe(true);
  });
});

describe('isTransientL1RpcError', () => {
  const wrap = (cause: Error) => new L1RpcError('L1 RPC request failed', { cause });
  const httpError = (status?: number) =>
    wrap(new HttpRequestError({ url: 'http://localhost:8545', status, body: { method: 'eth_sendRawTransaction' } }));

  it.each([
    ['a timeout', wrap(new TimeoutError({ body: {}, url: 'http://localhost:8545' }))],
    ['a network failure', httpError(undefined)],
    ['an HTTP 429', httpError(429)],
    ['an HTTP 503', httpError(503)],
    ['a JSON-RPC rate limit', makeSendError('request rate limit exceeded', -32005)],
  ])('treats %s as transient', (_, err) => {
    expect(isTransientL1RpcError(err)).toBe(true);
  });

  it.each([
    ['an HTTP 400', httpError(400)],
    ['a rejected tx', makeSendError('nonce too low: next nonce 1, tx nonce 0')],
    ['a null answer', wrap(new L1RpcNullResultError('eth_sendRawTransaction'))],
  ])('treats %s as definitive', (_, err) => {
    expect(isTransientL1RpcError(err)).toBe(false);
  });
});

describe('waitForTransactionReceipt on automine Anvil', () => {
  const privateKey = `0x${'01'.repeat(32)}` as const;
  const txHash = `0x${'22'.repeat(32)}` as const;
  const replacementHash = `0x${'44'.repeat(32)}` as const;
  const zeroHash = `0x${'00'.repeat(32)}` as const;
  const address = `0x${'33'.repeat(20)}` as const;
  const zeroBloom = `0x${'00'.repeat(256)}` as const;

  let servers: RecordingRpcServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.map(server => server.close()));
    servers = [];
  });

  const makeReceipt = (hash: `0x${string}`) => ({
    blockHash: zeroHash,
    blockNumber: '0x1',
    contractAddress: null,
    cumulativeGasUsed: '0x5208',
    effectiveGasPrice: '0x1',
    from: address,
    gasUsed: '0x5208',
    logs: [],
    logsBloom: zeroBloom,
    status: '0x1',
    to: address,
    transactionHash: hash,
    transactionIndex: '0x0',
    type: '0x0',
  });

  const makePendingTx = (hash: `0x${string}`) => ({
    blockHash: null,
    blockNumber: null,
    from: address,
    gas: '0x5208',
    gasPrice: '0x1',
    hash,
    input: '0x',
    nonce: '0x0',
    to: address,
    transactionIndex: null,
    value: '0x0',
    type: '0x0',
    v: '0x0',
    r: zeroHash,
    s: zeroHash,
  });

  const startDelayedMineServer = async () => {
    let blockNumberCalls = 0;
    let mined = false;
    const blockOneSeen = promiseWithResolvers<void>();

    const server = await startRecordingRpcServer({
      answer: async method => {
        switch (method) {
          case 'eth_blockNumber':
            blockNumberCalls++;
            if (blockNumberCalls === 1) {
              return '0x0';
            }
            mined = true;
            setImmediate(() => blockOneSeen.resolve());
            return '0x1';
          case 'eth_getTransactionByHash':
            return makePendingTx(txHash);
          case 'eth_getTransactionReceipt':
            return mined ? makeReceipt(txHash) : null;
          case 'eth_getBlockByNumber':
            await blockOneSeen.promise;
            return { number: '0x0', hash: zeroHash, timestamp: '0x1', transactions: [] };
          default:
            throw new Error(`unexpected method ${method}`);
        }
      },
    });
    servers.push(server);
    return server;
  };

  it('resolves when block 1 mines while a block-0 replacement check would overlap (foundry chain)', async () => {
    const server = await startDelayedMineServer();
    const client = createExtendedL1Client([server.url], privateKey, foundry, 20);

    const receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 500 });
    expect(receipt.status).toBe('success');
    expect(receipt.blockNumber).toBe(1n);
  });

  it('resolves when block 1 mines while a block-0 replacement check would overlap (createEthereumChain)', async () => {
    const server = await startDelayedMineServer();
    const chain = createEthereumChain([server.url], foundry.id);
    const client = createExtendedL1Client([server.url], privateKey, chain.chainInfo, 20);

    const receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 500 });
    expect(receipt.status).toBe('success');
    expect(receipt.blockNumber).toBe(1n);
  });

  it('resolves on getPublicClient for an Anvil chain', async () => {
    const server = await startDelayedMineServer();
    const client = getPublicClient({ l1RpcUrls: [server.url], l1ChainId: foundry.id, viemPollingIntervalMS: 20 });

    const receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 500 });
    expect(receipt.status).toBe('success');
    expect(receipt.blockNumber).toBe(1n);
  });

  it('still detects replaced transactions on public chains', async () => {
    const server = await startRecordingRpcServer({
      answer: method => {
        switch (method) {
          case 'eth_blockNumber':
            return '0x1';
          case 'eth_getTransactionByHash':
            return makePendingTx(txHash);
          case 'eth_getTransactionReceipt':
            return server.methods.includes('eth_getBlockByNumber') ? makeReceipt(replacementHash) : null;
          case 'eth_getBlockByNumber':
            return {
              number: '0x1',
              hash: zeroHash,
              timestamp: '0x1',
              transactions: [
                { ...makePendingTx(replacementHash), blockHash: zeroHash, blockNumber: '0x1', transactionIndex: '0x0' },
              ],
            };
          default:
            throw new Error(`unexpected method ${method}`);
        }
      },
    });
    servers.push(server);

    const client = createExtendedL1Client([server.url], privateKey, sepolia, 20);
    const receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 500 });
    expect(receipt.transactionHash).toBe(replacementHash);
  });
});
