import type {
  ExitPlanner,
  PlannedBundle,
  PlannedProof,
  SignedBundleTransaction,
} from '@aztec-labs/ethereum/private-bundles';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { RelayFlag, hasFlag, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import { keccak256 } from 'viem';

import type { ArgsLookups } from './args-lookups.js';
import { type RelayCallAssembler, computeNetRelayTip } from './call-assembler.js';
import type { RelayCallSimulator } from './call-simulator.js';
import { describeError } from './errors.js';
import { type ExpectedProof, createExpectedProof } from './expected-proofs.js';
import type { L1RelaySender } from './l1-relay-sender.js';
import type { CanonicalL1State, RelayTransaction } from './l1-state.js';
import { ExitPlannerMetrics } from './metrics.js';
import type { ProjectedWitnessFinder } from './projected-witnesses.js';
import {
  RelayRejectedError,
  type RelayRejection,
  type RelayResult,
  toRelayResult,
  unwrapRelayResult,
} from './rejection.js';
import type { RelayWorker } from './relay-worker.js';
import type { RelayerComponent } from './relayer-service.js';
import type { RequestReservation, RequestReservations } from './request-reservations.js';
import type { RelayRequestStore } from './request-store.js';
import { type RelayCandidate, isIncluded } from './request.js';
import { type WorkItem, getInclusionKey } from './work-queue.js';

/** Exits to put after a proof. More than one would need a simulation of all of them together. */
const MAX_EXITS = 1;
/** Most requests to look at for a proof, and most calls to simulate. */
const MAX_CANDIDATES = 16;
const MAX_SIMULATIONS = 3;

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
  simulator: Pick<RelayCallSimulator, 'simulateAfterProof'>;
  /** Knows the requests that may have been executed from the mempool, which are not for this. */
  inFlight: { wasFromMempool(id: Fr): boolean };
  sender: Pick<L1RelaySender, 'checkPayment' | 'tryReserveForBundle'>;
  /** The L2 chain of the node. */
  blockSource: Pick<L2BlockSource, 'getBlockData' | 'getCheckpointData'>;
  /** Takes the state of the last L1 block. */
  getL1State: () => Promise<CanonicalL1State>;
  telemetry?: TelemetryClient;
  log?: Logger;
};

/** What all the candidates for a proof share. */
type Plan = {
  proof: PlannedProof;
  expected: ExpectedProof;
  bundle: PlannedBundle;
  signal: AbortSignal;
  simulations: number;
};

/**
 * Prepares an exit that goes in the same block as the proof that it waits for. Only takes requests that the worker would
 * execute after that proof, with the same checks: they are simulated right after it, in the block of the bundle.
 *
 * Never sends anything. What it signs is only valid for the bundle, and the journal ties the request to the account and
 * nonce that signed it. If the bundle misses its block, the worker executes the request after the proof, as any other.
 */
export class RelayExitPlanner implements ExitPlanner, RelayerComponent {
  public readonly name = 'exit-planner';

