import { Buffer } from 'buffer';
import { MAXIMUM_KEY, fromBufferKey, toBufferKey } from 'ordered-binary';

import type { Key } from '../interfaces/common.js';

export function keyCmp(a: [Uint8Array, Uint8Array[] | null], b: [Uint8Array, Uint8Array[] | null]): -1 | 0 | 1 {
  return Buffer.compare(a[0], b[0]);
}

export function singleKeyCmp(a: [Uint8Array, Uint8Array[] | null], b: Uint8Array): -1 | 0 | 1 {
  return Buffer.compare(a[0], b);
}

export function minKey(prefix: string) {
  return toBufferKey([prefix]);
}

export function maxKey(prefix: string) {
  return toBufferKey([prefix, MAXIMUM_KEY]);
}

/** Rejects array prefixes used as complete keys. */
export function validateKey(key: Key): void {
  if (Array.isArray(key) && key.length < 2) {
    throw new RangeError('LMDB v2 array keys must have at least two elements');
  }
}

export function serializeKey(prefix: string, key: Key): Buffer {
  validateKey(key);
  return serializeKeyPrefix(prefix, key);
}

/** Encodes a range bound, which may be a prefix of a complete key. */
export function serializeKeyPrefix(prefix: string, key: Key): Buffer {
  return toBufferKey([prefix, key]);
}

export function deserializeKey<K extends Key>(prefix: string, key: Uint8Array): K | false {
  const buf = Buffer.from(key);
  const parsed = fromBufferKey(buf);
  if (!Array.isArray(parsed) || parsed[0] !== prefix) {
    return false;
  }
  if (parsed.length > 2) {
    const parts = parsed.slice(1);
    // Raw binary scalar keys can also decode to multiple fields. Tuple components are strings or numbers.
    if (parts.every(part => typeof part === 'string' || typeof part === 'number')) {
      return parts as K;
    }
  }
  return parsed[1] as K;
}
