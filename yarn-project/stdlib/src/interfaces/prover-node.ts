import { type CheckpointNumber, CheckpointNumberSchema, type EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createSafeJsonRpcClient, defaultFetch } from '@aztec-labs/foundation/json-rpc/client';
import { z } from 'zod';

import { type ApiSchemaFor, optional, schemas } from '../schemas/index.js';
import { type ComponentsVersions, getVersioningResponseHandler } from '../versioning/index.js';

const EpochProvingJobState = [
  'initialized',
  'awaiting-checkpoints',
  'awaiting-root',
  'awaiting-predecessor',
  'publishing-proof',
  'completed',
  'superseded',
  'failed',
  'stopped',
  'cancelled',
  'timed-out',
] as const;

export type EpochProvingJobState = (typeof EpochProvingJobState)[number];

export const EpochProvingJobTerminalState: EpochProvingJobState[] = [
  'completed',
  'superseded',
  'failed',
  'stopped',
  'cancelled',
  'timed-out',
] as const;

export type EpochProvingJobTerminalState = (typeof EpochProvingJobTerminalState)[number];

const EpochProvingJobKind = ['full', 'partial'] as const;

/** Whether a job proves a whole epoch, or its checkpoints up to one of them. */
export type EpochProvingJobKind = (typeof EpochProvingJobKind)[number];

/**
 * A job of a prover node, which proves some checkpoints of an epoch. Servers of earlier versions only send the ID, the
 * status and the epoch.
 */
export type EpochProvingJob = {
  uuid: string;
  status: EpochProvingJobState;
  epochNumber: number;
  kind?: EpochProvingJobKind;
  /** First checkpoint that the job proves. Only set if the job knows its exact range, like the two fields below. */
  fromCheckpoint?: CheckpointNumber;
  /** Last checkpoint that the job proves. */
  toCheckpoint?: CheckpointNumber;
  /** Root of the archive after the last checkpoint, which tells apart checkpoints with the same number. */
  endArchiveRoot?: Fr;
  /**
   * Whether the job is only worth its cost while somebody pays for it, so it can stop or send nothing at any time. All
   * other jobs are mandatory, and nothing about these ones affects them.
   */
  isDiscretionary?: boolean;
};

/** Returns whether a job is over, with or without a proof. */
export function isEpochProvingJobOver(job: Pick<EpochProvingJob, 'status'>): boolean {
  return EpochProvingJobTerminalState.includes(job.status);
}

/** Something that happened to a job. Each job is created once, and ends once. */
export type EpochProvingJobEvent = {
  /** `updated` is for any change of the status that does not end the job. */
  readonly type: 'created' | 'updated' | 'ended';
  /** The job right after it. The range of a job never changes. */
  readonly job: Readonly<EpochProvingJob>;
  /** ID of the job that this new one takes the place of, since the checkpoints in its slots changed. */
  readonly replaces?: string;
};

/** Where to follow the jobs of a prover node from the same process. */
export interface EpochProvingJobSource {
  /**
   * Returns the jobs as they are now, and calls the listener with everything that happens to them afterwards, in order.
   * The prover never waits for the listener, nor sees its errors. The listener runs in the same thread, so it must do
   * any long work apart.
   */
  watchJobs(listener: (event: EpochProvingJobEvent) => void | Promise<void>): {
    jobs: EpochProvingJob[];
    stop: () => void;
  };
}

/** What one transaction with a proof can cost at most. */
export type ProofSubmissionCost = {
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  /** Whether the transaction also records the proof in the relay vault. */
  readonly recordsProof: boolean;
  /** Set if the transaction goes to the public pool once it is approved. It can land from then on, until it is cancelled. */
  readonly isPublic?: boolean;
  /**
   * What the checkpoint proposal in front of the proof changes the price of the fee asset by, in hundredths of a percent.
   * Unset if the proof does not go behind one.
   */
  readonly feeAssetPriceModifier?: bigint;
};

