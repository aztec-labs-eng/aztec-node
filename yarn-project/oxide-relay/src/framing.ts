// Modified from yarn-project/oxide-lib-tee/src/framing.ts
// and yarn-project/oxide-client/src/enclave_transport.ts of Oxide. See NOTICE.md.
import { Buffer } from 'buffer';

import { EnclaveUnavailable } from './errors.js';

const LENGTH_BYTES = 4;

/** Puts the length of a message before it. */
export function frame(message: string): Buffer {
  const body = Buffer.from(message, 'utf8');
  const length = Buffer.alloc(LENGTH_BYTES);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

/**
 * Returns the message in a response, which has to be a single one.
 * @throws EnclaveUnavailable otherwise.
 */
export function unframe(framed: Buffer): string {
  if (framed.length < LENGTH_BYTES || framed.readUInt32BE() !== framed.length - LENGTH_BYTES) {
    throw new EnclaveUnavailable('The response is not a single message with its length');
  }
  return framed.subarray(LENGTH_BYTES).toString('utf8');
}
