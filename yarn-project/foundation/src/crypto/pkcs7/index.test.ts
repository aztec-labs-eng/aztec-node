import { Buffer } from 'buffer';

import { removePkcs7Padding } from './index.js';

describe('pkcs7', () => {
  const block = (...lastBytes: number[]) =>
    Buffer.concat([Buffer.alloc(16 - lastBytes.length, 0xaa), Buffer.from(lastBytes)]);

  it('removes a single byte of padding', () => {
    expect(removePkcs7Padding(block(1))).toEqual(Buffer.alloc(15, 0xaa));
  });

  it('removes a full block of padding', () => {
    expect(removePkcs7Padding(Buffer.concat([block(), Buffer.alloc(16, 16)]))).toEqual(block());
  });

  it('throws on an empty plaintext', () => {
    expect(() => removePkcs7Padding(Buffer.alloc(0))).toThrow('Missing PKCS#7 padding');
  });

  it('throws on a padding length of 0', () => {
    expect(() => removePkcs7Padding(block(0))).toThrow('Invalid PKCS#7 padding length: 0');
  });

  it('throws on a padding length larger than a block', () => {
    expect(() => removePkcs7Padding(Buffer.alloc(32, 17))).toThrow('Invalid PKCS#7 padding length: 17');
  });

  it('throws when padding bytes are inconsistent', () => {
    expect(() => removePkcs7Padding(block(1, 4, 4, 4))).toThrow('Invalid PKCS#7 padding');
  });
});
