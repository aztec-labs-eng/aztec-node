import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import { concat, encodeAbiParameters, numberToHex, parseAbiParameters } from 'viem';

import {
  type L2TxRef,
  type LookupInputs,
  type RelayContext,
  encodeResolverCalldata,
  encodeServerRequest,
} from './lookup_inputs.js';
import {
  type OffchainLookup,
  assertLookupOfCall,
  buildGatewayRequest,
  decodeLookupResponse,
  decodeOffchainLookup,
  decodeResolverResult,
} from './lookup_results.js';
import { RelayPayloadType } from './payload.js';

const OFFCHAIN_LOOKUP_SELECTOR = '0x556f1830';

const requestTx: L2TxRef = {
  txHash: new TxHash(new Fr(1)),
  txIndexInBlock: 2,
  blockHash: new BlockHash(new Fr(3)),
  blockNumber: 4,
  checkpointNumber: 5,
  slot: 6n,
  epoch: 7n,
};

const context: RelayContext = {
  relayRequestId: new Fr(8),
  app: AztecAddress.fromNumberUnsafe(9),
  salt: new Fr(10),
  deadline: 11n,
  maxArgsLen: 4096,
  l1ChainId: 12n,
  rollup: EthAddress.fromNumber(13),
  rollupVersion: 14,
  executor: EthAddress.fromNumber(15),
  requestTx,
};

const makeInputs = (overrides: Partial<LookupInputs> = {}): LookupInputs => ({
  payload: {
    payloadType: RelayPayloadType.L1_RESOLVER,
    target: EthAddress.fromNumber(16),
    selector: 0x11223344,
    flags: 2,
    fixedArgs: Buffer.alloc(32),
    messages: [],
    handlerData: EthAddress.fromNumber(17).toBuffer(),
  },
  context,
  messages: [],
  ...overrides,
});

const encodeResponse = (value: unknown) => Buffer.from(JSON.stringify(value));

describe('inputs of lookups', () => {
  const tooWide: [string, Partial<RelayContext>][] = [
    ['deadline', { deadline: 1n << 40n }],
    ['l1ChainId', { l1ChainId: 1n << 256n }],
    ['rollupVersion', { rollupVersion: 2 ** 32 }],
    ['txIndexInBlock', { requestTx: { ...requestTx, txIndexInBlock: 2 ** 32 } }],
    ['blockNumber', { requestTx: { ...requestTx, blockNumber: 2 ** 32 } }],
    ['checkpointNumber', { requestTx: { ...requestTx, checkpointNumber: -1 } }],
    ['slot', { requestTx: { ...requestTx, slot: 1n << 64n } }],
    ['epoch', { requestTx: { ...requestTx, epoch: 1n << 64n } }],
  ];

  it.each(tooWide)('reject a %s that does not fit', (name, overrides) => {
    const inputs = makeInputs({ context: { ...context, ...overrides } });
    expect(() => encodeResolverCalldata(inputs)).toThrow(name);
    const payload = {
      ...inputs.payload,
      payloadType: RelayPayloadType.PLAIN_HTTP,
      handlerData: Buffer.from('https://one.example'),
    };
    expect(() => encodeServerRequest({ ...inputs, payload })).toThrow(name);
  });

  it('reject a selector that does not fit', () => {
    const { payload } = makeInputs();
    const inputs = makeInputs({ payload: { ...payload, selector: 2 ** 32 } });
    expect(() => encodeResolverCalldata(inputs)).toThrow(expect.objectContaining({ reason: 'value_out_of_range' }));
  });

  it('reject messages that the payload does not have', () => {
    const witness = {
      epoch: 1n,
      numCheckpointsInEpoch: 1n,
      leafIndex: 0n,
      path: times(5, i => new Fr(i).toString()),
    };
    const inputs = makeInputs({ messages: [{ sourceTx: requestTx, messageIndexInTx: 0, witness }] });
    expect(() => encodeResolverCalldata(inputs)).toThrow('Got 1 messages');
  });

  it('are only encoded for the handler of the payload', () => {
    expect(() => encodeServerRequest(makeInputs())).toThrow('Expected payload type 0x00030001 and got 0x00020001');
  });
});

