import { BarretenbergSync } from '@aztec-foundation/bb.js';

import { Buffer } from 'buffer';

import { removePkcs7Padding } from '../pkcs7/index.js';

/**
 * AES-256-CBC decryption.
 */
export class Aes256 {
  /**
   * Decrypt a buffer using AES-256-CBC.
   * @throws If the decrypted buffer has invalid PKCS#7 padding.
   */
  public async decryptBufferCBC(data: Uint8Array, iv: Uint8Array, key: Uint8Array): Promise<Buffer> {
    await BarretenbergSync.initSingleton();
    const api = BarretenbergSync.getSingleton();
    const response = api.aes256Decrypt({
      ciphertext: data,
      iv,
      key,
      length: data.length,
    });
    return removePkcs7Padding(Buffer.from(response.plaintext));
  }
}
