/** The size of an AES block, which PKCS#7 pads to a multiple of. */
const BLOCK_SIZE_IN_BYTES = 16;

/**
 * Removes the PKCS#7 padding of the plaintext of an AES ciphertext.
 * @throws If the padding is missing or invalid, as it most likely is in a plaintext decrypted with the wrong key.
 */
export function removePkcs7Padding(paddedPlaintext: Buffer): Buffer {
  if (paddedPlaintext.length === 0) {
    throw new Error('Missing PKCS#7 padding');
  }
  const paddingLen = paddedPlaintext[paddedPlaintext.length - 1];
  if (paddingLen === 0 || paddingLen > BLOCK_SIZE_IN_BYTES) {
    throw new Error(`Invalid PKCS#7 padding length: ${paddingLen}`);
  }
  for (let i = paddedPlaintext.length - paddingLen; i < paddedPlaintext.length; i++) {
    if (paddedPlaintext[i] !== paddingLen) {
      throw new Error('Invalid PKCS#7 padding');
    }
  }
  return paddedPlaintext.subarray(0, paddedPlaintext.length - paddingLen);
}
