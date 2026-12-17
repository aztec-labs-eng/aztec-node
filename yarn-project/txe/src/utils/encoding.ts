import { type ContractArtifact, ContractArtifactSchema } from '@aztec-labs/stdlib/abi';
import { type ContractInstanceWithAddress, ContractInstanceWithAddressSchema } from '@aztec-labs/stdlib/contract';
import { z } from 'zod';

export type ForeignCallSingle = string;

export type ForeignCallArray = string[];

export type ForeignCallArgs = (ForeignCallSingle | ForeignCallArray | ContractArtifact | ContractInstanceWithAddress)[];

export type ForeignCallResult = {
  values: (ForeignCallSingle | ForeignCallArray)[];
};

export const ForeignCallSingleSchema = z.string();

/**
 * Bound for the arrays in a foreign call from the Noir test runner. Noir puts no limit on them; this is far above any
 * real call and only makes an oversized array fail on its length before its entries are parsed.
 */
const MAX_FOREIGN_CALL_ARRAY_LEN = 2 ** 20;

export const ForeignCallArraySchema = z.array(z.string()).max(MAX_FOREIGN_CALL_ARRAY_LEN);

export const ForeignCallArgsSchema = z
  .array(
    z.union([
      ForeignCallSingleSchema,
      ForeignCallArraySchema,
      ContractArtifactSchema,
      ContractInstanceWithAddressSchema,
    ]),
  )
  .max(MAX_FOREIGN_CALL_ARRAY_LEN);

export const ForeignCallResultSchema = z.object({
  values: z.array(z.union([ForeignCallSingleSchema, ForeignCallArraySchema])).max(MAX_FOREIGN_CALL_ARRAY_LEN),
});