/** On what terms a transaction with a discretionary proof can be signed. */
export type ProofCostApproval =
  | {
      /**
       * How many checkpoints, at least one, the proof has to add to the proven ones for it to pay. Others can prove some
       * of them first, so the transaction has to fail if it is mined when the proof adds fewer.
       */
      readonly minimumNew: number;
    }
  | {
      /**
       * The proof does not pay by itself, and may do so with exits after it. It can only go in a private bundle with them
       * and with a check that they paid, and never in any other way.
       */
      readonly needsExits: true;
    };

/** The most that a nonce of the prover can still cost. */
export type NonceSpend = { readonly sender: EthAddress; readonly nonce: number; readonly maxSpend: bigint };

/** What some transactions of the prover can cost. It counts in a limit until this is disposed. */
export interface HeldProofSpend extends Disposable {
  /**
   * Saves it, so that it counts until L1 uses each nonce, also after this is disposed and after a restart. Has to end
   * before anybody else can have the transactions, which must not go out if it fails.
   */
  commit(): Promise<void>;
}

/** Limits what the proofs of part of an epoch can cost at once, together with whatever else counts in the limit. */
export interface ProofSpendLimit {
  /**
   * Counts the most that some transactions can cost, before they are signed. Those with the same account and nonce count
   * once, at the highest, so what adds nothing to what L1 can still mine always fits.
   * @returns Why they cannot be signed now, if they cannot. Rejects if that is not known.
   */
  holdProofs(spends: NonceSpend[]): Promise<HeldProofSpend | { problem: string }>;

  /** Counts transactions that can already be out, whether or not they fit. */
  adoptProofs(spends: NonceSpend[]): Promise<void>;
}

/**
 * Stage of checking whether a discretionary proof pays:
 * - `quote`: snapshot check while choosing a route or preparing a plan; reserves no income and writes no selection.
 * - `commit`: fresh check right before signing a known attempt; persists newly relied-on tips.
 * - `revalidate`: fresh check of the same committed attempt right before dispatch; persists newly relied-on tips.
 */
export type ProofCostApprovalContext = {
  /** Aborted if the caller stops waiting or abandons the attempt. */
  readonly signal?: AbortSignal;
} & (
  | { readonly phase: 'quote'; readonly minimumNew?: number }
  | {
      readonly phase: 'commit' | 'revalidate';
      readonly attemptId: string;
      /** Encoded minimum new checkpoints on this transaction. */
      readonly minimumNew: number;
      /** Identity of the plan whose guarded calls and signed exits are committed together. */
      readonly guardedPlan?: object;
    }
);

/** A proof from the start of an epoch to one of its checkpoints, wanted only while it pays. */
export type DiscretionaryProofRequest = {
  readonly epochNumber: EpochNumber;
  readonly toCheckpoint: CheckpointNumber;
  /** Root of the archive after the last checkpoint. The proof is given up if an L1 reorg changes the checkpoint. */
  readonly endArchiveRoot: Fr;
  /**
   * Called to quote route/plan terms and before each signature and dispatch of a transaction with the proof: the first
   * one, its replacements, and any other after it. Nothing is signed unless a commit returns an approval within a few
   * seconds, whose minimum the transaction has. If it does not, it is called again later, until the proof is sent or
   * released.
   */
  readonly approveCost: (
    cost: ProofSubmissionCost,
    context: ProofCostApprovalContext,
  ) => Promise<ProofCostApproval | undefined>;
  /**
   * Releases the reservation for an attempt that cannot land, without disturbing earlier attempts.
   */
  readonly onNotSent?: (attemptId: string) => void;
};

/** Why a prover node does not start a discretionary proof. */
export type DiscretionaryProofRefusal =
  /** It is not running, does not send proofs, or has too much to do. */
  | 'unavailable'
  /** It does not have all the checkpoints, or cannot prove them. */
  | 'checkpoints-not-ready'
  /** Another job proves the same checkpoints, and maybe more. */
  | 'covered'
  /** It already has a discretionary proof of the same checkpoints. */
  | 'busy';

