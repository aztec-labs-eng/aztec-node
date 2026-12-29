import { jsonParseWithSchema } from '@aztec-labs/foundation/json-rpc';
import { type ZodFor, schemas } from '@aztec-labs/foundation/schemas';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { z } from 'zod';

import type { RelayDeployment } from './commitments.js';
import { RelayCodecError } from './errors.js';

/** The deployment in a saved record. */
export const relayDeploymentSchema: ZodFor<RelayDeployment> = z.object({
  l1ChainId: z.number(),
  rollupVersion: z.number(),
  ledger: AztecAddress.schema,
  vault: schemas.EthAddress,
});

/**
 * Reads a saved record from JSON.
 * @param name - What the record is of, for errors.
 * @param version - The version that the schema is for, which is also the last one.
 */
export function parseRecordJson<T>(json: string, schema: ZodFor<T>, name: string, version: number): T {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // The error would quote the file, which could be another one, with secrets.
    throw new RelayCodecError('invalid_record', `Cannot read the record of ${name}: it is not JSON`);
  }
  assertKnownVersion(value, name, version);
  try {
    return jsonParseWithSchema(json, schema);
  } catch (err) {
    throw new RelayCodecError('invalid_record', `Cannot read the record of ${name}: ${err}`);
  }
}

function assertKnownVersion(value: unknown, name: string, lastVersion: number): void {
  const version = typeof value === 'object' && value !== null && 'version' in value ? value.version : undefined;
  if (typeof version === 'number' && version > lastVersion) {
    throw new RelayCodecError(
      'invalid_record',
      `The record of ${name} has version ${version}, and this release only knows up to ${lastVersion}: use a later one`,
    );
  }
}
