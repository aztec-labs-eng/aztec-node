import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { z } from 'zod';

import {
  type RelayDeployment,
  computeLedgerMessageLeaf,
  computeRelayDomain,
  computeRelayRequestId,
} from './commitments.js';
import { type RelayCore, relayCoreFromFields, relayCoreToFields } from './core.js';
import { RelayCodecError } from './errors.js';
import type { ExecutionPayload } from './payload.js';
import { decodeRequestPayload } from './payload_stream.js';
import { parseRecordJson, relayDeploymentSchema } from './record_json.js';
import type { SettlementItem } from './settlement.js';
import { type OutboxWitness, assertWitness } from './witness.js';

/**
 * What an app or a wallet keeps of a request. It is enough to settle the request and to get its refund, or to make the
 * same call with another request, after the nodes have dropped the transaction. None of it is secret.
 */
export type RelayRequestRecord = {
  deployment: RelayDeployment;
  core: RelayCore;
  /**
   * The transaction that includes the request. If another one replaces it, such as one with a higher fee, this has to
   * change too.
   */
  txHash: TxHash;
  /**
   * The payload as it is in the transaction, which is empty for a request that only rewards a fast proof. Undefined if it
   * is not known. It is only needed to make the call with another request.
   */
  payloadFields?: Fr[];
  /** An L1 block from before the transaction, from which to look for the events of the request. */
  fromBlock?: bigint;
};

/** What is known of a request before its transaction is proven. Save it as a record, which then has no hash. */
export type RelayRequestDraft = Omit<RelayRequestRecord, 'txHash'>;

const RECORD_VERSION = 1;

const recordSchema: ZodFor<RelayRequestDraft & { txHash?: TxHash; version: number }> = z.object({
  version: z.literal(RECORD_VERSION),
  deployment: relayDeploymentSchema,
  core: z.array(schemas.Fr).transform(relayCoreFromFields),
  txHash: optional(TxHash.schema),
  payloadFields: optional(z.array(schemas.Fr)),
  fromBlock: optional(schemas.BigInt),
});

/**
 * Makes the record of a request, from what a builder returned or from what the L2 transaction has. Save it before sending
 * the transaction: its hash is known once it is proven.
 */
export function createRelayRequestRecord(
  deployment: RelayDeployment,
  { core, payloadFields, fromBlock }: Pick<RelayRequestRecord, 'core' | 'payloadFields' | 'fromBlock'>,
  txHash: TxHash,
): RelayRequestRecord {
  const record = { deployment, core, txHash, payloadFields, fromBlock };
  assertRecord(record);
  return record;
}

/** Serializes a record as JSON. The one of a draft has no hash. */
export function serializeRelayRequestRecord({
  deployment: { l1ChainId, rollupVersion, ledger, vault },
  core,
  txHash,
  payloadFields,
  fromBlock,
}: RelayRequestDraft & { txHash?: TxHash }): string {
  return jsonStringify({
    version: RECORD_VERSION,
    deployment: { l1ChainId, rollupVersion, ledger, vault },
    core: relayCoreToFields(core),
    txHash,
    payloadFields,
    fromBlock,
  });
}

/** Reads a record from JSON, rejecting one that is damaged, that this version does not know, or that has no hash. */
export function parseRelayRequestRecord(json: string): RelayRequestRecord {
  const { txHash, ...draft } = parseRelayRequestDraft(json);
  if (!txHash) {
    throw new RelayCodecError('invalid_record', 'The record of a request does not have the hash of its transaction');
  }
  return { ...draft, txHash };
}

/** Reads from JSON a record whose transaction may not have been sent. */
export function parseRelayRequestDraft(json: string): RelayRequestDraft & { txHash?: TxHash } {
  const { version: _version, ...record } = parseRecordJson(json, recordSchema, 'a request', RECORD_VERSION);
  assertRecord(record);
  return record;
}

/** Returns the ID of the request of a record. */
export function getRecordId({ core, deployment }: RelayRequestDraft): Fr {
  return computeRelayRequestId(core, deployment);
}

/**
 * Returns the message by which the ledger sent the request to the vault. Its witness is what the settlement needs, and
 * `getL2ToL1MembershipWitness` of a node takes both values. It only needs the effects of the transaction, which nodes keep.
 */
export function getSettlementMessage(record: RelayRequestRecord): { txHash: TxHash; messageHash: Fr } {
  return {
    txHash: record.txHash,
    messageHash: computeLedgerMessageLeaf(getRecordId(record), record.deployment),
  };
}

/** Builds what the vault takes to settle the request of a record, given the witness of its settlement message. */
export function buildSettlementItem(record: RelayRequestRecord, witness: OutboxWitness): SettlementItem {
  assertWitness(witness);
  return { id: getRecordId(record), core: record.core, witness };
}

/** Reads the payload of a record. Returns undefined for a request that only rewards a fast proof. */
export function getRecordPayload({ core, payloadFields }: RelayRequestDraft): ExecutionPayload | undefined {
  if (payloadFields === undefined) {
    throw new RelayCodecError('missing_payload', 'The record does not have the payload of the request');
  }
  return decodeRequestPayload(core, payloadFields);
}

function assertRecord(record: RelayRequestDraft): void {
  computeRelayDomain(record.deployment);
  if (record.payloadFields !== undefined) {
    getRecordPayload(record);
  }
}
