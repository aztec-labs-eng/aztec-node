import { Buffer } from 'buffer';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { CHUNK_SIZE_IN_BYTES } from './chunk_size.js';
import { gunzipWithoutNode } from './gunzip_without_node.js';
import { gunzip } from './index.js';

describe.each([
  ['gunzip', gunzip],
  ['gunzipWithoutNode', gunzipWithoutNode],
])('%s', (_name, decompress) => {
  it.each([0, 1, CHUNK_SIZE_IN_BYTES - 1, CHUNK_SIZE_IN_BYTES, CHUNK_SIZE_IN_BYTES + 1, 5 * CHUNK_SIZE_IN_BYTES])(
    'decompresses to %i bytes',
    async size => {
      const data = randomBytes(size);
      expect(data.equals(await decompress(gzipSync(data)))).toBe(true);
    },
  );

  it('decompresses data much larger than its compressed form', async () => {
    const data = Buffer.alloc(20 * CHUNK_SIZE_IN_BYTES, 'kernel');
    expect(data.equals(await decompress(gzipSync(data)))).toBe(true);
  });

  it('decompresses a view into a larger buffer', async () => {
    const data = randomBytes(100);
    const compressed = gzipSync(data);
    const offset = 10;
    const larger = Buffer.concat([randomBytes(offset), compressed, randomBytes(10)]);
    expect(data.equals(await decompress(larger.subarray(offset, offset + compressed.length)))).toBe(true);
  });

  it('decompresses several inputs at once', async () => {
    const inputs = [100, CHUNK_SIZE_IN_BYTES, 3 * CHUNK_SIZE_IN_BYTES].map(size => randomBytes(size));
    const outputs = await Promise.all(inputs.map(data => decompress(gzipSync(data))));
    expect(outputs.map((output, i) => inputs[i].equals(output))).toEqual([true, true, true]);
  });

  it('fails on empty data', async () => {
    await expect(decompress(new Uint8Array())).rejects.toMatchObject({ code: 'Z_BUF_ERROR' });
  });

  it('fails on data that is not gzipped', async () => {
    await expect(decompress(Buffer.from('not gzipped'))).rejects.toMatchObject({ code: 'Z_DATA_ERROR' });
  });

  it('fails on truncated data', async () => {
    const compressed = gzipSync(randomBytes(1000));
    await expect(decompress(compressed.subarray(0, -1))).rejects.toMatchObject({ code: 'Z_BUF_ERROR' });
  });

  it('fails on data that does not match its checksum', async () => {
    const compressed = gzipSync(randomBytes(1000));
    // A gzip stream ends with a checksum and a length of four bytes each.
    compressed[compressed.length - 8] ^= 1;
    await expect(decompress(compressed)).rejects.toMatchObject({ code: 'Z_DATA_ERROR' });
  });
});