/** Where to ask a prover node in the same process for proofs that it does not have to make. */
export interface DiscretionaryProofSource {
  /**
   * Returns the ID of the new job, which stops once released. If it already sent the proof by then, it cancels the
   * transaction. The jobs that the prover has to do go first, for proving and for sending.
   */
  requestDiscretionaryProof(
    request: DiscretionaryProofRequest,
  ): Promise<{ jobId: string; release: () => void } | { refusal: DiscretionaryProofRefusal }>;

  /**
   * Returns what sending a discretionary proof would cost now, from the last proof that the node sent, or from its
   * default figure before the first one. Returns undefined if it could not send one now, which happens if no
   * publisher account is left for the proofs that it has to send.
   */
  estimateDiscretionaryProofCost(): Promise<ProofSubmissionCost | undefined>;

  /**
   * Returns whether the prover can send proofs that need exits: something prepares the exits, a builder takes such bundles,
   * and L1 never had part of one without the rest since the operator last allowed them. It can still not send one now.
   */
  canNeedExits(): boolean;
}

/**
 * How a proof that L1 accepted got to the relay vault, which pays the latency tips:
 * - `forwarded`: its transaction told the vault about it. That does not mean that it wins any tip.
 * - `failed`: its transaction tried to, and the vault did not record it.
 * - `bypassed`: it was sent somewhere else, such as to the rollup.
 */
export type ProofRecordingStatus = (typeof ProofRecordingStatuses)[number];

export const ProofRecordingStatuses = ['forwarded', 'failed', 'bypassed'] as const;

/**
 * What the prover sends an L1 transaction for: a proof that it has to send whatever that costs, or one that it only sends
 * if somebody approves the cost.
 */
export type ProofTransactionPurpose = (typeof ProofTransactionPurposes)[number];

export const ProofTransactionPurposes = ['discretionary_proof', 'mandatory_proof'] as const;

/** Counts the proofs of a prover that L1 accepted. */
export interface PublishedProofCounter {
  /** Counts one, by whether the vault knows about it. Never throws. */
  countPublished(status: ProofRecordingStatus): void;
}

/** JSON RPC admin interface to a prover node. */
export interface ProverNodeApi {
  /** Returns the jobs that the node has: the ones that run, and some that are over. */
  getJobs(): Promise<EpochProvingJob[]>;

  /**
   * Schedules proving for the given epoch and returns the job id immediately, without waiting for
   * the proof to complete (proving can take far longer than an HTTP request). Poll `getJobs()` to
   * track the returned job's progress. When `minCheckpoint` is provided, rejects until the node
   * has registered at least that checkpoint.
   */
  startProof(epochNumber: number, minCheckpoint?: number): Promise<string>;
}

/** Schemas for prover node API functions. */
export const ProverNodeApiSchema: ApiSchemaFor<ProverNodeApi> = {
  getJobs: z.function({
    input: z.tuple([]),
    output: z.array(
      z.object({
        uuid: z.string(),
        status: z.enum(EpochProvingJobState),
        epochNumber: z.number(),
        kind: optional(z.enum(EpochProvingJobKind)),
        fromCheckpoint: optional(CheckpointNumberSchema),
        toCheckpoint: optional(CheckpointNumberSchema),
        endArchiveRoot: optional(schemas.Fr),
        isDiscretionary: optional(z.boolean()),
      }),
    ),
  }),

  startProof: z.function({
    input: z.tuple([
      schemas.Integer,
      optional(schemas.Integer.refine(n => n >= 0, 'minCheckpoint must be a non-negative integer')),
    ]),
    output: z.string(),
  }),
};

export function createProverNodeAdminClient(
  url: string,
  versions: Partial<ComponentsVersions> = {},
  fetch = defaultFetch,
  apiKey?: string,
): ProverNodeApi {
  return createSafeJsonRpcClient<ProverNodeApi>(url, ProverNodeApiSchema, {
    namespaceMethods: 'prover',
    fetch,
    onResponse: getVersioningResponseHandler(versions),
    ...(apiKey ? { extraHeaders: { 'x-api-key': apiKey } } : {}),
  });
}
