import { CHUNK_SIZE_IN_BYTES } from './chunk_size.js';
import { gunzipWithoutNode } from './gunzip_without_node.js';

// A static import of `zlib` cannot be resolved by a bundler targeting a browser, so the builtin is looked up at
// runtime.
const nodeZlib = globalThis.process?.getBuiltinModule?.('zlib');

/**
 * Decompresses gzipped data.
 *
 * Fails if the data is not a complete gzip stream.
 */
export function gunzip(data: Uint8Array): Promise<Uint8Array> {
  // Node also has `DecompressionStream`, but it hands over the data in 16 KiB chunks, each through a web stream.
  // Decompressing a 12-circuit transaction for proving took it about 4.5 times as long as zlib with
  // `CHUNK_SIZE_IN_BYTES`, and 5 to 6 times as long in a process that also runs an Aztec node.
  if (!nodeZlib) {
    return gunzipWithoutNode(data);
  }
  return new Promise((resolve, reject) =>
    nodeZlib.gunzip(data, { chunkSize: CHUNK_SIZE_IN_BYTES }, (err, decompressed) =>
      err ? reject(err) : resolve(decompressed),
    ),
  );
}