  private readonly log: Logger;
  private readonly metrics: ExitPlannerMetrics;
  /** Unset while the relayer does not run. */
  private stopping: AbortController | undefined;
  /** Plans in progress. These promises never reject. */
  private readonly plans = new Set<Promise<unknown>>();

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
    const plan = this.findExits({ proof, expected, bundle, signal: either, simulations: 0 })
      .catch(err => {
        this.log.warn(`Cannot prepare an exit for the proof of epoch ${proof.epoch}: ${describeError(err)}`);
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

  private async findExits(plan: Plan): Promise<SignedBundleTransaction[]> {
    const { proof, bundle, signal } = plan;
    const lastCheckpoint = await this.deps.blockSource.getCheckpointData({ number: proof.toCheckpoint });
    if (!lastCheckpoint) {
      return [];
    }
    const endBlock = lastCheckpoint.startBlock + lastCheckpoint.blockCount - 1;
    const candidates = this.deps.worker
      .getWaitingForProof()
      .filter(({ id, blockNumber }) => blockNumber !== undefined && blockNumber <= endBlock && this.canTake(id))
      .toSorted((a, b) => (a.relayTip === b.relayTip ? 0 : a.relayTip > b.relayTip ? -1 : 1))
      .slice(0, MAX_CANDIDATES);
    if (candidates.length === 0) {
      return [];
    }
    const exits: SignedBundleTransaction[] = [];
    let state = await this.getStateForBundle(bundle);
    let wasRefreshed = false;
    for (let i = 0; i < candidates.length && exits.length < MAX_EXITS; ) {
      if (!state || signal.aborted || plan.simulations >= MAX_SIMULATIONS) {
        break;
      }
      const result = await this.tryExit(candidates[i], state, plan);
      if (result.status === 'ok') {
        exits.push(result.value);
      } else {
        this.logRejection(candidates[i], result.rejection);
        if (result.rejection.code === 'stale' && !wasRefreshed) {
          const { hash } = state.block;
          state = await this.getStateForBundle(bundle);
          wasRefreshed = state?.block.hash !== hash;
          if (wasRefreshed) {
            continue;
          }
        }
      }
      i++;
    }
    return exits;
  }

  /** Returns the state of the last L1 block for the target of a bundle, or undefined if that cannot come after it. */
  private async getStateForBundle({ id, target }: PlannedBundle): Promise<CanonicalL1State | undefined> {
    const state = await this.deps.getL1State();
    const result = await toRelayResult(() => Promise.resolve(state.forTarget(target)));
    if (result.status === 'ok') {
      return result.value;
    }
    this.log.verbose(`Cannot prepare an exit for a proof: ${result.rejection.message}`, { bundleId: id });
    return undefined;
  }

  /** Prepares and signs the exit of a request, which nobody else can execute in the meantime. Never throws. */
  private tryExit(
    item: Readonly<WorkItem>,
    state: CanonicalL1State,
    plan: Plan,
  ): Promise<RelayResult<SignedBundleTransaction>> {
    return toRelayResult(async () => {
      const reservation = this.deps.reservations.tryReserve(item.id);
      if (!reservation) {
        throw stale('Another part of the relayer has the request');
      }
      try {
        return await this.prepareAndSign(item, state, plan, reservation);
      } finally {
        await reservation.end();
      }
    });
  }

  private async prepareAndSign(
    item: Readonly<WorkItem>,
    state: CanonicalL1State,
    plan: Plan,
    reservation: RequestReservation,
  ): Promise<SignedBundleTransaction> {
    const { tracker, assembler, witnessFinder, lookups, simulator, sender } = this.deps;
    const { proof, expected, bundle, signal } = plan;
    const history = reservation.getHistory();
    if (history?.isPending || history?.wasMined) {
      throw stale('An earlier transaction for the request can still count');
    }
    if (this.deps.inFlight.wasFromMempool(item.id)) {
      throw stale('The request may have been executed from the mempool in the meantime');
    }
    const candidate = await tracker.requests.getExecutable(item.id);
    if (!candidate || getInclusionKey(candidate.request) !== item.inclusionKey) {
      throw stale('The request changed');
    }
    if (hasFlag(candidate.payload.flags, RelayFlag.RESOLVED_ARGS) && !lookups.hasFound(item.id)) {
      throw new RelayRejectedError('lookup-failed', 'after-error', 'Its arguments were not found before the proof');
    }
    await this.checkPayment(candidate, state, history?.account);

    const call = unwrapRelayResult(
      await assembler.assembleAfterProof(
        candidate,
        state,
        () => witnessFinder.findForCall(candidate, expected, state),
        inputs => lookups.getArgsAfterProof(item.id, inputs, state, expected),
      ),
    );
    signal.throwIfAborted();
    const reserved = await sender.tryReserveForBundle(call.call, proof, bundle, history?.account);
    if (reserved.status === 'busy') {
      throw new RelayRejectedError('unavailable', 'new-state', 'There is no free account');
    }
    using slot = unwrapRelayResult(reserved);
    plan.simulations++;
    const { assertWorthIt, account, fees } = slot;
    const prepared = unwrapRelayResult(
      await simulator.simulateAfterProof(call, toTransaction(proof), account, fees, { assertWorthIt, signal }),
    );
    signal.throwIfAborted();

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
      account,
      bundleId: bundle.id,
      targetBlockNumber: bundle.target.number,
      hash: keccak256(exit.serializedTransaction),
    });
    return exit;
  }

  /** Rejects a request that pays too little, first without reading the fee of the protocol from L1. */
  private async checkPayment(
    { request }: RelayCandidate,
    state: CanonicalL1State,
    account: Parameters<L1RelaySender['checkPayment']>[1],
  ): Promise<void> {
    const terms = unpackRelayTerms(request.core);
    unwrapRelayResult(await this.deps.sender.checkPayment({ terms, state, netRelayTip: terms.relayTip }, account));
    const netRelayTip = await computeNetRelayTip(terms, state);
    unwrapRelayResult(await this.deps.sender.checkPayment({ terms, state, netRelayTip }, account));
  }

  /** Asks the node itself, since the tracker can be behind. */
  private async isInChain({ request: { inclusion } }: RelayCandidate): Promise<boolean> {
    const block = await this.deps.blockSource.getBlockData({ number: inclusion.blockNumber });
    return block?.blockHash.toString() === inclusion.blockHash;
  }

  private logRejection({ id }: Readonly<WorkItem>, { code, message }: RelayRejection): void {
    this.log.verbose(`Relay request ${id} cannot go with the proof that it waits for: ${message}`, { id, code });
  }
}

function toTransaction({ sender, ...proof }: PlannedProof): RelayTransaction {
  const { to, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas } = proof;
  return { sender: sender.toString(), to, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas };
}

function stale(message: string): RelayRejectedError {
  return new RelayRejectedError('stale', 'new-state', message);
}
