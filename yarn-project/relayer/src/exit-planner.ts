import {
  type ExitPlanner,
  MAX_BUNDLE_EXITS,
  MAX_EXIT_DATA_BYTES,
  type PlannedBundle,
  type PlannedProof,
  type SignedBundleTransaction,
} from '@aztec-labs/ethereum/private-bundles';
import { minBigint } from '@aztec-labs/foundation/bigint';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { RelayFlag, hasFlag, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import { keccak256, size } from 'viem';

import type { ArgsLookups } from './args-lookups.js';
import { type ProjectedRelayCall, type RelayCallAssembler, computeNetRelayTip } from './call-assembler.js';
import type { RelayCallSimulator } from './call-simulator.js';
import { describeError } from './errors.js';
import { type ExpectedProof, createExpectedProof } from './expected-proofs.js';
import type { L1RelaySender, RelayBundleSlot } from './l1-relay-sender.js';
import type { CanonicalL1State, RelayTransaction } from './l1-state.js';
import { ExitPlannerMetrics } from './metrics.js';
import type { PreparedBundledCall } from './prepared-call.js';
import type { ProjectedWitnessFinder } from './projected-witnesses.js';
import { RelayRejectedError, toRelayResult, unwrapRelayResult } from './rejection.js';
import type { RelayWorker } from './relay-worker.js';
import type { RelayerComponent } from './relayer-service.js';
import type { RequestReservation, RequestReservations } from './request-reservations.js';
import type { RelayRequestStore } from './request-store.js';
import { type RelayCandidate, isIncluded } from './request.js';
import { type WorkItem, getInclusionKey } from './work-queue.js';

/** Most requests to look at for a proof. */
const MAX_CANDIDATES = 2 * MAX_BUNDLE_EXITS;
/** Longest time to sign and record the exits after their simulation. Those that are ready go without the others. */
const SIGN_TIMEOUT_MS = 1000;

export type RelayExitPlannerDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'getExecutable'> };
  reservations: RequestReservations;
  /** Knows which requests wait for a proof. */
  worker: Pick<RelayWorker, 'getWaitingForProof'>;
  assembler: Pick<RelayCallAssembler, 'assembleAfterProof'>;
  witnessFinder: Pick<ProjectedWitnessFinder, 'findForCall'>;
  /** The ones of the worker, which have what was looked up while the proof was being made. */
  lookups: Pick<ArgsLookups, 'hasFound' | 'getArgsAfterProof'>;
  simulator: Pick<RelayCallSimulator, 'simulateAfterProof' | 'overheadGas'>;
  /** Knows the requests that may have been executed from the mempool, which are not for this. */
  inFlight: { wasFromMempool(id: Fr): boolean };
  sender: Pick<L1RelaySender, 'estimateProfit' | 'tryReserveForBundle'>;
  /** Whether the relayer only executes requests whose checkpoints are on L1. */
  waitsForCheckpoint: boolean;
  /** The L2 chain of the node. */
  blockSource: Pick<L2BlockSource, 'getBlockData' | 'getCheckpointData' | 'getProposedCheckpointData'>;
  /** Takes the state of the last L1 block. */
  getL1State: () => Promise<CanonicalL1State>;
  /** Most gas that the transactions of a simulation can have together, with the proof. */
  maxSimulationGas: bigint;
  signTimeoutMs?: number;
  telemetry?: TelemetryClient;
  log?: Logger;
};

/** What all the candidates for a proof share. */
type Plan = {
  proof: PlannedProof;
  expected: ExpectedProof;
  bundle: PlannedBundle;
  /** The one of the parent of the bundle, for the block of the bundle. */
  state: CanonicalL1State;
  signal: AbortSignal;
};

/** A request that can be executed after the proof, as far as it is known without running it. */
type ReadyExit = {
  item: Readonly<WorkItem>;
  candidate: RelayCandidate;
  projected: ProjectedRelayCall;
  /** What it would earn if it used all the gas that its request pays for, in wei. */
  profit: bigint;
};

/** One that nobody else can execute meanwhile, with the account that would sign it. */
type ReservedExit = ReadyExit & { reservation: RequestReservation; slot: RelayBundleSlot };

/**
 * Prepares the exits that go in the same block as the proof that they wait for. Only takes requests that the worker would
 * execute after that proof, with the same checks. Those that look best get an account each, and then one simulation runs the
 * proof and all of them in order, in the block of the bundle. What works and pays is signed. If the bundle starts with the
 * proposal of the last checkpoint of the proof, the simulation does too, and the requests of that checkpoint also count. If
 * the relayer waits for checkpoints, only those that need the proof of their own block do.
 *
 * An exit is simulated after the ones before it. If one of those is then left out, by this or by a builder, it can do
 * something else in the block. The planner accepts that instead of running every combination, as the contracts check
 * each execution on their own.
 *
 * Never sends anything. What it signs is only valid for the bundle, and the journal ties each request to the account and
 * nonce that signed it. If the bundle misses its block, the worker executes the requests after the proof, as any other.
 */
