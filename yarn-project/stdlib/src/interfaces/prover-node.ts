import { type CheckpointNumber, CheckpointNumberSchema } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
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
