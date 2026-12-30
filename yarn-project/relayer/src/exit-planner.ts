import { GUARDED_PROOF_ABI, SUBMISSION_GUARD_ABI } from '@aztec-labs/ethereum/contracts';
import {
  type ExitPlanner,
  type GuardedProofPlan,
  MAX_BUNDLE_EXITS,
  MAX_EXIT_DATA_BYTES,
  type PlannedBundle,
  type PlannedCall,
  type PlannedProof,
  type SignedBundleTransaction,
} from '@aztec-labs/ethereum/private-bundles';
import { SharedPublisherReads } from '@aztec-labs/ethereum/publisher-manager';
import { maxBigint, minBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { type DateProvider, execWithSignal } from '@aztec-labs/foundation/timer';
import { FORWARDER_RESERVED_GAS } from '@aztec-labs/relay-deployment';
import { type RelayExecutionMode, RelayFlag, hasFlag, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { NonceSpend } from '@aztec-labs/stdlib/interfaces/server';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import { type ContractFunctionArgs, type Hex, decodeFunctionData, encodeFunctionData, keccak256, size } from 'viem';

import type { ArgsLookups } from './args-lookups.js';
import type { AssembleCallOptions, ProjectedRelayCall, RelayCallAssembler } from './call-assembler.js';
import { type RelayPrice, computeNetRelayTip, computeProfit } from './call-price.js';
import type { CallAfterProof, RelayCallSimulator } from './call-simulator.js';
import { describeError } from './errors.js';
import { type ExpectedProof, createExpectedProof } from './expected-proofs.js';
import {
  type ExitIncome,
  type GuardedProofGas,
  type GuardedTerms,
  type SubmissionPlan,
  type WeighedExit,
  canPayForProof,
  computeMinGasPayment,
  computeNeeded,
  fitExits,
  sumWeights,
  weighExits,
} from './guarded-plan.js';
import type { L1RelaySender, RelayBundleSlot } from './l1-relay-sender.js';
import type { CanonicalL1State, RelayTransaction } from './l1-state.js';
import { DEFAULT_EXECUTION_AUTHORITY_ID } from './latency-tips.js';
import { ExitPlannerMetrics } from './metrics.js';
import type { PreparedBundledCall } from './prepared-call.js';
import type { ProjectedWitnessFinder } from './projected-witnesses.js';
import type { RelayPublisherPool } from './publisher-pool.js';
import { RelayRejectedError, type RelayRejection, toRelayResult, unwrapRelayResult } from './rejection.js';
import type { RelayWorker } from './relay-worker.js';
import type { RelayerComponent } from './relayer-service.js';
import type { RequestReservation, RequestReservations } from './request-reservations.js';
import type { RelayRequestStore } from './request-store.js';
import { type RelayCandidate, isMarkedRequestExecutable, readCurrentCandidate } from './request.js';
import { type ProofWaitingItem, compareByRelayTipDesc } from './work-queue.js';

/** Most requests to look at for a proof. */
const MAX_CANDIDATES = 2 * MAX_BUNDLE_EXITS;
/** Longest time to sign and record the exits after their simulation. Those that are ready go without the others. */
const SIGN_TIMEOUT_MS = 1000;

/** Gas that the guard can take in the first simulation, for the proof and for the check. A plan takes much less. */
const GUARD_SIMULATION_GAS = 600_000n;

/** What makes a proof depend on its exits, for a relayer that lets exits pay for proofs. */
export type GuardedProofDeps = {
  /** The contract that checks it. */
  guard: EthAddress;
  /** The one that the proofs go through, which the guard calls. */
  forwarder: EthAddress;
  /** Who the executions pay to. */
  payee: EthAddress;
  /** Returns what the exits have to pay for a proof, or undefined if it should not go with exits now. */
  getTerms: (proof: PlannedProof, state: CanonicalL1State) => Promise<GuardedTerms | undefined>;
};

export type RelayExitPlannerDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'getExecutable'> };
  reservations: RequestReservations;
  /** Knows which requests wait for a proof. */
  worker: Pick<RelayWorker, 'getWaitingForProof'>;
  /** Has the accounts, and knows what became of the exits of earlier bundles. */
  pool: Pick<RelayPublisherPool, 'catchUp'>;
  assembler: Pick<RelayCallAssembler, 'assembleAfterProof'> & Partial<Pick<RelayCallAssembler, 'canUseAtomic'>>;
  witnessFinder: Pick<ProjectedWitnessFinder, 'findForCall'>;
  /** The ones of the worker, which have what was looked up while the proof was being made. */
  lookups: Pick<ArgsLookups, 'hasFound' | 'getArgsAfterProof' | 'getEarlyEnd'>;
  /** Starts the lookups that a proof that is ready allows. They go on after this. */
  startLookups?: () => Promise<void>;
  simulator: Pick<RelayCallSimulator, 'simulateAfterProof' | 'estimateGuarded' | 'simulateGuarded' | 'overheadGas'>;
  /** Knows the requests that may have been executed from the mempool, which are not for this. */
  inFlight: {
    wasFromMempool(id: Fr): boolean;
    /** Counts what some transactions can cost until it is disposed, or returns undefined if they do not fit. */
    hold(spends: NonceSpend[]): Promise<Disposable | undefined>;
  };
  sender: Pick<L1RelaySender, 'estimateProfit' | 'tryReserveForBundle'>;
  /** The L2 chain of the node. */
  blockSource: Pick<L2BlockSource, 'getBlockData' | 'getCheckpointData' | 'getProposedCheckpointData'>;
  /** Takes the state of the last L1 block. */
  getL1State: () => Promise<CanonicalL1State>;
  /** Unset if no proof can need exits. */
  guarded?: GuardedProofDeps;
  /** Most gas that the transactions of a simulation can have together, with the proof. */
  maxSimulationGas: bigint;
  signTimeoutMs?: number;
  dateProvider: DateProvider;
  telemetry?: TelemetryClient;
  log?: Logger;
};

