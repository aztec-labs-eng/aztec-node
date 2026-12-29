import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type ZodFor, schemas } from '@aztec-labs/foundation/schemas';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';
import type { Hex } from 'viem';
import { z } from 'zod';

import { type RelayDeployment, type RelayWithdrawal, computeRelayDomain } from './commitments.js';
import { parseRecordJson, relayDeploymentSchema } from './record_json.js';
import { assertWithdrawal, encodeFinalizeWithdrawal } from './withdrawal.js';
import { type OutboxWitness, assertWitness } from './witness.js';

/**
 * What an app or a wallet keeps of a withdrawal from the ledger, to finalize it on L1 at any later time. None of it is
 * secret.
 */
export type RelayWithdrawalRecord = {
  /** Where the withdrawal was made. A later deployment of the same rollup cannot pay it. */
  deployment: RelayDeployment;
  withdrawal: RelayWithdrawal;
  /**
   * The transaction that includes the withdrawal. If another one replaces it, such as one with a higher fee, this has to
   * change too.
   */
  txHash: TxHash;
};

const RECORD_VERSION = 1;

const recordSchema: ZodFor<RelayWithdrawalRecord & { version: number }> = z.object({
  version: z.literal(RECORD_VERSION),
  deployment: relayDeploymentSchema,
  withdrawal: z.object({
    app: AztecAddress.schema,
    salt: schemas.Fr,
    amount: z
      .string()
      .regex(/^\d+$/, 'The amount has to be a decimal string')
      .transform(amount => BigInt(amount)),
    recipient: schemas.EthAddress,
  }),
  // The schema of the class ignores what comes after 32 bytes.
  txHash: z
    .string()
    .regex(/^0x[0-9a-f]{64}$/i, 'The transaction hash has to have 32 bytes')
    .transform(hash => TxHash.fromString(hash)),
});

/** Makes the record of a withdrawal. Save it before sending the transaction: its hash is known once it is proven. */
export function createRelayWithdrawalRecord(
  deployment: RelayDeployment,
  withdrawal: RelayWithdrawal,
  txHash: TxHash,
): RelayWithdrawalRecord {
  const record = { deployment, withdrawal, txHash };
  assertRecord(record);
  return record;
}

/** Serializes a record as JSON, with the amount as a decimal string. */
export function serializeRelayWithdrawalRecord({
  deployment: { l1ChainId, rollupVersion, ledger, vault },
  withdrawal: { app, salt, amount, recipient },
  txHash,
}: RelayWithdrawalRecord): string {
  return jsonStringify({
    version: RECORD_VERSION,
    deployment: { l1ChainId, rollupVersion, ledger, vault },
    withdrawal: { app, salt, amount: amount.toString(), recipient },
    txHash,
  });
}

/** Reads a record from JSON, rejecting one that is damaged or that this version does not know. */
export function parseRelayWithdrawalRecord(json: string): RelayWithdrawalRecord {
  const { version: _version, ...record } = parseRecordJson(json, recordSchema, 'a withdrawal', RECORD_VERSION);
  assertRecord(record);
  return record;
}

/** An L1 call for any account to sign and send. */
export type UnsignedL1Call = {
  chainId: number;
  to: Hex;
  data: Hex;
  value: bigint;
};

/** Builds the call that pays a withdrawal to its recipient. Whoever sends it pays its gas, and can be anyone. */
export function buildFinalizationCall(
  { deployment, withdrawal }: Pick<RelayWithdrawalRecord, 'deployment' | 'withdrawal'>,
  witness: OutboxWitness,
): UnsignedL1Call {
  assertWitness(witness);
  return {
    chainId: deployment.l1ChainId,
    to: deployment.vault.toString(),
    data: encodeFinalizeWithdrawal(withdrawal, [witness]),
    value: 0n,
  };
}

function assertRecord({ deployment, withdrawal }: RelayWithdrawalRecord): void {
  computeRelayDomain(deployment);
  assertWithdrawal(withdrawal, deployment);
}
