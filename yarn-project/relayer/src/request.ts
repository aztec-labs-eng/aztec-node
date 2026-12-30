import { maxBigint } from '@aztec-labs/foundation/bigint';
import {
  type BlockNumber,
  BlockNumberSchema,
  type CheckpointNumber,
  CheckpointNumberSchema,
  type IndexWithinCheckpoint,
  IndexWithinCheckpointSchema,
} from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import {
  type ExecutionPayload,
  RELAY_ERROR_REASONS,
  type RelayCore,
  type RelayErrorReason,
  RelayFlag,
  type RelayTerms,
  hasFlag,
  relayCoreFromFields,
  relayCoreToFields,
} from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { z } from 'zod';

/** Where the L2 chain has a request, and the position of its payment message among the L2-to-L1 messages. */
export type RelayRequestInclusion = {
  blockNumber: BlockNumber;
  blockHash: string;
  /** In seconds. */
  blockTimestamp: bigint;
  checkpointNumber: CheckpointNumber;
  indexWithinCheckpoint: IndexWithinCheckpoint;
  txIndexInBlock: number;
  messageIndexInTx: number;
};

const UNAVAILABLE_PAYLOAD_REASONS = ['not-seen', 'invalid', 'unsupported', 'closed', 'dropped'] as const;

/**
 * Why a request has no payload to execute:
 * - `not-seen`: its block is final, and the full transaction never reached this node.
 * - `invalid`: what its transaction carries is not a payload, or not the one that the request commits to.
 * - `unsupported`: no handler of this version accepts it.
 * - `closed`: nobody can execute it any more, because its deadline passed or because it was reported.
 * - `dropped`: the store was full.
 */
export type UnavailablePayloadReason = (typeof UNAVAILABLE_PAYLOAD_REASONS)[number];

/** A payload that is not in the store, at least for now. */
export type MissingPayload =
  /** The request only rewards a fast proof. */
  | { status: 'none' }
  /** The full transaction can still arrive. */
  | { status: 'awaiting' }
  /** There is nothing to execute, and only another transaction with the same request can change it. */
  | { status: 'unavailable'; reason: UnavailablePayloadReason; detail?: RelayErrorReason };

/** Whether the store has the payload of a request. */
export type PayloadState = MissingPayload | { status: 'available'; /** In bytes. */ size: number };

/** A relay request of the L2 chain, with what it takes to settle it. Its payload is read apart. */
export type RelayRequest = {
  id: Fr;
  core: RelayCore;
  /** Hash of the message by which the ledger sends the ID to the vault. */
  messageHash: Fr;
  /** Last transaction that included the request. Message references without a transaction are to messages of this one. */
  txHash: TxHash;
  /** Unset if the block was pruned and no other has included the request since. */
  inclusion?: RelayRequestInclusion;
  /** Time of the L2 block that the transaction was built on, in seconds. Unknown until the full transaction is seen. */
  anchorTimestamp?: bigint;
  payload: PayloadState;
  /** Whether the relayer may have signed an execution of it. Then nobody drops it, nor its payload. */
  attempted: boolean;
  /**
   * Whether its latency tip justified a proof that the prover did not have to make. Then nobody drops it, until a final
   * L1 block says that the operator did not win it. Says nothing about its execution, which others can still do.
   */
  isTipSelected: boolean;
  /** The prover of the operator that won its latency tip, as of a final L1 block. */
  tipProver?: EthAddress;
  /** Whether all its deadlines are before the last final L2 block. */
  expired: boolean;
};

/** A request that is in the L2 chain. */
export type IncludedRelayRequest = RelayRequest & { inclusion: RelayRequestInclusion };

/** A request that can be executed, with its payload. */
export type RelayCandidate = { request: IncludedRelayRequest; payload: ExecutionPayload };

/** A request whose transaction is in the mempool, if no block changes what it does. */
export type PendingRelayRequest = Pick<RelayRequest, 'id' | 'core' | 'messageHash' | 'txHash'> & {
  anchorTimestamp: bigint;
  inclusion?: undefined;
};

/** A request that could be executed before a block has it, with its payload. */
export type PendingCandidate = { request: PendingRelayRequest; payload: ExecutionPayload };

/** A request that can be executed, whether or not a block has it. */
export type AnyRelayCandidate = RelayCandidate | PendingCandidate;

/** A transaction can be included in an L2 block up to this long after the block that it was built on. */
const MAX_INCLUSION_DELAY_S = 24n * 3600n;

/** Returns the last time at which an L2 block can include a request with some terms, in seconds. */
export function getLastInclusionTime({
  deadline,
  latencyDeadline,
}: Pick<RelayTerms, 'deadline' | 'latencyDeadline'>): bigint {
  // The ledger compares the deadlines with the block that the transaction was built on.
  return maxBigint(deadline, latencyDeadline) + MAX_INCLUSION_DELAY_S;
}

/** Returns whether a request needs the proof of the block that includes it, whatever else it needs. */
export function needsProofOfOwnBlock({ flags, messages }: ExecutionPayload): boolean {
  return hasFlag(flags, RelayFlag.REQUIRE_PROVEN) || messages.some(({ txHash }) => txHash === undefined);
}