type ProofArgs = ContractFunctionArgs<typeof SUBMISSION_GUARD_ABI, 'nonpayable', 'submitProof'>[1];

/** What all the candidates for a proof share. */
type Plan = {
  proof: PlannedProof;
  expected: ExpectedProof;
  bundle: PlannedBundle;
  /** The one of the parent of the bundle, for the block of the bundle. */
  state: CanonicalL1State;
  /** Aborted when nobody waits any longer, or when the time to sign is over. */
  signal: AbortSignal;
  /** Ends the time to sign. */
  stopSigning: () => void;
  /** The exits that are signed so far, each one at its place in the bundle. */
  signed: SignedBundleTransaction[];
};

/** A request that can be executed after the proof, as far as it is known without running it. */
type ReadyExit = {
  item: ProofWaitingItem;
  candidate: RelayCandidate;
  projected: ProjectedRelayCall;
  /** What it would earn if it used all the gas that its request pays for, in wei. */
  profit: bigint;
};

/** One that nobody else can execute meanwhile, with the account that would sign it. */
type ReservedExit = ReadyExit & { reservation: RequestReservation; slot: RelayBundleSlot };

/** One of those with what it earned in a simulation, for a proof that needs exits. */
type PayingExit = ExitIncome & {
  reserved: ReservedExit;
  /** What the executor has to charge for the gas at least, in AZTEC base units. */
  minGasPayment: bigint;
};

