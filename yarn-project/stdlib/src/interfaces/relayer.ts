import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { schemas as foundationSchemas, zodFor } from '@aztec-labs/foundation/schemas';
import type { Hex } from 'viem';
import { z } from 'zod';

import type { AztecAddress } from '../aztec-address/index.js';
import { type ApiSchemaFor, optional, schemas } from '../schemas/index.js';

/** Earliest stage at which an operator will risk executing a request. Proof requirements still apply. */
export const RELAY_TIMINGS = ['mempool', 'l2-block', 'l1-checkpoint'] as const;

export type RelayTiming = (typeof RELAY_TIMINGS)[number];

export type AppTiming = { app: AztecAddress; timing: RelayTiming };

/** Live execution settings. Each update replaces the supplied fields, including the entire list of overrides. */
export type RelayerTimingConfig = {
  relayerExecutionTiming: RelayTiming;
  relayerExecutionTimingByApp: AppTiming[];
};

export const RelayerStates = [
  /** Not started yet, or stopped with the node. */
  'stopped',
  /** Checking the vault for the first time, or starting its components. */
  'starting',
  /** Hit an error that may go away, and is trying again. */
  'retrying',
  /** Needs the operator: the vault does not fit this node. */
  'misconfigured',
  'running',
  /** Cannot run until the node restarts, because a component did not stop after an error. */
  'failed',
] as const;

/** What a relayer is doing. Only `running` means that it works. */
export type RelayerState = (typeof RelayerStates)[number];

/** Where a relayer has its vault from: the setting of its operator, or the default of the release of the node. */
export const RelayerVaultSources = ['setting', 'default'] as const;

/** The vault that a relayer works with. */
export type RelayerVault = { address: EthAddress; source: (typeof RelayerVaultSources)[number] };

/** Status of the relayer of a node. Has no keys and no RPC URLs. */
export type RelayerStatus = {
  state: RelayerState;
  /** The last error, which may be from before the relayer got to its current state. */
  lastError?: {
    message: string;
    /** When it happened, as a Unix timestamp in milliseconds. */
    timestamp: number;
  };
  /** The contracts that the relayer works with. Set once they have been checked against the node's rollup. */
  deployment?: {
    l1ChainId: number;
    rollupVersion: number;
    ledger: AztecAddress;
    vault: EthAddress;
  };
  /** The vault that the relayer chose, also if it does not fit this node. Earlier versions do not say it. */
  vault?: RelayerVault;
  /** L1 accounts that send the transactions of the relayer. */
  publishers: EthAddress[];
  /** L1 address that receives what the relayer earns. */
  payee: EthAddress;
};

const RelayerStatusSchema = zodFor<RelayerStatus>()(
  z.object({
    state: z.enum(RelayerStates),
    lastError: optional(z.object({ message: z.string(), timestamp: z.number() })),
    deployment: optional(
      z.object({
        l1ChainId: z.number(),
        rollupVersion: z.number(),
        ledger: schemas.AztecAddress,
        vault: schemas.EthAddress,
      }),
    ),
    vault: optional(z.object({ address: schemas.EthAddress, source: z.enum(RelayerVaultSources) })),
    publishers: z.array(schemas.EthAddress),
    payee: schemas.EthAddress,
  }),
);

export const CollectionWaitReasons = [
  /** The relayer has not looked at it yet, such as after a start. */
  'not-checked',
  /** An L2 reorg removed its block, and another one can still include it. */
  'not-in-chain',
  /** A transaction that executes the request may still be mined, or undone. */
  'execution-pending',
  /** Its L2 block is not proven, or the node does not know it yet. */
  'not-proven',
  /** A latency tip that a prover of the operator can win, but the proof is not on L1 or not final. It may win nothing. */
  'tip-undecided',
  /** The node cannot prove its message now, although its L2 block is proven. */
  'no-witness',
  /** The vault does not settle it now, for example until a deadline passes. */
  'refused',
  /** The screening did not accept who else gets paid with it, or has not answered. */
  'screening',
  /** A transaction that settles or collects it may still be mined. */
  'transaction-pending',
  /** Gas costs more than the node pays for any transaction. */
  'gas-price-limit',
  /** No account of the relayer has enough ETH for a transaction. */
  'no-funds',
  /** It is paid or owes nothing, but an L1 reorg can still change that. */
  'not-final',
] as const;

/** Why something that the operator is or may be owed cannot be collected now. */
export type CollectionWaitReason = (typeof CollectionWaitReasons)[number];

/** Number of requests or balances, and the AZTEC of all of them, in its base units. */
export type CollectibleAmount = { count: number; amount: bigint };

/** What waits for the same reason. All amounts are in AZTEC base units. */
export type WaitingAmount = {
  reason: CollectionWaitReason;
  /** Requests or balances. */
  count: number;
  /** What the vault would pay for those of which that is known. */
  amount: bigint;
  /** What others may pay. Not in `amount`, since they may end up paying less, or nothing. */
  estimate: bigint;
  /** Those that are in neither of the two, because nothing is known about what they may pay. */
  unknownCount: number;
};

export const CollectionRunStates = [
  'running',
  /** Nothing of what it started with can be collected any more. */
  'finished',
  /** It gave up on something, which `blockers` explains. */
  'incomplete',
  /** The relayer stopped before the end. What it sent before that still counts, and it does not go on by itself. */
  'interrupted',
] as const;

export const CollectionTransactionStates = ['pending', 'missed', 'included', 'reverted', 'replaced'] as const;

