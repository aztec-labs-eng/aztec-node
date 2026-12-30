# KV Store

The Aztec KV store is an implementation of a durable key-value database with a pluggable backend.

This package exports a number of primitive data structures that can be used to build domain-specific databases in each node component (e.g. a PXE database or an Archiver database). The data structures supported:

- singleton - holds a single value. Great for when a value needs to be stored but it's not a collection (e.g. the latest block header or the length of an array)
- array - works like a normal in-memory JS array. It can't contain holes and it can be used as a stack (push-pop mechanics).
- map - a collection of key-value pairs
- multi-map - just like a map but each key holds multiple values. Can be used for indexing into other data structures

## Backend selection

The backend is selected at import time, you import `createStore` (and friends) from the entrypoint you want:

- `@aztec-labs/kv-store/lmdb-v2`: server / Node. The current default for node components.
- `@aztec-labs/kv-store/lmdb`: the legacy LMDB backend, backed by [`lmdb-js`](https://github.com/kriszyp/lmdb-js).
- `@aztec-labs/kv-store/sqlite-opfs`: the recommended browser backend, encryption-at-rest capable, backed by SQLite over the Origin Private File System (OPFS).
- `@aztec-labs/kv-store/deprecated/indexeddb`: **deprecated** browser backend, backed by IndexedDB. New browser code must use `@aztec-labs/kv-store/sqlite-opfs`, as this backend is on its way to being fully deprecated.

LMDB v2 maps, multimaps and sets require at least two elements in an array key. Shorter arrays still work as range bounds. To read a legacy one-element key, use its scalar element.

An empty array and an empty byte key share the same encoding and can stop a forward scan. To recover the entry, reopen the collection with a key type that accepts `Uint8Array` and use `new Uint8Array(0)` with `getAsync` (map), `getValuesAsync` (multimap) or `hasAsync` (set). Save any values before calling `delete` with that key.

Scans can decode byte keys as other types, including tuples. Avoid negative zero and embedded control characters in long strings, which the codec can misread.
