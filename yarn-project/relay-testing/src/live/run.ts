import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import type { RelayCore } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { z } from 'zod';

import type { ScenarioAppKind } from '../l2_fixtures.js';
import { type ServerScenario, parseServerScenario } from '../scenarios.js';

/**
 * The apps of a test deployment, and the kind of each one. Operators choose what they execute by the address of the app,
 * so the ones of the same kind only differ in which operators accept them.
 */
export const LIVE_APPS = {
  vanilla: 'sweep',
  http: 'server',
  resolver: 'resolver',
  /** Its resolver sends relayers to a host that is not in their lists. */
  'unlisted-host': 'resolver',
  split: 'exit',
  combined: 'exit',
  competition: 'exit',
  /** In the list of no operator. */
  unlisted: 'sweep',
} as const satisfies Record<string, ScenarioAppKind>;

/** Name of an app of a test deployment. */
export type LiveAppName = keyof typeof LIVE_APPS;

export const LIVE_APP_NAMES = Object.keys(LIVE_APPS) as LiveAppName[];

/** What a run tests, and the app that it uses by default. */
export const LIVE_SCENARIOS = {
  /** A call that works from the start. */
  vanilla: 'vanilla',
  /** A call that only works some time after its request. */
  sweep: 'vanilla',
  http: 'http',
  resolver: 'resolver',
  exit: 'split',
  /** Only a tip for a fast proof. */
  proof: 'split',
  /** A request that nobody executes, whose funds go back to the app. */
  expiry: 'unlisted',
  /** A withdrawal from the ledger that a relayer finishes on L1. */
  withdrawal: 'vanilla',
} as const satisfies Record<string, LiveAppName>;

/** Name of a scenario. */
export type LiveScenario = keyof typeof LIVE_SCENARIOS;

export const LIVE_SCENARIO_NAMES = Object.keys(LIVE_SCENARIOS) as LiveScenario[];

/** What a request asks for. */
export type LiveAction =
  | {
      type: 'sweep';
      /** Of the sweep, which can only happen once. */
      runId: Fr;
      amount: bigint;
      /** When to deposit: before the request, that long after it is in a checkpoint, or never if undefined. */
      deposit?: 'first' | { delayS: number };
    }
  | { type: 'server' | 'resolver'; question: Fr; serverScenario: ServerScenario }
  | { type: 'exit'; amount: bigint }
  | { type: 'proof' }
  | { type: 'withdrawal'; amount: bigint };

/** The L1 accounts of an operator, to tell what it did from what others did. */
export type LiveOperator = {
  /** All that send its transactions. */
  accounts: EthAddress[];
  /** The one that gets what it earns for its executions. */
  payee?: EthAddress;
  /** The one that gets the tips of its proofs. */
  proverId?: EthAddress;
};

/** The operators that take part, by name. */
export type LiveOperators = Record<string, LiveOperator>;

/** One request, with everything that decides it. */
export type LiveRun = {
  /** Unique in its journal, such as `3-exit`. */
  id: string;
  scenario: LiveScenario;
  app: LiveAppName;
  /** In milliseconds. */
  createdAt: number;
  /** L1 block before anything of the run was sent. */
  fromBlock: bigint;
  /** L1 gas price at that block, with the priority fee. */
  gasPrice: bigint;
  action: LiveAction;
  core: RelayCore;
  payloadFields: Fr[];
  requestId: Fr;
  operators: LiveOperators;
  /** Balances before the run, by the name that the report gives them. */
  balancesBefore: Record<string, bigint>;
  /** All that was asked for, as JSON, to only go on with it for the same. */
  parameters: string;
};

const serverScenarioSchema = z.string().transform((name, context): ServerScenario => {
  const scenario = parseServerScenario(name);
  if (!scenario) {
    context.addIssue({ code: 'custom', message: `The server has no scenario ${name}` });
    return z.NEVER;
  }
  return scenario;
});

const actionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('sweep'),
    runId: schemas.Fr,
    amount: schemas.BigInt,
    deposit: optional(z.union([z.literal('first'), z.object({ delayS: z.number() })])),
  }),
  z.object({ type: z.enum(['server', 'resolver']), question: schemas.Fr, serverScenario: serverScenarioSchema }),
  z.object({ type: z.literal('exit'), amount: schemas.BigInt }),
  z.object({ type: z.literal('proof') }),
  z.object({ type: z.literal('withdrawal'), amount: schemas.BigInt }),
]);

export const liveOperatorsSchema: ZodFor<LiveOperators> = z.record(
  z.string(),
  z.object({
    accounts: z.array(schemas.EthAddress),
    payee: optional(schemas.EthAddress),
    proverId: optional(schemas.EthAddress),
  }),
);

export const liveRunSchema = z.object({
  id: z.string(),
  scenario: z.enum(LIVE_SCENARIO_NAMES),
  app: z.enum(LIVE_APP_NAMES),
  createdAt: z.number(),
  fromBlock: schemas.BigInt,
  gasPrice: schemas.BigInt,
  action: actionSchema,
  core: z.object({
    app: AztecAddress.schema,
    salt: schemas.Fr,
    payloadHash: schemas.Fr,
    a: schemas.BigInt,
    b: schemas.BigInt,
  }),
  payloadFields: z.array(schemas.Fr),
  requestId: schemas.Fr,
  operators: liveOperatorsSchema,
  balancesBefore: z.record(z.string(), schemas.BigInt),
  parameters: z.string(),
}) as ZodFor<LiveRun>;
