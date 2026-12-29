import { maxBy } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import { computeMaxCost, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { type Address, type Hex, isAddressEqual, zeroAddress } from 'viem';
import { z } from 'zod';

import type { RunFacts } from './facts.js';
import { getRunState } from './follow.js';
import type { OperatorEvent } from './operator_logs.js';
import type { LiveOperator, LiveRun } from './run.js';
import type { LiveManifest } from './session.js';

const REPORT_VERSION = 1;

/** Who did something, if it is neither of the operators of the run. */
const SOMEBODY_ELSE = 'somebody else';

/**
 * What became of the call of a run.
 * - `not-requested`: L2 does not have the request.
 * - `no-call`: the request is only for a proof.
 * - `waiting`: it can still be executed.
 * - `executed`: a relayer did it, and is paid for it.
 * - `done-by-somebody-else`: somebody did what the call does without the executor, so no relayer can. It is no failure of
 *   theirs.
 * - `expired`: nobody did it.
 */
const EXECUTION_OUTCOMES = [
  'not-requested',
  'no-call',
  'waiting',
  'executed',
  'done-by-somebody-else',
  'expired',
] as const;

/**
 * What became of the plan to put a proof and an exit in the same block, in this order. Only the logs of an operator tell
 * its plans, and nothing here tells which builder made a block.
 * - `none`: there is no sign of a plan.
 * - `unknown`: they are in the same block and in order, and the logs do not say that it was planned.
 * - `in-order`: they are in the block that the operator offered them for.
 * - `exit-dropped`: the proof is in that block, and the exit is not after it.
 * - `competitor-won`: the first proof is of another prover.
 * - `fallback`: the proof of the operator got to the chain in another way.
 * - `missed`: the proof is not in the chain yet, and no offer can put it there: its block passed, or it was refused.
 * - `waiting`: the block of the last offer that was not refused is not there yet.
 */
const BUNDLE_OUTCOMES = [
  'none',
  'unknown',
  'in-order',
  'exit-dropped',
  'competitor-won',
  'fallback',
  'missed',
  'waiting',
] as const;

export type BundleOutcome = (typeof BUNDLE_OUTCOMES)[number];

/** Times are Unix timestamps in seconds, ETH is in wei, and AZTEC is in its base units. */
export type RunReport = {
  version: typeof REPORT_VERSION;
  network: { l1ChainId: number; rollup: string; rollupVersion: number; ledger: string; vault: string };
  /** L1 block that the report is from. */
  l1BlockNumber: bigint;
  run: { id: string; scenario: string; app: string; appAddress: string; requestId: string; deadline: bigint };
  outcome: {
    execution: (typeof EXECUTION_OUTCOMES)[number];
    /** Operator that executed the call, by its name. */
    executedBy?: string;
    latencyTip: ReturnType<typeof getRunState>['latency'];
    /** Operator with the first proof of the request, by its name. */
    provenBy?: string;
    bundle: BundleOutcome;
    /** Whether the relayer has its payment, which comes with the settlement. */
    isSettled: boolean;
    /** Whether the prover has its tip too, if it earned one. */
    isCollected: boolean;
  };
  /** What cannot be right, whoever did it. Empty if all the checks pass. */
  problems: string[];
  times: {
    submitted: number;
    included?: number;
    checkpointed?: number;
    /** From the logs of the operators. */
    proofStarted?: number;
    proven?: number;
    /** When the vault learned of the proof, which is what decides the tip for it. */
    observed?: number;
    executed?: number;
    settled?: number;
    /** When the prover got its tip. */
    collected?: number;
  };
  transactions: {
    request?: string;
    proof?: Hex;
    observation?: Hex;
    executions: Hex[];
    settlement?: Hex;
    collections: Hex[];
  };
  eth: {
    /** The most that the call could cost at the gas price of when the run started. */
    expected: bigint;
    /** Cost of each transaction, which can have the work of other requests too. */
    execution?: bigint;
    proof?: bigint;
    settlement?: bigint;
  };
  aztec: {
    /** What the ledger took from the app. It is the sum of the rest once the request is settled. */
    reserved: bigint;
    gasPayment?: bigint;
    netRelayTip?: bigint;
    netLatencyTip?: bigint;
    protocolFee?: bigint;
    refund?: bigint;
  };
  /** By the name of who has them. Other runs at the same time change them too. */
  balances: Record<string, { before: bigint; after: bigint; change: bigint }>;
};

const hexSchema = schemas.HexStringWith0x;

export const runReportSchema: ZodFor<RunReport> = z.object({
  version: z.literal(REPORT_VERSION),
  network: z.object({
    l1ChainId: z.number(),
    rollup: z.string(),
    rollupVersion: z.number(),
    ledger: z.string(),
    vault: z.string(),
  }),
  l1BlockNumber: schemas.BigInt,
  run: z.object({
    id: z.string(),
    scenario: z.string(),
    app: z.string(),
    appAddress: z.string(),
    requestId: z.string(),
    deadline: schemas.BigInt,
  }),
  outcome: z.object({
    execution: z.enum(EXECUTION_OUTCOMES),
    executedBy: optional(z.string()),
    latencyTip: z.enum(['none', 'pending', 'earned', 'expired']),
    provenBy: optional(z.string()),
    bundle: z.enum(BUNDLE_OUTCOMES),
    isSettled: z.boolean(),
    isCollected: z.boolean(),
  }),
  problems: z.array(z.string()),
  times: z.object({
    submitted: z.number(),
    included: optional(z.number()),
    checkpointed: optional(z.number()),
    proofStarted: optional(z.number()),
    proven: optional(z.number()),
    observed: optional(z.number()),
    executed: optional(z.number()),
    settled: optional(z.number()),
    collected: optional(z.number()),
  }),
  transactions: z.object({
    request: optional(z.string()),
    proof: optional(hexSchema),
    observation: optional(hexSchema),
    executions: z.array(hexSchema),
    settlement: optional(hexSchema),
    collections: z.array(hexSchema),
  }),
  eth: z.object({
    expected: schemas.BigInt,
    execution: optional(schemas.BigInt),
    proof: optional(schemas.BigInt),
    settlement: optional(schemas.BigInt),
  }),
  aztec: z.object({
    reserved: schemas.BigInt,
    gasPayment: optional(schemas.BigInt),
    netRelayTip: optional(schemas.BigInt),
    netLatencyTip: optional(schemas.BigInt),
    protocolFee: optional(schemas.BigInt),
    refund: optional(schemas.BigInt),
  }),
  balances: z.record(z.string(), z.object({ before: schemas.BigInt, after: schemas.BigInt, change: schemas.BigInt })),
});

/** What a report is made of. */
export type RunReportInputs = {
  manifest: LiveManifest;
  run: LiveRun;
  facts: RunFacts;
  /** Balances now, with the same names as the ones before the run. */
  balances: Record<string, bigint>;
  /** From the logs of the operators, if there are any. */
  events?: OperatorEvent[];
};

/** Tells how a run went. It depends on nothing else, and has no URLs, keys or signed transactions. */
export function buildRunReport({ manifest, run, facts, balances, events = [] }: RunReportInputs): RunReport {
  const { l1ChainId, rollup, rollupVersion, ledger, vault } = manifest;
  const { request, checkpoint, proof, observation, executions, settlement, collections } = facts;
  const terms = unpackRelayTerms(run.core);
  const state = getRunState(run, facts);
  const execution = executions.at(0);
  return {
    version: REPORT_VERSION,
    network: {
      l1ChainId,
      rollup: rollup.toString(),
      rollupVersion,
      ledger: ledger.toString(),
      vault: vault.toString(),
    },
    l1BlockNumber: facts.l1BlockNumber,
    run: {
      id: run.id,
      scenario: run.scenario,
      app: run.app,
      appAddress: run.core.app.toString(),
      requestId: run.requestId.toString(),
      deadline: terms.deadline || terms.latencyDeadline,
    },
    outcome: {
      execution: getExecutionOutcome(manifest, facts, state.execution),
      executedBy: execution && findOperator(run, ({ accounts }) => accounts.some(isAddress(execution.from))),
      latencyTip: state.latency,
      provenBy: proof && findOperator(run, ({ proverId }) => proverId && isAddress(proof.proverId)(proverId)),
      bundle: getBundleOutcome(run, facts, events),
      isSettled: settlement !== undefined,
      isCollected: settlement !== undefined && (!settlement.latencyTip || collections.length > 0),
    },
    problems: findProblems(run, facts),
    times: {
      submitted: Math.floor(run.createdAt / 1000),
      included: toNumber(request?.timestamp),
      checkpointed: toNumber(checkpoint?.timestamp),
      proofStarted: checkpoint && findProofStart(events, checkpoint.number),
      proven: toNumber(proof?.timestamp),
      observed: observation?.observedAt,
      executed: toNumber(execution?.timestamp),
      settled: toNumber(settlement?.timestamp),
      collected: toNumber(collections.at(0)?.timestamp),
    },
    transactions: {
      request: request?.txHash.toString(),
      proof: proof?.hash,
      observation: observation?.hash,
      executions: executions.map(({ hash }) => hash),
      settlement: settlement?.hash,
      collections: collections.map(({ hash }) => hash),
    },
    eth: {
      expected: BigInt(terms.maxTotalGasLimit) * run.gasPrice,
      execution: execution?.cost,
      proof: proof?.cost,
      settlement: settlement?.cost,
    },
    aztec: {
      reserved: computeMaxCost(terms).total,
      gasPayment: settlement?.gasPayment,
      netRelayTip: settlement?.netRelayTip,
      netLatencyTip: settlement && (settlement.latencyTip?.netTip ?? 0n),
      protocolFee: settlement?.protocolFee,
      refund: settlement?.credit,
    },
    balances: Object.fromEntries(
      Object.entries(run.balancesBefore).flatMap(([name, before]) => {
        const after = balances[name];
        return after === undefined ? [] : [[name, { before, after, change: after - before }]];
      }),
    ),
  };
}

/** Returns the calls that did what the run asks for without the executor, so that no relayer can do it any more. */
function findOtherCalls(
  { executors }: Pick<LiveManifest, 'executors'>,
  { targetCalls, executions }: RunFacts,
): RunFacts['targetCalls'] {
  return targetCalls.filter(({ hash, caller }) =>
    caller
      ? !executors.some(({ address }) => isAddress(caller)(address))
      : !executions.some(execution => execution.hash === hash),
  );
}

function getExecutionOutcome(
  manifest: Pick<LiveManifest, 'executors'>,
  facts: RunFacts,
  state: ReturnType<typeof getRunState>['execution'],
): (typeof EXECUTION_OUTCOMES)[number] {
  if (!facts.request) {
    return 'not-requested';
  }
  if (state === 'none') {
    return 'no-call';
  }
  if (state === 'executed') {
    return 'executed';
  }
  if (findOtherCalls(manifest, facts).length > 0) {
    return 'done-by-somebody-else';
  }
  return state === 'expired' ? 'expired' : 'waiting';
}

function getBundleOutcome({ requestId }: LiveRun, facts: RunFacts, events: OperatorEvent[]): BundleOutcome {
  const { proof, executions } = facts;
  const execution = executions.at(0);
  const isInOrder =
    proof !== undefined &&
    execution !== undefined &&
    proof.blockNumber === execution.blockNumber &&
    proof.index < execution.index;

  const exits = events.flatMap(event =>
    event.type === 'exit-signed' && event.requestId === requestId.toString() ? [event] : [],
  );
  const offers = events.flatMap(event =>
    event.type === 'proof-offered' && exits.some(({ bundleId }) => bundleId === event.bundleId) ? [event] : [],
  );
  if (offers.length === 0) {
    return isInOrder ? 'unknown' : 'none';
  }
  const possible = offers.filter(({ status }) => status !== 'refused');
  if (!proof) {
    const last = maxBy(possible, ({ targetBlockNumber }) => targetBlockNumber);
    return last && last.targetBlockNumber > facts.l1BlockNumber ? 'waiting' : 'missed';
  }
  const landed = possible.find(
    ({ hash, targetBlockNumber }) => hash === proof.hash && targetBlockNumber === proof.blockNumber,
  );
  if (landed) {
    const exit = exits.find(({ bundleId }) => bundleId === landed.bundleId)!;
    return isInOrder && (!exit.hash || exit.hash === execution.hash) ? 'in-order' : 'exit-dropped';
  }
  const isOurs = events.some(
    event => (event.type === 'proof-offered' || event.type === 'proof-published') && event.hash === proof.hash,
  );
  return isOurs ? 'fallback' : 'competitor-won';
}

function findProblems(
  { core, action, operators }: LiveRun,
  { executions, targetCalls, settlement, proof }: RunFacts,
): string[] {
  const problems: string[] = [];
  const check = (isRight: boolean, problem: string) => {
    if (!isRight) {
      problems.push(problem);
    }
  };
  check(executions.length <= 1, `The request was executed ${executions.length} times`);
  for (const { from, payee } of executions) {
    const [name, operator] = Object.entries(operators).find(([, { accounts }]) => accounts.some(isAddress(from))) ?? [];
    const isRight = !operator?.payee || isAddress(payee)(operator.payee);
    check(isRight, `Operator ${name} executed it for ${payee}, and not for its payee ${operator?.payee}`);
  }
  check(targetCalls.length <= 1, `The target did what the call asks for ${targetCalls.length} times`);
  const isCallExpected = executions.length > 0 && action.type !== 'proof';
  check(!isCallExpected || targetCalls.length > 0, 'The request was executed, and the target did nothing');

  if (targetCalls.length > 0 && (action.type === 'sweep' || action.type === 'exit')) {
    // Not from its balance, which other runs change too.
    const received = targetCalls[0].amount ?? 0n;
    check(received >= action.amount, `The recipient got ${received} base units of the token, and not ${action.amount}`);
  }

  if (settlement) {
    const { payee, gasPayment, netRelayTip, latencyTip, protocolFee, credit } = settlement;
    const { total } = computeMaxCost(unpackRelayTerms(core));
    const split = gasPayment + netRelayTip + (latencyTip?.netTip ?? 0n) + protocolFee + credit;
    check(split === total, `The vault gave ${split} AZTEC base units, and the request had ${total}`);
    const paid = executions.at(0)?.payee ?? zeroAddress;
    check(isAddressEqual(payee, paid), `The vault paid ${payee} for the execution, which was for ${paid}`);
    check(!latencyTip || proof !== undefined, 'The vault paid a latency tip, and the first proof was not found');
    const isFirstProver = !latencyTip || !proof || isAddressEqual(latencyTip.prover, proof.proverId);
    check(isFirstProver, `The vault paid the latency tip to ${latencyTip?.prover}, who does not have the first proof`);
  }
  return problems;
}

/** Returns when an operator started the last proof with a checkpoint, in seconds. It can start several. */
function findProofStart(events: OperatorEvent[], checkpoint: number): number | undefined {
  const start = events.findLast(
    event => event.type === 'proof-started' && event.fromCheckpoint <= checkpoint && checkpoint <= event.toCheckpoint,
  );
  return start && Math.floor(start.time / 1000);
}

function findOperator({ operators }: LiveRun, isTheOne: (operator: LiveOperator) => boolean | undefined): string {
  return Object.keys(operators).find(name => isTheOne(operators[name])) ?? SOMEBODY_ELSE;
}

function isAddress(address: Address): (other: EthAddress) => boolean {
  return other => isAddressEqual(address, other.toString());
}

function toNumber(value: bigint | undefined): number | undefined {
  return value === undefined ? undefined : Number(value);
}
