import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { Buffer } from 'buffer';
import { type Hex, concat, encodeAbiParameters, parseAbiParameters } from 'viem';
import { z } from 'zod';

import { RelayCodecError } from './errors.js';

const WORD = 32;
const SELECTOR_LENGTH = 4;

/** Selector of `OffchainLookup(address,string[],bytes,bytes4,bytes)`, the error of ERC-3668. */
const OFFCHAIN_LOOKUP_SELECTOR = Buffer.from('556f1830', 'hex');

const CALLBACK_ABI = parseAbiParameters('bytes response, bytes extraData');

const ResponseSchema = z.object({ data: z.string() });

/** The error of ERC-3668, with which a resolver asks to get data from a gateway and to call it back with the result. */
export type OffchainLookup = {
  /** The contract that asks for the data. */
  sender: EthAddress;
  /** Templates of the URLs of the gateways, to try in order. See {@link buildGatewayRequest}. */
  urls: string[];
  /** What to send to the gateway. */
  callData: Buffer;
  /** Selector of the function to call with the response. */
  callbackFunction: Hex;
  /** What to give back to that function, unchanged. */
  extraData: Buffer;
};

/** A request to a gateway. The ones without a body are GET, and the others POST a JSON object. */
export type GatewayRequest = { url: string; body?: string };

/** Reads the bytes in the response of a server or a gateway, which is a JSON object like `{"data":"0xabcd"}`. */
export function decodeLookupResponse(body: Buffer): Buffer {
  const { data } = parseResponse(body);
  // A single expression for whole bytes would overflow the stack of the engine if the response is long.
  if (!/^0x[0-9a-fA-F]*$/.test(data) || data.length % 2 !== 0) {
    throw new RelayCodecError('invalid_lookup_response', 'The data of the response is not a string of bytes in hex');
  }
  return hexToBuffer(data);
}

/** Reads the arguments that a resolver, or its callback, returns as ABI-encoded `bytes`. They can be empty. */
export function decodeResolverResult(returnData: Buffer): Buffer {
  return readBytes(returnData, readOffset(returnData, 0));
}

/**
 * Reads the error with which a resolver asks for data from a gateway, or returns undefined if it reverted with another.
 *
 * It only copies what the error has, unlike decoders that follow every offset, with which a short error can point many
 * times to the same long string.
 * @param maxUrls - How many URLs to read. The rest are left out.
 */
export function decodeOffchainLookup(revertData: Buffer, maxUrls: number): OffchainLookup | undefined {
  if (!revertData.subarray(0, SELECTOR_LENGTH).equals(OFFCHAIN_LOOKUP_SELECTOR)) {
    return undefined;
  }
  const args = revertData.subarray(SELECTOR_LENGTH);
  const sender = readWord(args, 0);
  const callbackFunction = readWord(args, 3 * WORD);
  if (sender.subarray(0, 12).some(isNonzero) || callbackFunction.subarray(SELECTOR_LENGTH).some(isNonzero)) {
    throw new RelayCodecError('invalid_return_data', 'The address or the selector of a lookup has other bits set');
  }
  const urlsOffset = readOffset(args, WORD);
  const urlCount = readOffset(args, urlsOffset);
  // The offsets of the URLs are from the first one of them.
  const urls = args.subarray(urlsOffset + WORD);
  if (urlCount * WORD > urls.length) {
    throw new RelayCodecError('invalid_return_data', `The data ends before the offsets of ${urlCount} URLs`);
  }
  return {
    sender: new EthAddress(Buffer.from(sender.subarray(12))),
    urls: times(Math.min(urlCount, maxUrls), i => readBytes(urls, readOffset(urls, i * WORD)).toString('utf8')),
    callData: readBytes(args, readOffset(args, 2 * WORD)),
    callbackFunction: bufferToHex(callbackFunction.subarray(0, SELECTOR_LENGTH)),
    extraData: readBytes(args, readOffset(args, 4 * WORD)),
  };
}

/**
 * Rejects a lookup that is not for the call that the relayer made. Relayers require that resolvers ask their gateways
 * with exactly the calldata that they got, in every lookup, so that they cannot use a relayer to send anything else.
 */
export function assertLookupOfCall(lookup: OffchainLookup, resolver: EthAddress, calldata: Hex): void {
  if (!lookup.sender.equals(resolver)) {
    throw new RelayCodecError('lookup_mismatch', `The lookup is from ${lookup.sender} instead of ${resolver}`);
  }
  if (!lookup.callData.equals(hexToBuffer(calldata))) {
    throw new RelayCodecError('lookup_mismatch', 'The lookup does not have the calldata of the call to the resolver');
  }
}

/**
 * Builds the request to a gateway from the template of its URL, as ERC-3668 says: a GET if it has `{data}`, or else a POST.
 * Returns undefined if the URL would be longer than the limit. The URL still has to be checked.
 */
export function buildGatewayRequest(
  template: string,
  { sender, callData }: Pick<OffchainLookup, 'sender' | 'callData'>,
  maxUrlLength: number,
): GatewayRequest | undefined {
  const [senderHex, dataHex] = [sender.toString(), bufferToHex(callData)];
  const computeGrowth = (name: string, value: string) =>
    (template.split(name).length - 1) * (value.length - name.length);
  // Computed first, since a template can repeat the data many times.
  if (template.length + computeGrowth('{sender}', senderHex) + computeGrowth('{data}', dataHex) > maxUrlLength) {
    return undefined;
  }
  const url = template.replaceAll('{sender}', senderHex).replaceAll('{data}', dataHex);
  return template.includes('{data}') ? { url } : { url, body: JSON.stringify({ data: dataHex, sender: senderHex }) };
}

/** Encodes the call that gives the response of a gateway to the resolver that asked for it. */
export function encodeLookupCallback(lookup: OffchainLookup, response: Buffer): Hex {
  const { callbackFunction, extraData } = lookup;
  return concat([callbackFunction, encodeAbiParameters(CALLBACK_ABI, [bufferToHex(response), bufferToHex(extraData)])]);
}

function parseResponse(body: Buffer): { data: string } {
  try {
    return ResponseSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
  } catch {
    // The original error can quote what the server sent.
    throw new RelayCodecError('invalid_lookup_response', 'The response is not a JSON object with a string of data');
  }
}

function readWord(data: Buffer, offset: number): Buffer {
  if (data.length - offset < WORD) {
    throw new RelayCodecError('invalid_return_data', `The data ends before the word at ${offset}`);
  }
  return data.subarray(offset, offset + WORD);
}

/** Reads an offset or a length, which cannot be past the end of the data. */
function readOffset(data: Buffer, offset: number): number {
  const value = BigInt(bufferToHex(readWord(data, offset)));
  if (value > data.length) {
    throw new RelayCodecError('invalid_return_data', `The word at ${offset} points after the end of the data`);
  }
  return Number(value);
}

/** Copies the bytes at an offset. As in Solidity, their padding can be missing or have other values. */
function readBytes(data: Buffer, offset: number): Buffer {
  const length = readOffset(data, offset);
  const start = offset + WORD;
  if (data.length - start < length) {
    throw new RelayCodecError('invalid_return_data', `The data ends before the ${length} bytes at ${offset}`);
  }
  return Buffer.from(data.subarray(start, start + length));
}

function isNonzero(byte: number): boolean {
  return byte !== 0;
}