describe('results of lookups', () => {
  it.each(['0x', '0xabcd', '0xABcd'])('takes the bytes %s of a response', data => {
    expect(decodeLookupResponse(encodeResponse({ data, other: 1 }))).toEqual(hexToBuffer(data));
  });

  it('takes a long response', () => {
    const data = Buffer.alloc(128 * 1024, 0xab);
    expect(decodeLookupResponse(encodeResponse({ data: bufferToHex(data) }))).toEqual(data);
  });

  it.each([0, 1, 32, 100])('takes %i bytes from a resolver', length => {
    const result = Buffer.alloc(length, 7);
    const encoded = encodeAbiParameters(parseAbiParameters('bytes'), [bufferToHex(result)]);
    expect(decodeResolverResult(hexToBuffer(encoded))).toEqual(result);
  });

  it('does not take another error as a lookup', () => {
    expect(decodeOffchainLookup(hexToBuffer('0x08c379a0'), 8)).toBeUndefined();
    expect(decodeOffchainLookup(Buffer.alloc(0), 8)).toBeUndefined();
  });

  it('copies no more URLs than asked for', () => {
    // Every URL points to the same string, so an error of 1 MB describes 2 GB of URLs.
    const count = 4096;
    const url = Buffer.alloc(512 * 1024, 'a');
    const word = (value: number) => numberToHex(value, { size: 32 });
    const [emptyBytes, urls] = [5 * 32, 6 * 32];
    const revertData = concat([
      OFFCHAIN_LOOKUP_SELECTOR,
      ...[1, urls, emptyBytes, 0, emptyBytes].map(word),
      word(0),
      word(count),
      ...times(count, () => word(count * 32)),
      word(url.length),
      bufferToHex(url),
    ]);
    const lookup = decodeOffchainLookup(hexToBuffer(revertData), 2);
    expect(lookup?.urls).toEqual([url.toString(), url.toString()]);
  });

  it('rejects a list of URLs that is cut after those asked for', () => {
    const word = (value: number) => numberToHex(value, { size: 32 });
    const [urls, emptyBytes] = [6 * 32, 5 * 32];
    // Says that it has 3 URLs, and only has room for 2.
    const heads = [1, urls, emptyBytes, 0, emptyBytes, 0, 3, 0, 0];
    const revertData = hexToBuffer(concat([OFFCHAIN_LOOKUP_SELECTOR, ...heads.map(word)]));
    expect(() => decodeOffchainLookup(revertData, 2)).toThrow('The data ends before the offsets of 3 URLs');
  });

  describe('check of the lookup', () => {
    const resolver = EthAddress.fromNumber(1);
    const lookup: OffchainLookup = {
      sender: resolver,
      urls: [],
      callData: Buffer.from('abcd', 'hex'),
      callbackFunction: '0x11223344',
      extraData: Buffer.alloc(0),
    };

    it('accepts only the resolver and the calldata of the call', () => {
      expect(() => assertLookupOfCall(lookup, resolver, '0xabcd')).not.toThrow();
      expect(() => assertLookupOfCall(lookup, EthAddress.fromNumber(2), '0xabcd')).toThrow('instead of');
      expect(() => assertLookupOfCall(lookup, resolver, '0xabce')).toThrow('calldata');
      expect(() => assertLookupOfCall(lookup, resolver, '0xabcd00')).toThrow('calldata');
    });

    it('does not expand a URL over the limit', () => {
      const large = { ...lookup, callData: Buffer.alloc(100) };
      expect(buildGatewayRequest('https://one.example/{data}', large, 300)?.url).toHaveLength(222);
      expect(buildGatewayRequest('https://one.example/{data}', large, 221)).toBeUndefined();
      expect(buildGatewayRequest(`https://one.example/${'{data}'.repeat(100_000)}`, large, 300)).toBeUndefined();
    });
  });
});
