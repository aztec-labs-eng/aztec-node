import { SignerError } from '@aztec-labs/node-keystore';
import { BaseError } from 'viem';

/** A setting that the operator has to fix before the node can start with its relayer enabled. */
export class RelayerConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`Invalid relayer configuration: ${message}`, options);
    this.name = 'RelayerConfigError';
  }
}

/** Describes an error without the URLs that it mentions, since those of RPCs and signers can hold credentials. */
export function describeError(err: unknown): string {
  if (err instanceof SignerError) {
    // Its message has the answer of the server, which can mention the path or the credentials of the request.
    const code = err.errorCode === undefined ? `HTTP status ${err.statusCode}` : `JSON-RPC code ${err.errorCode}`;
    return `The remote signer answered ${err.method} with an error: ${code}.`;
  }
  const message = err instanceof BaseError ? err.shortMessage : err instanceof Error ? err.message : String(err);
  return message.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]');
}
