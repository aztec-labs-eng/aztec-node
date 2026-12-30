import { getErrorCause } from '@aztec-labs/foundation/types';
import {
  type Abi,
  EstimateGasExecutionError,
  HttpRequestError,
  InvalidRequestRpcError,
  RpcRequestError,
  createPublicClient,
} from 'viem';
import { foundry } from 'viem/chains';

import { makeL1HttpTransport } from './client.js';
import { describeErrorWithoutUrls, formatViemError, mergeAbis, redactFromError } from './utils.js';

describe('mergeAbis', () => {
  it('dedupes identical function items', () => {
    const fn = {
      type: 'function',
      name: 'foo',
      stateMutability: 'view',
      inputs: [{ name: 'a', type: 'uint256' }],
      outputs: [{ name: '', type: 'uint256' }],
    } as const;

    const abi1: Abi = [fn];
    const abi2: Abi = [fn];
    const merged = mergeAbis([abi1, abi2]);

    expect(merged).toHaveLength(1);
  });

  it('keeps function items that differ by output types', () => {
    const fn1 = {
      type: 'function',
      name: 'foo',
      stateMutability: 'view',
      inputs: [{ name: 'a', type: 'uint256' }],
      outputs: [{ name: '', type: 'uint256' }],
    } as const;

    const fn2 = {
      type: 'function',
      name: 'foo',
      stateMutability: 'view',
      inputs: [{ name: 'a', type: 'uint256' }],
      outputs: [{ name: '', type: 'bool' }],
    } as const;

    const merged = mergeAbis([[fn1], [fn2]]);

    expect(merged).toHaveLength(2);
  });

  it('keeps event items that differ by indexed flags', () => {
    const eventIndexed = {
      type: 'event',
      name: 'DidThing',
      inputs: [{ name: 'who', type: 'address', indexed: true }],
    } as const;

    const eventNonIndexed = {
      type: 'event',
      name: 'DidThing',
      inputs: [{ name: 'who', type: 'address', indexed: false }],
    } as const;

    const merged = mergeAbis([[eventIndexed], [eventNonIndexed]]);

    expect(merged).toHaveLength(2);
  });
});

describe('formatViemError', () => {
  it('truncates huge raw tx payloads in serialized logs while preserving the original cause', () => {
    const hugeRawTxHex = `0x${'ab'.repeat(250_000)}`;
    const rpcErr = new RpcRequestError({
      body: { method: 'eth_sendRawTransaction', params: [hugeRawTxHex] },
      error: { code: -32600, message: 'JSON is not a valid request object' },
      url: 'https://rpc.example.com',
    });
    const viemErr = new InvalidRequestRpcError(rpcErr);
    viemErr.metaMessages = [`Raw tx payload: ${hugeRawTxHex}`];

    const formatted = formatViemError(viemErr);

    expect(getErrorCause(formatted, RpcRequestError)).toBe(rpcErr);
    expect(formatted.message.length).toBeLessThan(2_500);

    const toJson = (formatted as { toJSON?: () => unknown }).toJSON;
    expect(typeof toJson).toBe('function');
    const serialized = JSON.stringify({ message: formatted.message, ...(toJson!.call(formatted) as object) });
    expect(serialized.length).toBeLessThan(10_000);
    expect(serialized).not.toContain(hugeRawTxHex);
  });
});

describe('describeErrorWithoutUrls', () => {
  it('leaves out the URL and the body of a request that failed', () => {
    const error = new HttpRequestError({ url: 'https://rpc.test/v2/SECRETKEY', body: { data: '0xabcdef' } });
    const description = describeErrorWithoutUrls(error);
    expect(description).not.toEqual('');
    expect(description).not.toContain('SECRETKEY');
    expect(description).not.toContain('0xabcdef');
  });

  it('describes an estimate that fails since L1 cannot be reached', async () => {
    const client = createPublicClient({
      chain: foundry,
      transport: makeL1HttpTransport(['http://127.0.0.1:1/v2/SECRETKEY']),
    });
    const error = await client.estimateGas({ data: '0xabcdef' }).catch(err => err);
    expect(error).toBeInstanceOf(EstimateGasExecutionError);
    expect(describeErrorWithoutUrls(error)).toEqual('L1 RPC request failed');
  });

  it.each([
    ['an error', new Error('no answer from wss://user:SECRETKEY@rpc.test, giving up')],
    ['a text', 'no answer from wss://user:SECRETKEY@rpc.test, giving up'],
  ])('keeps the rest of the message of %s', (_, error) => {
    expect(describeErrorWithoutUrls(error)).toEqual('no answer from [url] giving up');
  });
});

describe('redactFromError', () => {
  it('removes the data from an error and everything it holds, and keeps the rest', () => {
    const secret = '0x02abcdef01' as const;
    const body = { method: 'eth_sendRawTransaction', params: [secret] };
    const rpcErr = new RpcRequestError({ body, error: { code: -32000, message: `bad 02ABCDEF01` }, url: 'http://l1' });
    const error = Object.assign(new InvalidRequestRpcError(rpcErr), { self: undefined as unknown, request: body });
    error.self = error;
    Object.defineProperty(error, 'broken', {
      enumerable: true,
      get: () => {
        throw new Error('cannot be read');
      },
    });

    redactFromError(error, secret);

    expect(getErrorCause(error, RpcRequestError)).toBe(rpcErr);
    expect(rpcErr.details).toBe('bad [redacted]');
    expect(error.request).toEqual({ method: 'eth_sendRawTransaction', params: ['[redacted]'] });
    const texts = [error, rpcErr].flatMap(err => [err.message, err.stack, err.details, ...(err.metaMessages ?? [])]);
    expect(texts.join('\n')).toContain('eth_sendRawTransaction');
    expect(texts.join('\n')).not.toMatch(/02abcdef01/i);
  });
});