/** Whether the relayer may have executed a request. Its mark in the store stays if the transaction fails. */
export function mayBeExecutedByRelayer({ core, attempted }: Pick<RelayRequest, 'core' | 'attempted'>): boolean {
  return attempted && !core.payloadHash.isZero();
}

/** Whether the operator spent something, or may have, for what a request pays, so that it cannot be dropped. */
export function isProtected({ attempted, isTipSelected }: Pick<RelayRequest, 'attempted' | 'isTipSelected'>): boolean {
  return attempted || isTipSelected;
}

/** Returns whether the L2 chain has the request. */
export function isIncluded(request: RelayRequest | PendingRelayRequest): request is IncludedRelayRequest {
  return request.inclusion !== undefined;
}

/** Returns what identifies the transaction and the block that include a request, if there is a block. */
export function getInclusionKey({
  txHash,
  inclusion,
}: {
  txHash: TxHash;
  inclusion?: Pick<RelayRequestInclusion, 'blockHash'>;
}): string {
  return `${txHash}:${inclusion?.blockHash ?? 'pending'}`;
}

/**
 * Reads an executable request from the store if its transaction and block still match an inclusion identity.
 * Returns undefined if the request is absent, unexecutable, or changed.
 */
export async function readCurrentCandidate(
  requests: { getExecutable(id: Fr): Promise<RelayCandidate | undefined> },
  id: Fr,
  inclusionKey: string,
): Promise<RelayCandidate | undefined> {
  const candidate = await requests.getExecutable(id);
  return candidate && getInclusionKey(candidate.request) === inclusionKey ? candidate : undefined;
}

/** Asks the node itself whether the L2 block that includes a request is still in the canonical chain. */
export async function isIncludedInChain(
  { inclusion }: Pick<IncludedRelayRequest, 'inclusion'>,
  blockSource: Pick<L2BlockSource, 'getBlockData'>,
): Promise<boolean> {
  const block = await blockSource.getBlockData({ number: inclusion.blockNumber });
  return block?.blockHash.toString() === inclusion.blockHash;
}

/**
 * Checks that a marked request still has an available payload for the expected inclusion identity, and if included in
 * L2, that its L2 block is still in the canonical chain.
 */
export async function isMarkedRequestExecutable(
  request: RelayRequest | undefined,
  inclusionKey: string,
  blockSource: Pick<L2BlockSource, 'getBlockData'>,
): Promise<boolean> {
  if (!request || request.payload.status !== 'available' || getInclusionKey(request) !== inclusionKey) {
    return false;
  }
  return !isIncluded(request) || (await isIncludedInChain(request, blockSource));
}

type StoredRelayRequest = Omit<RelayRequest, 'id'>;

const payloadStateSchema: ZodFor<PayloadState> = z.discriminatedUnion('status', [
  z.object({ status: z.literal('none') }),
  z.object({ status: z.literal('awaiting') }),
  z.object({
    status: z.literal('unavailable'),
    reason: z.enum(UNAVAILABLE_PAYLOAD_REASONS),
    detail: optional(z.enum(RELAY_ERROR_REASONS)),
  }),
  z.object({ status: z.literal('available'), size: z.number().int().nonnegative() }),
]);

const inclusionSchema: ZodFor<RelayRequestInclusion> = z.object({
  blockNumber: BlockNumberSchema,
  blockHash: z.string(),
  blockTimestamp: schemas.BigInt,
  checkpointNumber: CheckpointNumberSchema,
  indexWithinCheckpoint: IndexWithinCheckpointSchema,
  txIndexInBlock: z.number().int().nonnegative(),
  messageIndexInTx: z.number().int().nonnegative(),
});

/** Reads a request, except for its ID, from what {@link toStoredRequest} returns. */
export const StoredRelayRequestSchema: ZodFor<StoredRelayRequest> = z
  .object({
    core: z.array(schemas.Fr).transform(relayCoreFromFields),
    messageHash: schemas.Fr,
    txHash: TxHash.schema,
    inclusion: optional(inclusionSchema),
    anchorTimestamp: optional(schemas.BigInt),
    payload: payloadStateSchema,
    attempted: z.boolean(),
    isTipSelected: optional(z.boolean()),
    tipProver: optional(schemas.EthAddress),
    expired: z.boolean(),
  })
  // Earlier versions kept all the tips with a prover, and do not say which ones justified a proof.
  .transform(request => ({ ...request, isTipSelected: request.isTipSelected ?? request.tipProver !== undefined }));

/** Converts a request to what is serialized under its ID. Its fields always have the same order. */
export function toStoredRequest(request: RelayRequest) {
  const { core, messageHash, txHash, inclusion, anchorTimestamp, payload, attempted, expired } = request;
  const { isTipSelected, tipProver } = request;
  return {
    core: relayCoreToFields(core),
    messageHash,
    txHash,
    inclusion,
    anchorTimestamp,
    payload,
    attempted,
    isTipSelected,
    tipProver,
    expired,
  };
}
