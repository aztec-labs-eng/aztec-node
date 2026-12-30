import { RelayCodecError, decodeLookupResponse, encodeServerRequest } from '@aztec-labs/relay-lib';

import {
  type ArgsHandler,
  type ArgsLookup,
  type FoundArgs,
  JSON_HEADERS,
  assertArgsFit,
  isJson,
  toLookupContext,
  toLookupRejection,
} from './args-handler.js';
import type { OutboundClient } from './outbound-client.js';
import { OutboundError } from './outbound-error.js';
import { RelayRejectedError } from './rejection.js';

/** Gets the arguments of a request from the server at the URL in its payload, with one POST. */
export class HttpHandler implements ArgsHandler {
  /** Its arguments can only be used for a minute, and a proof can take much longer. */
  public readonly earlyTiming = 'publishing';

  constructor(private readonly client: Pick<OutboundClient, 'send'>) {}

  public async lookUp(lookup: ArgsLookup): Promise<FoundArgs> {
    const { inputs, signal } = lookup;
    const body = encodeServerRequest(inputs);
    const url = inputs.payload.handlerData.toString('utf8');
    try {
      const request = { url, method: 'POST', headers: JSON_HEADERS, body, signal } as const;
      const response = await this.client.send(toLookupContext(lookup), request);
      if (response.status !== 200 || !isJson(response.headers)) {
        throw new RelayRejectedError('lookup-failed', 'never', 'The server did not answer with status 200 and JSON');
      }
      const args = decodeLookupResponse(response.body);
      assertArgsFit(args, inputs);
      return { args };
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