export class RelayExitPlanner implements ExitPlanner, RelayerComponent {
  public readonly name = 'exit-planner';

  private readonly log: Logger;
  private readonly metrics: ExitPlannerMetrics;
  /** Unset while the relayer does not run. */
  private stopping: AbortController | undefined;
  /** Plans in progress. These promises never reject. */
  private readonly plans = new Set<Promise<unknown>>();
  private hasWarnedAboutGas = false;

  constructor(private readonly deps: RelayExitPlannerDeps) {
    this.log = deps.log ?? createLogger('relayer:exit-planner');
    this.metrics = new ExitPlannerMetrics(deps.telemetry ?? getTelemetryClient());
  }

  public start(): Promise<void> {
    this.stopping = new AbortController();
    return Promise.resolve();
  }

  /** Waits for the plans in progress, since the journal of L1 attempts closes after this. */
  public async stop(): Promise<void> {
    this.stopping?.abort();
    this.stopping = undefined;
    await Promise.all(this.plans);
  }

  /** Never throws. Returns nothing while the relayer does not run. */
  public planExits(
    proof: PlannedProof,
    bundle: PlannedBundle,
    signal: AbortSignal,
  ): Promise<SignedBundleTransaction[]> {
    if (!this.stopping) {
      return Promise.resolve([]);
    }
    const expected = createExpectedProof({ ...proof, isPublishing: true });
    const either = AbortSignal.any([signal, this.stopping.signal]);
    const plan = this.findExits({ proof, expected, bundle, signal: either })
      .catch(err => {
        this.log.warn(`Cannot prepare exits for the proof of epoch ${proof.epoch}: ${describeError(err)}`);
        return 'failed' as const;
      })
      .then(exits => {
        this.metrics.recordPlan(exits === 'failed' ? exits : exits.length > 0 ? 'signed' : 'none');
        return exits === 'failed' ? [] : exits;
      })
      .finally(() => this.plans.delete(plan));
    this.plans.add(plan);
    return plan;
  }

  private canTake(id: Fr): boolean {
    const { reservations, inFlight } = this.deps;
    return !reservations.isReserved(id) && !inFlight.wasFromMempool(id);
  }

  private async findExits(base: Omit<Plan, 'state'>): Promise<SignedBundleTransaction[]> {
    const { proof, bundle, signal } = base;
    const items = await this.findItems(base);
    const state = items.length > 0 ? await this.getStateForBundle(bundle) : undefined;
    const maxGas = state && this.getGasForExits(proof, bundle, state);
    if (!state || !maxGas) {
      return [];
    }
    const plan = { ...base, state };
    const ready = compactArray(await Promise.all(items.map(item => this.accept(item, () => this.prepare(item, plan)))));
    const reserved = await this.reserve(
      ready.toSorted((a, b) => (a.profit === b.profit ? 0 : a.profit > b.profit ? -1 : 1)),
      maxGas,
      plan,
    );
    try {
      return reserved.length > 0 && !signal.aborted ? await this.simulateAndSign(reserved, plan) : [];
    } finally {
      reserved.forEach(({ slot }) => slot[Symbol.dispose]());
      await Promise.all(reserved.map(({ reservation }) => reservation.end()));
    }
  }

  /** Returns the requests that wait for a proof, up to a limit, those with the highest tips. */
  private async findItems({
    proof: { toCheckpoint: number },
    bundle: { proposal },
    signal,
  }: Omit<Plan, 'state'>): Promise<Readonly<WorkItem>[]> {
    const { blockSource, worker, waitsForCheckpoint } = this.deps;
    const lastCheckpoint = proposal
      ? await blockSource.getProposedCheckpointData({ number })
      : await blockSource.getCheckpointData({ number });
    if (!lastCheckpoint) {
      return [];
    }
    const { startBlock, blockCount } = lastCheckpoint;
    const endBlock = startBlock + blockCount - 1;
    const waiting = worker
      .getWaitingForProof({ withNextCheckpoint: proposal !== undefined })
      .filter(({ id, blockNumber }) => blockNumber !== undefined && blockNumber <= endBlock && this.canTake(id))
      .toSorted((a, b) => (a.relayTip === b.relayTip ? 0 : a.relayTip > b.relayTip ? -1 : 1));
    if (!proposal || !waitsForCheckpoint) {
      return waiting.slice(0, MAX_CANDIDATES);
    }
    const items: Readonly<WorkItem>[] = [];
    for (const item of waiting) {
      if (items.length >= MAX_CANDIDATES || signal.aborted) {
        break;
      }
      if (item.blockNumber! < startBlock || (await this.requiresProven(item.id))) {
        items.push(item);
      }
    }
    return items;
  }

