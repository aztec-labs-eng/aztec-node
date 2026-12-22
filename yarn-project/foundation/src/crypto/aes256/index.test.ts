import { Buffer } from 'buffer';
import { createCipheriv, randomBytes } from 'crypto';

import { Fr } from '../../curves/bn254/field.js';
import { Aes256 } from './index.js';

describe('aes256', () => {
  const encrypt = (data: Buffer, key: Buffer, iv: Buffer, autoPadding = true): Buffer => {
    const cipher = createCipheriv('aes-256-cbc', key, iv);
    cipher.setAutoPadding(autoPadding);
    return Buffer.concat([cipher.update(data), cipher.final()]);
  };

  // The most fields that the plaintext of a message can hold, so that messages of the maximum length are covered.
  const MESSAGE_PLAINTEXT_LEN = 12;

  it.each([0, 15, 16, MESSAGE_PLAINTEXT_LEN * Fr.SIZE_IN_BYTES])(
    'decrypts %i bytes encrypted by node',
    async length => {
      const data = randomBytes(length);
      const key = randomBytes(32);
      const iv = randomBytes(16);

      expect(await new Aes256().decryptBufferCBC(encrypt(data, key, iv), iv, key)).toEqual(data);
    },
  );

  it('throws on invalid padding', async () => {
    const key = randomBytes(32);
    const iv = randomBytes(16);
    const ciphertext = encrypt(Buffer.alloc(16, 0), key, iv, false);

    await expect(new Aes256().decryptBufferCBC(ciphertext, iv, key)).rejects.toThrow(
      'Invalid PKCS#7 padding length: 0',
    );
  });
});
