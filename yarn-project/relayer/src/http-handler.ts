import { RelayCodecError, decodeLookupResponse, encodeServerRequest } from '@aztec-labs/relay-lib';
import type { Buffer } from 'buffer';

import {
  type ArgsHandler,
  type ArgsLookup,
  JSON_HEADERS,
  assertArgsFit,
  isJson,
  toLookupRejection,
} from './args-handler.js';
import type { OutboundClient } from './outbound-client.js';
import { OutboundError } from './outbound-error.js';
import { RelayRejectedError } from './rejection.js';

/** Gets the arguments of a request from the server at the URL in its payload, with one POST. */
export class HttpHandler implements ArgsHandler {
  constructor(private readonly client: Pick<OutboundClient, 'send'>) {}

  public async lookUp({ request, inputs, signal }: ArgsLookup): Promise<Buffer> {
    const body = encodeServerRequest(inputs);
    const url = inputs.payload.handlerData.toString('utf8');
    try {
      const response = await this.client.send(
        { request, isExecutable: true },
        { url, method: 'POST', headers: JSON_HEADERS, body, signal },
      );
      if (response.status !== 200 || !isJson(response.headers)) {
        throw new RelayRejectedError('lookup-failed', 'never', 'The server did not answer with status 200 and JSON');
      }
      const args = decodeLookupResponse(response.body);
      assertArgsFit(args, inputs);
      return args;
    } catch (err) {
      if (err instanceof OutboundError) {
        throw toLookupRejection(err);
      }
      if (err instanceof RelayCodecError) {
        throw new RelayRejectedError('lookup-failed', 'never', err.message, { reason: err.reason });
      }
      throw err;
    }
  }
}