  /** Returns whether the executor only runs the call of a request once its own block is proven. */
  private async requiresProven(id: Fr): Promise<boolean> {
    const candidate = await this.deps.tracker.requests.getExecutable(id);
    return candidate !== undefined && hasFlag(candidate.payload.flags, RelayFlag.REQUIRE_PROVEN);
  }

  /** Returns the state of the last L1 block for a bundle, or undefined if it is not the parent of its target. */
  private async getStateForBundle({ id, target }: PlannedBundle): Promise<CanonicalL1State | undefined> {
    const state = await this.deps.getL1State();
    const result = await toRelayResult(() => Promise.resolve(state.forTarget(target)));
    if (result.status === 'ok') {
      return result.value;
    }
    this.log.verbose(`Cannot prepare exits for a proof: ${result.rejection.message}`, { bundleId: id });
    return undefined;
  }

  /** Returns how much gas the exits can have together, or undefined if there is none left after what goes before them. */
  private getGasForExits(
    proof: PlannedProof,
    { proposal }: PlannedBundle,
    state: CanonicalL1State,
  ): bigint | undefined {
    const { maxSimulationGas, simulator } = this.deps;
    const gasBefore = proof.gasLimit + (proposal?.gasLimit ?? 0n);
    const left = minBigint(maxSimulationGas, state.blockGasLimit) - gasBefore - simulator.overheadGas;
    if (left > 0n) {
      return left;
    }
    if (!this.hasWarnedAboutGas) {
      this.hasWarnedAboutGas = true;
      this.log.warn(
        `There are no exits in the block of a proof while what goes before them has a gas limit of ${gasBefore}, since ` +
          'that leaves no gas for them in a simulation. RELAYER_BUNDLE_SIMULATION_MAX_GAS sets the limit, up to that of an L1 block',
        { maxSimulationGas, blockGasLimit: state.blockGasLimit },
      );
    }
    return undefined;
  }

  /** Returns what a step says about a request, or undefined if it rejects it. Never throws. */
  private async accept<T>(item: Readonly<WorkItem>, step: () => Promise<T>): Promise<T | undefined> {
    const result = await toRelayResult(step);
    if (result.status === 'ok') {
      return result.value;
    }
    const { code, message } = result.rejection;
    const { id } = item;
    this.log.verbose(`Relay request ${id} cannot go with the proof that it waits for: ${message}`, { id, code });
    return undefined;
  }

  /** Builds the call of a request, and estimates what it earns. Reserves nothing. */
  private async prepare(item: Readonly<WorkItem>, { state, expected, signal }: Plan): Promise<ReadyExit> {
    const { tracker, reservations, assembler, witnessFinder, lookups, sender } = this.deps;
    const candidate = await tracker.requests.getExecutable(item.id);
    if (!candidate || getInclusionKey(candidate.request) !== item.inclusionKey) {
      throw stale('The request changed');
    }
    if (hasFlag(candidate.payload.flags, RelayFlag.RESOLVED_ARGS) && !lookups.hasFound(item.id)) {
      throw new RelayRejectedError('lookup-failed', 'after-error', 'Its arguments were not found before the proof');
    }
    const terms = unpackRelayTerms(candidate.request.core);
    const account = reservations.getHistories().get(item.id.toString())?.account;
    // First without reading the fee of the protocol from L1.
    unwrapRelayResult(await sender.estimateProfit({ terms, state, netRelayTip: terms.relayTip }, account));
    const netRelayTip = await computeNetRelayTip(terms, state);
    const profit = unwrapRelayResult(await sender.estimateProfit({ terms, state, netRelayTip }, account));
    signal.throwIfAborted();
    const projected = unwrapRelayResult(
      await assembler.assembleAfterProof(
        candidate,
        state,
        () => witnessFinder.findForCall(candidate, expected, state),
        inputs => lookups.getArgsAfterProof(item.id, inputs, state, expected),
      ),
    );
    return { item, candidate, projected, profit };
  }

  /**
   * Reserves the requests and an account for each one, in order, as long as they fit in the bundle and in its simulation.
   * One that does not fit does not stop a smaller one. Never throws. Whoever calls this has to end the reservations.
   */
  private async reserve(ready: ReadyExit[], maxGas: bigint, plan: Plan): Promise<ReservedExit[]> {
    const reserved: ReservedExit[] = [];
    let gasLeft = maxGas;
    let bytesLeft = MAX_EXIT_DATA_BYTES;
    let spend = 0n;
    for (const exit of ready) {
      if (reserved.length >= MAX_BUNDLE_EXITS || plan.signal.aborted) {
        break;
      }
      const { gasLimit, data } = exit.projected.call;
      const slotted = await this.accept(exit.item, () => {
        if (gasLimit > gasLeft || size(data) > bytesLeft) {
          const needed = `${gasLimit} more gas and ${size(data)} more bytes`;
          throw new RelayRejectedError('unavailable', 'new-state', `The bundle has no room for ${needed}`);
        }
        return this.reserveOne(exit, spend, plan);
      });
      if (slotted) {
        reserved.push(slotted);
        gasLeft -= gasLimit;
        bytesLeft -= size(data);
        spend += gasLimit * slotted.slot.fees.maxFeePerGas;
      }
    }
    return reserved;
  }

