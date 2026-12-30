import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { getErrorCause } from '@aztec-labs/foundation/types';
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
  const signerError = err instanceof BaseError ? getErrorCause(err, SignerError) : err;
  if (signerError instanceof SignerError) {
    // Its message has the answer of the server, which can mention the path or the credentials of the request.
    const { method, statusCode, errorCode } = signerError;
    const code = errorCode === undefined ? `HTTP status ${statusCode}` : `JSON-RPC code ${errorCode}`;
    return `The remote signer answered ${method} with an error: ${code}.`;
  }
  return describeErrorWithoutUrls(err);
}
