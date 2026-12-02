/**
 * How much decompressed data zlib returns at a time.
 *
 * Each chunk takes a trip through the thread pool and the event loop, which are slow when the process is busy. At
 * Node's default of 16 KiB, data of several megabytes takes hundreds of trips, which can cost more than
 * decompressing it. Past 1 MiB the gain is small, and zlib allocates a buffer of this size on every call, which a
 * smaller result keeps alive.
 */
export const CHUNK_SIZE_IN_BYTES = 1024 * 1024;