  /** @param plannedSpend - The most that the exits before it can cost, in wei. */
  private async reserveOne(exit: ReadyExit, plannedSpend: bigint, { proof, bundle }: Plan): Promise<ReservedExit> {
    const { id } = exit.item;
    const reservation = this.deps.reservations.tryReserve(id);
    if (!reservation) {
      throw stale('Another part of the relayer has the request');
    }
    let slot: RelayBundleSlot | undefined;
    try {
      const history = reservation.getHistory();
      if (history?.isPending || history?.wasMined) {
        throw stale('An earlier transaction for the request can still count');
      }
      if (this.deps.inFlight.wasFromMempool(id)) {
        throw stale('The request may have been executed from the mempool in the meantime');
      }
      const { call } = exit.projected;
      const result = await this.deps.sender.tryReserveForBundle(call, proof, bundle, {
        account: history?.account,
        plannedSpend,
      });
      if (result.status === 'busy') {
        throw new RelayRejectedError('unavailable', 'new-state', 'There is no free account');
      }
      slot = unwrapRelayResult(result);
      return { ...exit, reservation, slot };
    } finally {
      if (!slot) {
        await reservation.end();
      }
    }
  }

  /** Runs the exits after the proof, and signs those that can go. They keep their order. */
  private async simulateAndSign(exits: ReservedExit[], plan: Plan): Promise<SignedBundleTransaction[]> {
    const { proof, bundle, signal, state } = plan;
    const calls = exits.map(({ projected, slot: { account: sender, fees, assertWorthIt } }) => ({
      projected,
      sender,
      fees,
      assertWorthIt,
    }));
    const simulated = await this.deps.simulator.simulateAfterProof(
      calls,
      toTransaction(proof),
      signal,
      bundle.proposal,
    );
    if (simulated.status === 'rejected' && simulated.rejection.code === 'stale') {
      // Whoever asked for the exits needs others for the new block.
      this.log.verbose(`There are no exits for a proof: ${simulated.rejection.message}`, { block: state.block.number });
      return [];
    }
    const results = unwrapRelayResult(simulated);
    const timeout = AbortSignal.timeout(this.deps.signTimeoutMs ?? SIGN_TIMEOUT_MS);
    const signing = { ...plan, signal: AbortSignal.any([signal, timeout]) };
    const signed = await Promise.all(
      exits.map((exit, i) =>
        this.accept(exit.item, () => {
          return this.confirmAndSign(exit, unwrapRelayResult(results[i]), signing);
        }),
      ),
    );
    return compactArray(signed);
  }

  private async confirmAndSign(
    { item, candidate, reservation, slot }: ReservedExit,
    prepared: PreparedBundledCall,
    { proof, bundle, signal }: Plan,
  ): Promise<SignedBundleTransaction> {
    const request = await reservation.mark();
    const canExecute =
      request &&
      isIncluded(request) &&
      request.payload.status === 'available' &&
      getInclusionKey(request) === item.inclusionKey;
    if (!canExecute || !(await this.isInChain(candidate))) {
      throw stale('The request changed during its simulation, or it is already being executed');
    }
    signal.throwIfAborted();
    const exit = unwrapRelayResult(await slot.sign(prepared, signal));
    this.log.info(`Signed an exit for relay request ${item.id} to go after the proof of epoch ${proof.epoch}`, {
      id: item.id,
      account: slot.account,
      bundleId: bundle.id,
      targetBlockNumber: bundle.target.number,
      hash: keccak256(exit.serializedTransaction),
    });
    return exit;
  }

  /** Asks the node itself, since the tracker can be behind. */
  private async isInChain({ request: { inclusion } }: RelayCandidate): Promise<boolean> {
    const block = await this.deps.blockSource.getBlockData({ number: inclusion.blockNumber });
    return block?.blockHash.toString() === inclusion.blockHash;
  }
}

function toTransaction({ sender, ...proof }: PlannedProof): RelayTransaction {
  const { to, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas } = proof;
  return { sender: sender.toString(), to, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas };
}

function stale(message: string): RelayRejectedError {
  return new RelayRejectedError('stale', 'new-state', message);
}