/**
 * Prepares the exits that go in the same block as the proof that they wait for. Only takes requests that the worker would
 * execute after that proof, with the same checks. Those that look best get an account each, and then one simulation runs the
 * proof and all of them in order, in the block of the bundle. What works and pays is signed. If the bundle starts with the
 * proposal of the last checkpoint of the proof, the simulation does too, and the requests of that checkpoint also count. Of
 * the apps whose requests wait for their checkpoint, only those that need the proof of their own block do.
 *
 * An exit is simulated after the ones before it. If one of those is then left out, by this or by a builder, it can do
 * something else in the block. The planner accepts that instead of running every combination, as the contracts check
 * each execution on their own.
 *
 * For a proof that does not pay by itself, it only takes the exits that need the proof of their own block, and all of them
 * together have to pay for the proof. A first simulation says what each one earns, and a second one runs exactly what is
 * signed, with a check that goes last and fails if they do not pay enough.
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
  private hasWarnedAboutLimit = false;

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

  /**
   * Never throws. Returns nothing while the relayer does not run. What still goes on once this returns, such as a slow
   * signer, keeps its request and its account until it ends.
   */
  public async planExits(
    proof: PlannedProof,
    bundle: PlannedBundle,
    signal: AbortSignal,
  ): Promise<SignedBundleTransaction[]> {
    const signed: SignedBundleTransaction[] = [];
    await this.run(proof, bundle, signal, signed, plan => this.findExits(plan));
    return Object.values(signed);
  }

  /**
   * Never throws. Returns nothing while the relayer does not run, or if exits cannot pay for proofs. The exits are only
   * those that this proof makes possible. The others can go after it, as any other.
   */
  public async planGuardedProof(
    proof: PlannedProof & { nonce: number },
    bundle: PlannedBundle,
    signal: AbortSignal,
  ): Promise<GuardedProofPlan | undefined> {
    const { guarded } = this.deps;
    if (!guarded || bundle.proposal) {
      return undefined;
    }
    let result: GuardedProofPlan | undefined;
    const signed: SignedBundleTransaction[] = [];
    const isInTime = await this.run(proof, bundle, signal, signed, async plan => {
      const prepared = await this.prepareGuarded(guarded, proof.nonce, plan);
      if (plan.signal.aborted) {
        // Nobody waits for it any more.
        prepared?.[Symbol.dispose]();
      } else {
        result = prepared;
      }
    });
    if (isInTime) {
      return result;
    }
    result?.[Symbol.dispose]();
    return undefined;
  }

  /**
   * Runs a plan until somebody stops waiting for it. Never throws.
   * @returns Whether it was done by then.
   */
  private run(
    proof: PlannedProof,
    bundle: PlannedBundle,
    signal: AbortSignal,
    signed: SignedBundleTransaction[],
    prepare: (plan: Omit<Plan, 'state'>) => Promise<void>,
  ): Promise<boolean> {
    if (!this.stopping) {
      return Promise.resolve(false);
    }
    const expected = createExpectedProof({ ...proof, status: 'publishing-proof' });
    const signing = new AbortController();
    const end = AbortSignal.any([signal, this.stopping.signal, signing.signal]);
    let hasFailed = false;
    const base = { proof, expected, bundle, signal: end, stopSigning: () => signing.abort(), signed };
    const plan = this.catchUp(bundle, end)
      .then(() => (end.aborted ? undefined : prepare(base)))
      .catch(err => {
        hasFailed = true;
        this.log.warn(`Cannot prepare exits for the proof of epoch ${proof.epoch}: ${describeError(err)}`);
      })
      .finally(() => this.plans.delete(plan));
    this.plans.add(plan);
    return execWithSignal(() => plan, end)
      .catch(() => {})
      .then(() => {
        this.metrics.recordPlan(Object.values(signed).length > 0 ? 'signed' : hasFailed ? 'failed' : 'none');
        return !end.aborted;
      });
  }

  /**
   * Waits until the journal knows what became of the last bundle. The prover can offer a proof again as soon as it misses a
   * block, and until the relayer sees that block too, the exits of that bundle look as if they were on their way.
   */
  private async catchUp({ id, target }: PlannedBundle, signal: AbortSignal): Promise<void> {
    try {
      await this.deps.pool.catchUp(target.parent, signal);
    } catch (err) {
      this.log.verbose(`The accounts of the relayer may not be up to date: ${describeError(err)}`, { bundleId: id });
    }
  }

  private canTake(id: Fr): boolean {
    const { reservations, inFlight } = this.deps;
    return !reservations.isReserved(id) && !inFlight.wasFromMempool(id);
  }

  private async findExits(base: Omit<Plan, 'state'>, legacy?: Set<string>): Promise<void> {
    const { proof, bundle, signal } = base;
    const timeLeftMs = Number(bundle.target.timestamp) * 1000 - this.deps.dateProvider.now();
    const items = await this.findItems(base);
    const state = items.length > 0 ? await this.getStateForBundle(bundle) : undefined;
    const maxGas = state && this.getGasForExits(proof, bundle, state);
    if (!state || !maxGas) {
      return;
    }
    this.metrics.recordTimeLeft(timeLeftMs);
    const plan = { ...base, state };
    const ready = await this.prepareAll(items, plan, item => !legacy?.has(item.id.toString()));
    const { reserved, others } = await this.reserve(
      ready.toSorted((a, b) => (a.profit === b.profit ? 0 : a.profit > b.profit ? -1 : 1)),
      maxGas,
      plan,
    );
    const retry = legacy ? undefined : new Set<string>();
    try {
      if (reserved.length > 0 && !signal.aborted) {
        const leftOut = await this.simulateAndSign(reserved, plan, retry);
        if (leftOut > 0 && others.length > 0) {
          this.metrics.recordFreePlaces(others.slice(0, leftOut).reduce((total, { profit }) => total + profit, 0n));
        }
      }
    } finally {
      reserved.forEach(({ slot }) => slot[Symbol.dispose]());
      await Promise.all(reserved.map(({ reservation }) => reservation.end()));
    }
    // Changing one call can change later calls. Release all reservations and simulate the new order before signing.
    if (retry?.size && !signal.aborted) {
      await this.findExits(base, retry);
    }
  }

  /** Works out and signs the exits that pay for a proof. Returns undefined if there are not enough. */
  private async prepareGuarded(
    guarded: GuardedProofDeps,
    nonce: number,
    base: Omit<Plan, 'state'>,
  ): Promise<GuardedProofPlan | undefined> {
    const { proof, bundle, signal, signed, stopSigning } = base;
    const state = await this.getStateForBundle(bundle);
    const terms = state && (await guarded.getTerms(proof, state));
    if (!terms) {
      return undefined;
    }
    const args = readProofArgs(guarded, proof, terms);
    const plan = { ...base, state };
    const estimate = { proof: proof.gasLimit + GUARD_SIMULATION_GAS, check: GUARD_SIMULATION_GAS };
    const maxGas = this.getGasForExits({ ...proof, gasLimit: estimate.proof + estimate.check }, bundle, state);
    const items = maxGas === undefined ? [] : await this.findPayingItems(terms, signal);
    if (maxGas === undefined || items.length === 0) {
      return undefined;
    }
    // Guarded contributing exits must always use legacy `execute` because SubmissionGuard reads stored receipts.
    const ready = await this.prepareAll(items, plan, () => false);
    const { reserved } = await this.reserve(
      ready.toSorted((a, b) => (a.profit === b.profit ? 0 : a.profit > b.profit ? -1 : 1)),
      maxGas,
      plan,
    );
    try {
      const paying =
        reserved.length > 0 ? await this.estimate(guarded, args, reserved, estimate, terms, plan) : undefined;
      // Anything can have changed since, and from here on it is about what is signed.
      const current = paying && (await guarded.getTerms(proof, state));
      if (!current || signal.aborted) {
        return undefined;
      }
      const { maxFeePerGas } = proof;
      const gas = { proof: maxBigint(proof.gasLimit, paying.gas.proof), check: paying.gas.check, maxFeePerGas };
      const needed = computeNeeded(current, gas);
      const getSpends = (exits: readonly WeighedExit<PayingExit>[]): NonceSpend[] => [
        { sender: proof.sender, nonce, maxSpend: gas.proof * maxFeePerGas },
        { sender: proof.sender, nonce: nonce + 1, maxSpend: gas.check * maxFeePerGas },
        ...exits.map(({ exit: { reserved } }) => ({
          sender: reserved.slot.account,
          nonce: reserved.slot.nonce,
          maxSpend: reserved.projected.call.gasLimit * reserved.slot.fees.maxFeePerGas,
        })),
      ];
      const weighed = weighExits(paying.exits, current);
      const fitted =
        needed > 0n ? await fitExits(weighed, needed, exits => this.deps.inFlight.hold(getSpends(exits))) : undefined;
      if (!fitted) {
        const weight = sumWeights(weighed);
        const context = { epoch: proof.epoch, bundleId: bundle.id, needed, weight, exits: weighed.length };
        this.log.verbose(`The exits do not pay for the proof of epoch ${proof.epoch}, or cannot be in flight`, context);
        if (weight >= needed && !this.hasWarnedAboutLimit) {
          this.hasWarnedAboutLimit = true;
          this.log.warn(
            'Exits would pay for a proof, but it can cost more together with them than what RELAYER_MAX_IN_FLIGHT_WEI leaves',
            { ...context, maxSpend: sumBigint(getSpends([]).map(({ maxSpend }) => maxSpend)) },
          );
        }
        return undefined;
      }
      using stack = new DisposableStack();
      stack.use(fitted.result);

      const guardedExits = fitted.exits.map(({ exit, weight }) => ({ ...exit, weight }));
      const submission = makeSubmission(guarded, args, guardedExits, needed, current, plan);
      const { proofCall, checkCall } = encodeSubmission(guarded, submission, args, gas);
      // In the same order as before, since an exit can depend on another one.
      const exits = fitted.exits.toSorted(
        (a, b) => reserved.indexOf(a.exit.reserved) - reserved.indexOf(b.exit.reserved),
      );
      const simulated = await this.deps.simulator.simulateGuarded(
        exits.map(({ exit }) => toCallAfterProof(exit.reserved)),
        toTransaction({ ...proof, ...proofCall }),
        toTransaction({ ...proof, ...checkCall }),
        signal,
      );
      if (simulated.status === 'rejected') {
        this.logRejected(simulated.rejection, plan);
        return undefined;
      }
      const working = exits.flatMap((exit, i) => {
        const result = simulated.value[i];
        return result.status === 'ok' ? [{ ...exit, prepared: result.value }] : [];
      });
      this.metrics.recordSimulated(working.length, exits.length - working.length);
      const canGo = async (all: WeighedExit<PayingExit>[]) =>
        sumWeights(all) >= needed && isEnough(await guarded.getTerms(proof, state), all, needed, gas);
      if (!(await canGo(working)) || signal.aborted) {
        return undefined;
      }

      const timer = setTimeout(stopSigning, this.deps.signTimeoutMs ?? SIGN_TIMEOUT_MS);
      const accepted: WeighedExit<PayingExit>[] = [];
      try {
        await Promise.all(
          working.map(({ prepared, ...weighed }, i) =>
            this.accept(weighed.exit.reserved.item, async () => {
              signed[i] = await this.confirmAndSign(weighed.exit.reserved, prepared, plan);
              accepted.push(weighed);
            }),
          ),
        );
      } finally {
        clearTimeout(timer);
      }
      if (sumWeights(accepted) < needed || signal.aborted) {
        return undefined;
      }
      this.log.info(`Prepared ${accepted.length} exits that pay for the proof of epoch ${proof.epoch}`, {
        ...{ epoch: proof.epoch, toCheckpoint: proof.toCheckpoint, bundleId: bundle.id, needed },
        ...{ latencyIncome: current.offer.income, weight: sumWeights(accepted) },
        maxSpend: sumBigint(getSpends(accepted).map(({ maxSpend }) => maxSpend)),
      });
      const held = stack.move();
      return {
        proof: proofCall,
        exits: Object.values(signed),
        check: checkCall,
        confirm: () => canGo(accepted),
        [Symbol.dispose]: () => held.dispose(),
      };
    } finally {
      reserved.forEach(({ slot }) => slot[Symbol.dispose]());
      await Promise.all(reserved.map(({ reservation }) => reservation.end()));
    }
  }

  /**
   * Runs some exits after a proof that needs next to nothing from them, to know what each one earns and how much gas the
   * proof and its check take. Its plan does not leave this function, so that nobody can sign it.
   */
  private async estimate(
    guarded: GuardedProofDeps,
    args: ProofArgs,
    reserved: ReservedExit[],
    gas: Pick<GuardedProofGas, 'proof' | 'check'>,
    terms: GuardedTerms,
    plan: Plan,
  ): Promise<{ exits: PayingExit[]; gas: Pick<GuardedProofGas, 'proof' | 'check'> } | undefined> {
    const all = reserved.map(exit => ({ reserved: exit, minGasPayment: 0n, weight: 1n }));
    const submission = makeSubmission(guarded, args, all, 1n, terms, plan);
    const { proofCall, checkCall } = encodeSubmission(guarded, submission, args, gas);
    const { proof } = plan;
    const result = await this.deps.simulator.estimateGuarded(
      reserved.map(toCallAfterProof),
      toTransaction({ ...proof, ...proofCall }),
      toTransaction({ ...proof, ...checkCall }),
    );
    if (result.status === 'rejected') {
      this.logRejected(result.rejection, plan);
      return undefined;
    }
    const { proofGasUsed, checkGasUsed, prices } = result.value;
    return {
      exits: reserved.flatMap((exit, i) => {
        const price = prices[i];
        return price ? [toPayingExit(exit, price)] : [];
      }),
      gas: { proof: withMargin(proofGasUsed + FORWARDER_RESERVED_GAS), check: withMargin(checkGasUsed) },
    };
  }

  private logRejected({ code, message }: RelayRejection, { proof, bundle, state }: Plan): void {
    const context = { bundleId: bundle.id, block: state.block.number, code };
    this.log.verbose(`There are no exits that pay for the proof of epoch ${proof.epoch}: ${message}`, context);
  }

  /** Returns the requests that need the proof of their own block and can pay for it, up to a limit. */
  private async findPayingItems(terms: GuardedTerms, signal: AbortSignal): Promise<ProofWaitingItem[]> {
    const waiting = this.deps.worker
      .getWaitingForProof()
      .filter(({ id }) => this.canTake(id))
      .toSorted(compareByRelayTipDesc);
    const items: ProofWaitingItem[] = [];
    for (const item of waiting) {
      if (items.length >= MAX_CANDIDATES || signal.aborted) {
        break;
      }
      const candidate = await readCurrentCandidate(this.deps.tracker.requests, item.id, item.inclusionKey);
      if (!candidate || !hasFlag(candidate.payload.flags, RelayFlag.REQUIRE_PROVEN)) {
        continue;
      }
      const { core, inclusion } = candidate.request;
      const { deadline, executionAuthorityId } = unpackRelayTerms(core);
      const canPay = canPayForProof({ checkpoint: inclusion.checkpointNumber, deadline }, terms);
      // The guard only looks at the receipts of the first executor.
      if (canPay && executionAuthorityId === DEFAULT_EXECUTION_AUTHORITY_ID) {
        items.push(item);
      }
    }
    return items;
  }

  /** Returns the requests that wait for a proof, up to a limit, those with the highest tips. */
  private async findItems({
    proof: { toCheckpoint: number },
    bundle: { proposal },
    signal,
  }: Omit<Plan, 'state'>): Promise<ProofWaitingItem[]> {
    const { blockSource, worker } = this.deps;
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
      .toSorted(compareByRelayTipDesc);
    if (!proposal) {
      return waiting.slice(0, MAX_CANDIDATES);
    }
    const items: ProofWaitingItem[] = [];
    for (const item of waiting) {
      if (items.length >= MAX_CANDIDATES || signal.aborted) {
        break;
      }
      if (!item.waitsForCheckpoint || item.blockNumber! < startBlock || (await this.requiresProven(item))) {
        items.push(item);
      }
    }
    return items;
  }

  /** Returns whether the executor only runs the call of a request once its own block is proven. */
  private async requiresProven({ id, inclusionKey }: ProofWaitingItem): Promise<boolean> {
    const candidate = await readCurrentCandidate(this.deps.tracker.requests, id, inclusionKey);
    return candidate !== undefined && hasFlag(candidate.payload.flags, RelayFlag.REQUIRE_PROVEN);
  }

  /** Returns the state of the last L1 block for a bundle, or undefined if it is not the parent of its target. */
  private async getStateForBundle({ id, target, proposal }: PlannedBundle): Promise<CanonicalL1State | undefined> {
    const state = await this.deps.getL1State();
    const result = await toRelayResult(() => Promise.resolve(state.forTarget(target, proposal?.feeAssetPriceModifier)));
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
  private async accept<T>(item: ProofWaitingItem, step: () => Promise<T>): Promise<T | undefined> {
    const result = await toRelayResult(step);
    if (result.status === 'ok') {
      return result.value;
    }
    const { code, message } = result.rejection;
    const { id } = item;
    this.log.verbose(`Relay request ${id} cannot go with the proof that it waits for: ${message}`, { id, code });
    return undefined;
  }

  /**
   * Prepares some requests. If none is ready, but some only lack their arguments, waits for the first lookup that finds
   * them. One that is ready never waits for the others.
   */
  private async prepareAll(
    items: ProofWaitingItem[],
    plan: Plan,
    allowAtomic: (item: ProofWaitingItem) => boolean,
  ): Promise<ReadyExit[]> {
    const { lookups, startLookups } = this.deps;
    const { signal } = plan;
    let left = items;
    let hasStarted = false;
    while (true) {
      const withoutArgs: ProofWaitingItem[] = [];
      const ready = await Promise.all(
        left.map(item =>
          this.accept(item, () =>
            this.prepare(item, plan, () => withoutArgs.push(item), { allowAtomic: allowAtomic(item) }),
          ),
        ),
      );
      left = withoutArgs;
      if (ready.some(exit => exit !== undefined) || left.length === 0 || signal.aborted) {
        return compactArray(ready);
      }
      if (!hasStarted) {
        hasStarted = true;
        await execWithSignal(() => startLookups?.() ?? Promise.resolve(), signal).catch(() => {});
      }
      if (!left.some(({ id }) => lookups.hasFound(id))) {
        const end = lookups.getEarlyEnd(left.map(({ id }) => id));
        if (!end) {
          return [];
        }
        // Once nobody waits any longer, the next turn ends this.
        await execWithSignal(() => end, signal).catch(() => {});
      }
    }
  }

  /**
   * Builds the call of a request, and estimates what it earns. Reserves nothing.
   * @param onLookupNeeded - Called if its arguments were not found yet.
   */
  private async prepare(
    item: ProofWaitingItem,
    { state, expected, signal }: Plan,
    onLookupNeeded: () => void,
    options: AssembleCallOptions,
  ): Promise<ReadyExit> {
    const { tracker, reservations, assembler, witnessFinder, lookups, sender } = this.deps;
    const candidate = await readCurrentCandidate(tracker.requests, item.id, item.inclusionKey);
    if (!candidate) {
      throw stale('The request changed');
    }
    if (hasFlag(candidate.payload.flags, RelayFlag.RESOLVED_ARGS) && !lookups.hasFound(item.id)) {
      onLookupNeeded();
      throw new RelayRejectedError('lookup-failed', 'after-error', 'Its arguments were not found before the proof');
    }
    const terms = unpackRelayTerms(candidate.request.core);
    const account = reservations.getHistories().get(item.id.toString())?.account;
    const useAtomic = (await assembler.canUseAtomic?.(terms, candidate.payload, state, options)) ?? false;
    const mode: RelayExecutionMode = useAtomic ? 'execute-and-settle' : 'execute';
    // Read shared L1 values before computing witnesses.
    const [, netRelayTip] = await Promise.all([
      sender.estimateProfit({ terms, state, netRelayTip: terms.relayTip, mode }, account).then(unwrapRelayResult),
      computeNetRelayTip(terms, state),
      state.getExecutor(terms.executionAuthorityId),
    ]);
    const profit = unwrapRelayResult(await sender.estimateProfit({ terms, state, netRelayTip, mode }, account));
    signal.throwIfAborted();
    const projected = unwrapRelayResult(
      await assembler.assembleAfterProof(
        candidate,
        state,
        () => witnessFinder.findForCall(candidate, expected, state),
        inputs => lookups.getArgsAfterProof(item.id, inputs, state, expected),
        options,
      ),
    );
    return { item, candidate, projected, profit };
  }

  /**
   * Reserves the requests and an account for each one, in order, as long as they fit in the bundle and in its simulation.
   * One that does not fit does not stop a smaller one. Never throws. Whoever calls this has to end the reservations.
   * @returns Those with an account, and the others that only lack room or an account, both in the same order.
   */
  private async reserve(
    ready: ReadyExit[],
    maxGas: bigint,
    plan: Plan,
  ): Promise<{ reserved: ReservedExit[]; others: ReadyExit[] }> {
    const reserved: ReservedExit[] = [];
    const reads = new SharedPublisherReads();
    const others: ReadyExit[] = [];
    const rejectForRoom = (exit: ReadyExit, message: string): never => {
      others.push(exit);
      throw new RelayRejectedError('unavailable', 'new-state', message);
    };
    let gasLeft = maxGas;
    let bytesLeft = MAX_EXIT_DATA_BYTES;
    let spend = 0n;
    for (const [i, exit] of ready.entries()) {
      if (reserved.length >= MAX_BUNDLE_EXITS || plan.signal.aborted) {
        others.push(...ready.slice(i));
        break;
      }
      const slotted = await this.accept(exit.item, async () => {
        const tryReserveExit = async (candidateExit: ReadyExit) => {
          const { gasLimit, data } = candidateExit.projected.call;
          if (gasLimit > gasLeft || size(data) > bytesLeft) {
            return rejectForRoom(
              candidateExit,
              `The bundle has no room for ${gasLimit} more gas and ${size(data)} more bytes`,
            );
          }
          return (
            (await this.reserveOne(candidateExit, spend, reads, plan)) ??
            rejectForRoom(candidateExit, 'There is no free account')
          );
        };
        try {
          return await tryReserveExit(exit);
        } catch (err) {
          const canFallback =
            exit.projected.call.mode === 'execute-and-settle' &&
            err instanceof RelayRejectedError &&
            isBundleAtomicFallbackError(err);
          if (!canFallback) {
            throw err;
          }
          // Remove the atomic entry if rejectForRoom added it before retrying on legacy execute.
          if (others.at(-1) === exit) {
            others.pop();
          }
          const legacy = await this.prepare(exit.item, plan, () => {}, { allowAtomic: false });
          return await tryReserveExit(legacy);
        }
      });
      if (slotted) {
        const { gasLimit, data } = slotted.projected.call;
        reserved.push(slotted);
        gasLeft -= gasLimit;
        bytesLeft -= size(data);
        spend += gasLimit * slotted.slot.fees.maxFeePerGas;
      }
    }
    return { reserved, others };
  }

  /**
   * Returns undefined if there is no free account.
   * @param plannedSpend - The most that the exits before it can cost, in wei.
   * @param reads - What was read to reserve them.
   */
  private async reserveOne(
    exit: ReadyExit,
    plannedSpend: bigint,
    reads: SharedPublisherReads,
    { proof, bundle }: Plan,
  ): Promise<ReservedExit | undefined> {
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
        reads,
      });
      if (result.status === 'busy') {
        return undefined;
      }
      slot = unwrapRelayResult(result);
      return { ...exit, reservation, slot };
    } finally {
      if (!slot) {
        await reservation.end();
      }
    }
  }

  /**
   * Runs the exits after the proof, and signs those that can go. They keep their order.
   * @returns How many the simulation left out.
   */
  private async simulateAndSign(exits: ReservedExit[], plan: Plan, retry?: Set<string>): Promise<number> {
    const { proof, bundle, signal, state, stopSigning, signed } = plan;
    const simulated = await this.deps.simulator.simulateAfterProof(
      exits.map(toCallAfterProof),
      toTransaction(proof),
      signal,
      bundle.proposal,
    );
    if (simulated.status === 'rejected' && simulated.rejection.code === 'stale') {
      // Whoever asked for the exits needs others for the new block.
      this.log.verbose(`There are no exits for a proof: ${simulated.rejection.message}`, { block: state.block.number });
      return 0;
    }
    const results = unwrapRelayResult(simulated);
    if (retry) {
      for (const [i, result] of results.entries()) {
        if (
          result.status === 'rejected' &&
          result.rejection.code === 'unprofitable' &&
          exits[i].projected.call.mode === 'execute-and-settle'
        ) {
          retry.add(exits[i].item.id.toString());
        }
      }
      if (retry.size) {
        return 0;
      }
    }
    const dropped = results.filter(({ status }) => status === 'rejected').length;
    // Once nobody waits, the screening stops, and that would count as dropped too.
    if (!signal.aborted) {
      this.metrics.recordSimulated(results.length - dropped, dropped);
    }
    const timer = setTimeout(stopSigning, this.deps.signTimeoutMs ?? SIGN_TIMEOUT_MS);
    try {
      await Promise.all(
        exits.map((exit, i) =>
          this.accept(exit.item, async () => {
            signed[i] = await this.confirmAndSign(exit, unwrapRelayResult(results[i]), plan);
          }),
        ),
      );
    } finally {
      clearTimeout(timer);
    }
    return dropped;
  }

  private async confirmAndSign(
    { item, reservation, slot }: ReservedExit,
    prepared: PreparedBundledCall,
    { proof, bundle, signal }: Plan,
  ): Promise<SignedBundleTransaction> {
    const request = await reservation.mark();
    if (!request?.inclusion || !(await isMarkedRequestExecutable(request, item.inclusionKey, this.deps.blockSource))) {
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
}

/**
 * Reads what the proof is from the transaction that it would have alone.
 * @throws If the terms are not for that same proof.
 */
function readProofArgs({ forwarder }: GuardedProofDeps, { to, data }: PlannedProof, terms: GuardedTerms): ProofArgs {
  const [args, minimumNew] = decodeFunctionData({ abi: GUARDED_PROOF_ABI, data }).args;
  if (!forwarder.equals(EthAddress.fromString(to)) || args.end - minimumNew !== BigInt(terms.provenBefore)) {
    throw new Error('The proof does not go through the forwarder with all the checkpoints that are not proven');
  }
  return args;
}

function makeSubmission(
  { payee }: GuardedProofDeps,
  args: ProofArgs,
  exits: readonly { reserved: ReservedExit; minGasPayment: bigint; weight: bigint }[],
  needed: bigint,
  { offer, provenBefore }: GuardedTerms,
  { proof, bundle: { target } }: Plan,
): SubmissionPlan {
  const deadlines = offer.tips.map(({ deadline }) => deadline);
  return {
    targetBlock: target.number,
    parentHash: target.parent.hash,
    publisher: proof.sender.toString(),
    payee: payee.toString(),
    proofCallHash: keccak256(proof.data),
    provenBefore: BigInt(provenBefore),
    tipDeadline: deadlines.length > 0 ? Number(minBigint(...deadlines)) : 0,
    needed,
    exits: exits
      .map(({ reserved, minGasPayment, weight }) => ({
        requestId: reserved.item.id.toString(),
        minGasPayment,
        weight,
      }))
      .sort((a, b) => (a.requestId < b.requestId ? -1 : 1)),
  };
}

function encodeSubmission(
  { guard }: GuardedProofDeps,
  plan: SubmissionPlan,
  args: ProofArgs,
  gas: Pick<GuardedProofGas, 'proof' | 'check'>,
): { proofCall: PlannedCall; checkCall: PlannedCall } {
  const abi = SUBMISSION_GUARD_ABI;
  const toCall = (data: Hex, gasLimit: bigint) => ({ to: guard.toString(), data, gasLimit });
  return {
    proofCall: toCall(encodeFunctionData({ abi, functionName: 'submitProof', args: [plan, args] }), gas.proof),
    checkCall: toCall(encodeFunctionData({ abi, functionName: 'assertTips', args: [plan] }), gas.check),
  };
}

/** Returns whether a plan holds with the terms of now: it does not need more, and none of its exits is worth less. */
function isEnough(
  terms: GuardedTerms | undefined,
  exits: WeighedExit<PayingExit>[],
  needed: bigint,
  gas: GuardedProofGas,
): boolean {
  if (!terms || computeNeeded(terms, gas) > needed) {
    return false;
  }
  const current = weighExits(
    exits.map(({ exit }) => exit),
    terms,
  );
  return exits.every(({ exit, weight }) => current.some(other => other.exit === exit && other.weight >= weight));
}

function toPayingExit(reserved: ReservedExit, price: RelayPrice): PayingExit {
  const { item, candidate, projected } = reserved;
  const { terms } = projected.call;
  const { aztec: gasPayment } = price.gasPayment;
  return {
    id: item.id.toString(),
    checkpoint: candidate.request.inclusion.checkpointNumber,
    deadline: terms.deadline,
    owed: gasPayment + terms.relayTip,
    earnings: computeProfit(price, { cost: 0n }),
    minGasPayment: computeMinGasPayment(gasPayment),
    reserved,
  };
}

function toCallAfterProof({ projected, slot: { account: sender, fees, assertWorthIt } }: ReservedExit): CallAfterProof {
  return { projected, sender, fees, assertWorthIt };
}

/** What a transaction uses can be a little more in the block than in the simulation. */
function withMargin(gasUsed: bigint): bigint {
  return (gasUsed * 12n) / 10n;
}

function toTransaction({ sender, ...proof }: PlannedProof): RelayTransaction {
  const { to, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas } = proof;
  return { sender: sender.toString(), to, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas };
}

function isBundleAtomicFallbackError({ code }: RelayRejectedError): boolean {
  return (
    code === 'unavailable' ||
    code === 'spend-limit' ||
    code === 'insufficient-funds' ||
    code === 'unprofitable' ||
    code === 'fee-cap-too-low'
  );
}

function stale(message: string): RelayRejectedError {
  return new RelayRejectedError('stale', 'new-state', message);
}
