import { promisify } from 'util';
import { gunzip as gunzipCb, gzip as gzipCb } from 'zlib';

const gzip = promisify(gzipCb);
const gunzip = promisify(gunzipCb);

function hasGzipPrefix(data: Buffer): boolean {
  return data[0] === 0x1f && data[1] === 0x8b;
}

/** Encodes files for stores that infer compression from the first two bytes. */
export async function encodeFile(data: Buffer, compress = false): Promise<Buffer> {
  if (compress) {
    return await gzip(data);
  }
  // Readers always remove one gzip layer for this prefix. Level 0 adds that layer without compressing the payload.
  return hasGzipPrefix(data) ? await gzip(data, { level: 0 }) : data;
}

/** Removes exactly one gzip layer, even when the original payload is itself a gzip stream. */
export async function decodeFile(data: Buffer): Promise<Buffer> {
  return hasGzipPrefix(data) ? await gunzip(data) : data;
}
