// Modified from yarn-project/oxide-lib-tee/src/encryption.ts of Oxide. See NOTICE.md.
import type { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from '@hpke/core';
import { Buffer } from 'buffer';

import { PortalError } from './errors.js';

const REQUEST_AAD = Buffer.from('oxide-tee/v1/req');
const RESPONSE_EXPORT_LABEL = Buffer.from('oxide-tee/v1/response');
const RESPONSE_AAD = Buffer.from('oxide-tee/v1/resp');
const RESPONSE_KEY_BYTES = 16;
/** The key of a response depends on the ephemeral key of its request, and is used once. */
const RESPONSE_NONCE = new Uint8Array(12);

/** Marks an uncompressed point. */
const SEC1_UNCOMPRESSED_PREFIX = 4;

const suite = new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes128Gcm(),
});

export type SealedRequest = {
  /** The ephemeral key, and the ciphertext. */
  readonly payload: Buffer;
  /** Decrypts the response, and fails if it is not the one of the enclave to this request. */
  readonly openResponse: (ciphertext: Buffer) => Promise<Buffer>;
};

/**
 * Encrypts a request to the P-256 key of an enclave with HPKE (RFC 9180).
 * @throws PortalError if the key is not a point of the curve. Registries of strangers can have any.
 */
export async function sealRequest(publicKey: { x: Buffer32; y: Buffer32 }, plaintext: Buffer): Promise<SealedRequest> {
  const point = Buffer.concat([
    Buffer.from([SEC1_UNCOMPRESSED_PREFIX]),
    publicKey.x.toBuffer(),
    publicKey.y.toBuffer(),
  ]);
  let recipientPublicKey;
  try {
    recipientPublicKey = await suite.kem.deserializePublicKey(toArrayBuffer(point));
  } catch (err) {
    throw new PortalError('The encryption key of the enclave is not valid', { cause: err });
  }
  const sender = await suite.createSenderContext({ recipientPublicKey });
  const ciphertext = await sender.seal(toArrayBuffer(plaintext), toArrayBuffer(REQUEST_AAD));
  const responseKey = await sender.export(toArrayBuffer(RESPONSE_EXPORT_LABEL), RESPONSE_KEY_BYTES);
  return {
    payload: Buffer.concat([Buffer.from(sender.enc), Buffer.from(ciphertext)]),
    openResponse: async response => {
      // The context clears the key that it gets, and a request that was sent twice can have two responses.
      const context = suite.aead.createEncryptionContext(responseKey.slice(0));
      return Buffer.from(
        await context.open(toArrayBuffer(RESPONSE_NONCE), toArrayBuffer(response), toArrayBuffer(RESPONSE_AAD)),
      );
    },
  };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}
