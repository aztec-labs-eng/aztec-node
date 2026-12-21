import { getErrorCause } from '@aztec-labs/foundation/types';
import { type Abi, BaseError, InvalidRequestRpcError, RpcRequestError } from 'viem';

import { formatViemError, mergeAbis } from './utils.js';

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
  it('keeps the metaMessages of an error it cannot decode', () => {
    const metaMessages = ['URL: https://rpc.example.com', 'Request body: {"method":"eth_call"}'];
    const err = new BaseError('RPC request failed', { metaMessages });

    const formatted = formatViemError(err);

    expect(formatted.metaMessages).toEqual(metaMessages);
    expect(formatted.toJSON()).toEqual({ metaMessages });
  });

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

  it('truncates huge metaMessages read directly from the formatted error', () => {
    const hugeBlobHex = `0x${'ab'.repeat(250_000)}`;
    const err = new RpcRequestError({
      body: { method: 'eth_estimateGas', params: [{ blobs: [hugeBlobHex] }] },
      error: { code: -32000, message: 'execution reverted' },
      url: 'https://rpc.example.com',
    });

    const formatted = formatViemError(err);

    expect(formatted.metaMessages).toContain('URL: https://rpc.example.com');
    expect(JSON.stringify(formatted.metaMessages).length).toBeLessThan(10_000);
    expect(JSON.stringify(formatted.metaMessages)).not.toContain(hugeBlobHex);
  });
});
