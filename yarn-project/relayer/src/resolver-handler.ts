import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { hexToBuffer } from '@aztec-labs/foundation/string';
import {
  type OffchainLookup,
  RelayCodecError,
  assertLookupOfCall,
  buildGatewayRequest,
  decodeLookupResponse,
  decodeOffchainLookup,
  decodeResolverResult,
  encodeLookupCallback,
  encodeResolverCalldata,
} from '@aztec-labs/relay-lib';
import type { Buffer } from 'buffer';

import {
  type ArgsHandler,
  type ArgsLookup,
  type FoundArgs,
  JSON_HEADERS,
  assertArgsFit,
  isJson,
  toLookupRejection,
} from './args-handler.js';
import { MAX_URL_LENGTH, type OutboundClient } from './outbound-client.js';
import { OutboundError } from './outbound-error.js';
import { RelayRejectedError } from './rejection.js';

/** Most times that a resolver can ask for data from a gateway to resolve a request. */
const MAX_LOOKUPS = 4;

/** Gas for each call to a resolver. With it, a call cannot return more than about 3 MB. */
const CALL_GAS_LIMIT = 16_000_000n;

/** Most that a resolver can return or ask for, in bytes. The longest arguments take 64 KiB. */
const MAX_RETURN_LENGTH = 256 * 1024;

/** More than the attempts that a request has. */
const MAX_GATEWAYS = 8;

/**
 * Gets the arguments of a request from the L1 contract in its payload. The contract can ask for data from a gateway
 * first, as in ERC-3668. All its calls are on the same L1 block.
 */
export class L1ResolverHandler implements ArgsHandler {
  /** @param client - Reaches the gateways. If it is not set, the contracts that ask for one fail. */
  constructor(private readonly client: Pick<OutboundClient, 'send'> | undefined) {}

  public async lookUp(lookup: ArgsLookup): Promise<FoundArgs> {
    const { inputs, state, signal } = lookup;
    const resolver = new EthAddress(inputs.payload.handlerData);
    const query = encodeResolverCalldata(inputs);
    try {
      let data = query;
      for (let lookups = 0; lookups <= MAX_LOOKUPS; lookups++) {
        signal.throwIfAborted();
        const result = await state.call({ to: resolver.toString(), data, gasLimit: CALL_GAS_LIMIT });
        const returned = hexToBuffer(result.data);
        if (returned.length > MAX_RETURN_LENGTH) {
          throw failUntilNextBlock(`The resolver returned ${returned.length} bytes`);
        }
        if (result.status === 'success') {
          const args = decodeResolverResult(returned);
          assertArgsFit(args, inputs);
          return { args };
        }
        const offchainLookup = decodeOffchainLookup(returned, MAX_GATEWAYS);
        if (!offchainLookup) {
          throw failUntilNextBlock('The resolver reverted');
        }
        assertLookupOfCall(offchainLookup, resolver, query);
        if (lookups < MAX_LOOKUPS) {
          data = encodeLookupCallback(offchainLookup, await this.askGateways(offchainLookup, lookup));
        }
      }
      throw failUntilNextBlock(`The resolver asked for data more than ${MAX_LOOKUPS} times`);
    } catch (err) {
      if (err instanceof RelayCodecError) {
        throw new RelayRejectedError('lookup-failed', 'new-state', err.message, { reason: err.reason });
      }
      throw err;
    }
  }

  /** Returns the response of the first gateway that has one. As ERC-3668 says, a status of 4xx stops the search. */
  private async askGateways(lookup: OffchainLookup, { request, signal }: ArgsLookup): Promise<Buffer> {
    if (!this.client) {
      throw failUntilNextBlock('The resolver needs a gateway, and this relayer does not send requests to them');
    }
    const errors: OutboundError[] = [];
    for (const template of lookup.urls) {
      const { url, body } = buildGatewayRequest(template, lookup, MAX_URL_LENGTH) ?? {};
      if (!url) {
        continue;
      }
      const post = { method: 'POST', headers: JSON_HEADERS, body } as const;
      try {
        const response = await this.client.send(
          { request, isExecutable: true },
          { url, signal, ...(body === undefined ? { method: 'GET' } : post) },
        );
        if (isJson(response.headers)) {
          return decodeLookupResponse(response.body);
        }
      } catch (err) {
        if (err instanceof OutboundError) {
          if (err.reason === 'no-attempts-left') {
            throw toLookupRejection(err);
          }
          errors.push(err);
          if (err.response && err.response.status < 500) {
            break;
          }
        } else if (!(err instanceof RelayCodecError)) {
          throw err;
        }
      }
    }
    // Another block can have other gateways, so not even a final answer of these is final.
    const retriable = errors.find(({ retryAfterMs }) => retryAfterMs !== undefined);
    throw retriable
      ? toLookupRejection(retriable)
      : failUntilNextBlock(errors.at(-1)?.message ?? 'The resolver gave no gateway with a valid response');
  }
}

/** Rejects a request for what its resolver did, which can change with each L1 block. */
function failUntilNextBlock(message: string): RelayRejectedError {
  return new RelayRejectedError('lookup-failed', 'new-state', message);
}
