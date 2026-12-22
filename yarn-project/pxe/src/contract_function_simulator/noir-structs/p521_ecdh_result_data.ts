import type { FieldChunks } from './field_chunks.js';

/** Wire form of aztec-nr's `P521EcdhResult`. */
export type P521EcdhResultData = {
  sharedSecret: FieldChunks;
  ephPk: FieldChunks;
};
