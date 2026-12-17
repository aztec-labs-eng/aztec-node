/**
 * Decompresses gzipped data without relying on Node.js.
 *
 * Fails if the data is not a complete gzip stream.
 */
export async function gunzipWithoutNode(data: Uint8Array): Promise<Uint8Array> {
  // A `Uint8Array` can be a view of a `SharedArrayBuffer`, which Firefox and WebKit refuse as a response body, so the
  // data is copied into a plain `ArrayBuffer` first.
  const unshared = new Uint8Array(data);
  const decompressed = new Response(unshared).body!.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(decompressed).arrayBuffer());
}