/** A collection that the operator asked for. */
export type CollectionRun = {
  state: (typeof CollectionRunStates)[number];
  /** As Unix timestamps in milliseconds. */
  startedAt: number;
  endedAt?: number;
  /** Requests that could be settled when it started, and those of them that still can. Unset until it knows them. */
  requests?: { found: number; left: number };
  /** Those that it sent. One that is `included` can still be undone by an L1 reorg until it is `isFinal`. */
  transactions: {
    hash: Hex;
    action: 'settle' | 'collect';
    state: (typeof CollectionTransactionStates)[number];
    isFinal: boolean;
  }[];
  /** What keeps it from going on, or kept it from collecting the rest. */
  blockers: string[];
};

/**
 * What the relay vault owes to the operator, as far as the relayer knows. It only knows about the requests in its data
 * directory, so one with a new directory cannot tell if something is owed from before.
 */
export type PendingCollection = {
  /**
   * `done` if nothing is owed or may be owed for what the relayer tracks, and no L1 reorg can change that. It does not
   * track the latency tips that it gave up because its store was full, unless it asked for a proof for them. `unknown` if
   * the relayer could not find out, which is never the same as `done`.
   */
  completion: 'done' | 'pending' | 'unknown';
  /** Whether the rest is up to date and has everything that the relayer tracks. If not, `problems` says why. */
  isComplete: boolean;
  problems: string[];
  /** L1 block that the amounts are from, and when it was read, as a Unix timestamp in milliseconds. */
  l1Block?: { number: bigint; hash: Hex; readAt: number };
  /** What `collectPending` can get now. Unset if it is not known. */
  collectible?: {
    /** What the vault already has for the operator. */
    balances: CollectibleAmount;
    /** What it would pay for the requests that can be settled now. Some of it then becomes a balance to collect. */
    settlements: CollectibleAmount;
    /** The sum of both, in AZTEC base units. */
    amount: bigint;
    /** What that is worth, in wei, at the price of the rollup. */
    value: bigint;
    /** About what the gas to get it costs now, in wei. Can be more than the value. */
    gasCost: bigint;
  };
  /** What cannot be collected now, by reason. Nothing is here and in `collectible`. Unset if it is not known. */
  waiting?: WaitingAmount[];
  /**
   * The payees and provers that the operator has or had, if the vault has something for them or would pay it for a request
   * that is proven. Unset if it is not known.
   */
  beneficiaries?: { address: EthAddress; balance: bigint; settlements: bigint }[];
  /** The last collection that the operator asked for, if any. */
  run?: CollectionRun;
};

/** What became of a request to collect. */
export type CollectPendingResult = {
  status: 'accepted' | 'already-running' | 'nothing-to-collect';
};

const CollectibleAmountSchema = z.object({ count: z.number(), amount: schemas.BigInt });

const CollectionRunSchema = zodFor<CollectionRun>()(
  z.object({
    state: z.enum(CollectionRunStates),
    startedAt: z.number(),
    endedAt: optional(z.number()),
    requests: optional(z.object({ found: z.number(), left: z.number() })),
    transactions: z.array(
      z.object({
        hash: foundationSchemas.HexStringWith0x,
        action: z.enum(['settle', 'collect']),
        state: z.enum(CollectionTransactionStates),
        isFinal: z.boolean(),
      }),
    ),
    blockers: z.array(z.string()),
  }),
);

const PendingCollectionSchema = zodFor<PendingCollection>()(
  z.object({
    completion: z.enum(['done', 'pending', 'unknown']),
    isComplete: z.boolean(),
    problems: z.array(z.string()),
    l1Block: optional(
      z.object({ number: schemas.BigInt, hash: foundationSchemas.HexStringWith0x, readAt: z.number() }),
    ),
    collectible: optional(
      z.object({
        balances: CollectibleAmountSchema,
        settlements: CollectibleAmountSchema,
        amount: schemas.BigInt,
        value: schemas.BigInt,
        gasCost: schemas.BigInt,
      }),
    ),
    waiting: optional(
      z.array(
        z.object({
          reason: z.enum(CollectionWaitReasons),
          count: z.number(),
          amount: schemas.BigInt,
          estimate: schemas.BigInt,
          unknownCount: z.number(),
        }),
      ),
    ),
    beneficiaries: optional(
      z.array(z.object({ address: schemas.EthAddress, balance: schemas.BigInt, settlements: schemas.BigInt })),
    ),
    run: optional(CollectionRunSchema),
  }),
);

/** JSON RPC admin interface to the relayer of a node. */
export interface RelayerApi {
  /** Returns what the relayer is doing, and why it is not running if it is not. */
  getStatus(): Promise<RelayerStatus>;

  /**
   * Returns what the vault owes to the operator, what of that can be collected now, and how the last collection that the
   * operator asked for goes. Changes nothing, and asks nothing to L1.
   */
  getPendingCollection(): Promise<PendingCollection>;

  /**
   * Starts to settle and collect all that can be collected now, once, without waiting for enough of it or for cheap gas.
   * **That includes amounts that are worth less than the gas to get them.** Returns before that ends, so
   * `getPendingCollection` says how it goes. Does not start another one while one runs.
   */
  collectPending(): Promise<CollectPendingResult>;
}

/** Schemas for relayer API functions. */
export const RelayerApiSchema: ApiSchemaFor<RelayerApi> = {
  getStatus: z.function({ input: z.tuple([]), output: RelayerStatusSchema }),
  getPendingCollection: z.function({ input: z.tuple([]), output: PendingCollectionSchema }),
  collectPending: z.function({
    input: z.tuple([]),
    output: z.object({ status: z.enum(['accepted', 'already-running', 'nothing-to-collect']) }),
  }),
};
