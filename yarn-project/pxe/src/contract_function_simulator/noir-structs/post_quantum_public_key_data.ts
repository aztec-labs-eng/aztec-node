import type { FieldChunks } from './field_chunks.js';

/** Wire form of aztec-nr's `PostQuantumPublicKey`. */
export type PostQuantumPublicKeyData = {
  kemPublicKey: FieldChunks;
  p521PublicKey: FieldChunks;
};
