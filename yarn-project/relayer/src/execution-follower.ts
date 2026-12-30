import { type L1Attempt, isIrreversibleAttempt } from '@aztec-labs/ethereum/l1-attempts';
import { maxBigint } from '@aztec-labs/foundation/bigint';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { Logger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { RelayCodecError, type RelayDeployment, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { Hex } from 'viem';

import { aztecToWei } from './call-price.js';
import { describeError } from './errors.js';
import { readExecutionPayment } from './execution-payment.js';
import type { CanonicalL1State } from './l1-state.js';
import type { MessageWitnessFinder } from './message-witnesses.js';
import type { AccountUsage, ExecutionOutcome, RelaySenderMetrics } from './metrics.js';
import type { ProofLatency } from './proof-latency.js';
import type { RelayAttempts, RelayPublisherPool } from './publisher-pool.js';
import { RelayRejectedError } from './rejection.js';
import type { RelayerComponent, RelayerComponentHealth } from './relayer-service.js';
import type { RequestReservation, RequestReservations } from './request-reservations.js';
import type { RelayRequestStore } from './request-store.js';
import { type RelayCandidate, type RelayRequest, isIncluded } from './request.js';
import { isAttemptFor } from './work-keys.js';

const DEFAULT_POLL_INTERVAL_MS = 1000;
/** About 10 minutes. */
const OLD_ATTEMPT_BLOCKS = 50n;
const NO_FREE_ACCOUNT_WARNING_MS = 5 * 60 * 1000;

/** What the follower needs from the pool. */
type FollowedPool = Pick<RelayPublisherPool, 'getFreeAccounts' | 'getHeadNumber'> & {
  readonly attempts: Pick<RelayAttempts, 'getAttempts' | 'forget'>;
};

export type ExecutionFollowerDeps = {
  pool: FollowedPool;
  reservations: Pick<RequestReservations, 'getAttemptsById'> & {
    tryReserve: (id: Fr) => Pick<RequestReservation, 'end'> | undefined;
  };
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'get' | 'getExecutable' | 'closeExecution'> };
  /** Takes the state of the last L1 block. */
  getL1State: () => Promise<CanonicalL1State>;
  /** Finds the canonical payment witness of included requests to detect external atomic settlements and refunds. */
  witnessFinder?: Pick<MessageWitnessFinder, 'findPaymentWitness'>;
  /** Used to bound canonical settlement log scans by the L1 block where the request's checkpoint was proposed. */
  blockSource?: Pick<L2BlockSource, 'getCheckpointData'>;
  /** Needs to know what became of the transactions before they are forgotten. */
  inFlight: { recordOutcomes(id: Fr, attempts: L1Attempt[]): Promise<void> };
  metrics: Pick<RelaySenderMetrics, 'recordOutcome'>;
  /** Measures the executions after a proof, in the background. Unset if nobody wants that. */
  latency?: Pick<ProofLatency, 'start' | 'stop' | 'add'>;
  dateProvider: DateProvider;
  log: Logger;
  pollIntervalMs?: number;
};

/** What L1 says about a request across storage receipts, canonical atomic settlements, and refunds. */
type Execution = {
  status: 'none' | 'reversible' | 'final';
  /** True when the request was executed (by storage receipt or nonzero-payee settlement). False for refunds. */
  wasExecuted: boolean;
  /** Realized execution income for our matching successful attempt, in wei. Zero for refunds or others' executions. */
  income: bigint;
  /** Transaction hash of our verified successful execution attempt, when income belongs to it. */
  attributedHash?: Hex;
};

const NOT_EXECUTED: Execution = { status: 'none', wasExecuted: false, income: 0n };

/**
 * Follows the transactions that execute requests until their outcome is final, and warns about accounts that need the
 * operator. Reports each outcome in the metrics, closes the requests that were executed, by this relayer or by another,
 * and deletes from the journal what is no longer needed.
 *
 * The journal keeps a transaction that failed for good until the store says that its request is over, since that is how
 * the worker knows not to try it again. The mark in the store stays on every request that was executed or failed, because
 * whoever settles them needs it.
 *
 * The transactions for another vault stay in the journal, since the open store does not have their requests. The worker
 * needs to know which ones failed if the operator goes back to that vault.
 */
export class ExecutionFollower implements RelayerComponent {
  public readonly name = 'execution-follower';

  private running: RunningPromise | undefined;
  private deployment: RelayDeployment | undefined;
  /** Failed transactions that are already in the metrics, but still in the journal. */
  private readonly reported = new Set<Hex>();
  /** Nonces with an old transaction that the operator knows about. */
  private readonly warnedNonces = new Set<string>();
  private lastFreeAccountAt = 0;
  private hasWarnedAccounts = false;
  private isFailing = false;
  private lastError: RelayerComponentHealth['lastError'];

  constructor(private readonly deps: ExecutionFollowerDeps) {}

  public start(deployment: RelayDeployment): Promise<void> {
    const { pool, latency, dateProvider, log, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS } = this.deps;
    this.deployment = deployment;
    latency?.start();
    // The metrics start at zero with the process. What failed for good before is not counted twice, but a failure that
    // became final while the node was down is not counted at all, nor is anything of another vault from before.
    pool.attempts
      .getAttempts()
      .filter(attempt => isIrreversibleAttempt(attempt) && (hasFailed(attempt) || !isAttemptFor(attempt, deployment)))
      .forEach(({ hash }) => this.reported.add(hash));
    this.lastFreeAccountAt = dateProvider.now();
    this.isFailing = false;
    this.running = new RunningPromise(
      () => this.runPass(),
      log,
      pollIntervalMs,
      err => this.onError(err),
    );
    this.running.start();
    return Promise.resolve();
  }

  public async stop(): Promise<void> {
    await this.running?.stop();
    await this.deps.latency?.stop();
  }

  public getHealth(): RelayerComponentHealth {
    return { isWorking: !this.isFailing, lastError: this.lastError };
  }

  /** Looks at the journal now, without waiting for the next poll. */
  public async sync(): Promise<void> {
    await this.running?.trigger();
  }

  private async runPass(): Promise<void> {
    this.checkAccounts();
    let state: Promise<CanonicalL1State> | undefined;
    const getState = () => (state ??= this.deps.getL1State());
    for (const [id, attempts] of this.deps.reservations.getAttemptsById()) {
      const final = attempts.filter(isIrreversibleAttempt);
      if (final.length > 0) {
        await this.finish(Fr.fromHexString(id), final, getState);
      }
    }
    if (this.isFailing) {
      this.isFailing = false;
      this.deps.log.info('Following the executions of the relayer again after an error');
    }
  }

  /** Reports the final outcomes of the transactions of a request, and forgets the ones that nobody needs. */
  private async finish(id: Fr, attempts: L1Attempt[], getState: () => Promise<CanonicalL1State>): Promise<void> {
    const { pool, reservations, tracker, inFlight, metrics, latency, log } = this.deps;
    // The worker counts the transactions of a request while it sends another one.
    const reservation = reservations.tryReserve(id);
    if (!reservation) {
      return;
    }
    try {
      const request = await tracker.requests.get(id);
      const isOfOtherVault = !this.deployment || !isAttemptFor(attempts[0], this.deployment);
      const isOver = !isOfOtherVault && (!request || isClosed(request));
      const pending = attempts.filter(({ hash }) => !this.reported.has(hash));
      if (pending.length === 0 && !isOver) {
        return;
      }
      const state = request && pending.length > 0 ? await getState() : undefined;
      // An RPC that lags could miss the execution of someone else.
      const head = pool.getHeadNumber();
      if (state && (head === undefined || state.block.number < head)) {
        return;
      }
      const execution = request && state ? await this.readExecution(request, attempts, state) : NOT_EXECUTED;
      const wasIncluded = attempts.some(attempt => getMinedStatus(attempt) === 'success');
      // The final block is read apart from the one in the journal, so it can be a little behind.
      if (execution.status === 'reversible' || (request && wasIncluded && execution.status === 'none')) {
        return;
      }

      // The store forgets what the request needed once it is closed.
      const executed = pending.find(attempt => getMinedStatus(attempt) === 'success');
      const candidate = latency && executed && (await this.getCandidate(id));

      // Before the report, so that all of it is tried again if the store fails.
      if (execution.status === 'final') {
        await tracker.requests.closeExecution([id]);
      }
      const canForget = isOver || execution.status === 'final';
      const forgotten = attempts
        .filter(attempt => !isOfOtherVault && (canForget || !hasFailed(attempt)))
        .map(({ hash }) => hash);
      await inFlight.recordOutcomes(id, attempts);
      await pool.attempts.forget(forgotten);

      for (const attempt of pending) {
        const outcome = getOutcome(attempt, execution.status === 'final' && execution.wasExecuted && !wasIncluded);
        const cost = attempt.state.type === 'mined' ? attempt.state.cost : 0n;
        const isAttributed =
          outcome === 'included' &&
          (execution.attributedHash === undefined || execution.attributedHash === attempt.hash);
        const income = isAttributed ? execution.income : 0n;
        metrics.recordOutcome(outcome, { cost, income });
        this.reported.add(attempt.hash);
        const context = { id, hash: attempt.hash, outcome, cost, income };
        if (hasFailed(attempt)) {
          log.warn(`L1 transaction ${attempt.hash} for relay request ${id} failed for good`, context);
        } else {
          log.info(`L1 transaction ${attempt.hash} for relay request ${id} is final`, context);
        }
      }
      forgotten.forEach(hash => this.reported.delete(hash));
      if (candidate) {
        latency.add(candidate, executed.hash);
      }
    } finally {
      await reservation.end();
    }
  }

  /** Returns what a request needed. It is only for the metrics, so an error does not stop the rest. */
  private async getCandidate(id: Fr): Promise<RelayCandidate | undefined> {
    try {
      return await this.deps.tracker.requests.getExecutable(id);
    } catch (err) {
      this.deps.log.verbose(`Could not read relay request ${id} to measure it: ${describeError(err)}`, { id });
      return undefined;
    }
  }

  /** Warns about what only the operator can solve. The balances are up to the pool. */
  private checkAccounts(): void {
    const { pool, dateProvider, log } = this.deps;
    const now = dateProvider.now();
    if (pool.getFreeAccounts().length > 0) {
      this.lastFreeAccountAt = now;
      this.hasWarnedAccounts = false;
    } else if (!this.hasWarnedAccounts && now - this.lastFreeAccountAt >= NO_FREE_ACCOUNT_WARNING_MS) {
      this.hasWarnedAccounts = true;
      log.warn('No L1 account of the relayer has been free for minutes. Add more accounts if it goes on', {
        lastFreeAccountAt: this.lastFreeAccountAt,
      });
    }

    const old = getUnresolvedAttempts(pool).filter(({ age }) => age >= OLD_ATTEMPT_BLOCKS);
    const nonces = new Map(old.map(({ attempt, age }) => [`${attempt.sender}:${attempt.nonce}`, { attempt, age }]));
    for (const [key, { attempt, age }] of nonces) {
      if (!this.warnedNonces.has(key)) {
        const { hash, sender, nonce } = attempt;
        log.warn(`An L1 transaction of ${sender} was not mined, and can still be until its nonce is used`, {
          hash,
          sender,
          nonce,
          blocks: age,
        });
        this.warnedNonces.add(key);
      }
    }
    [...this.warnedNonces].filter(key => !nonces.has(key)).forEach(key => this.warnedNonces.delete(key));
  }

  private async readExecution(
    request: RelayRequest,
    attempts: L1Attempt[],
    state: CanonicalL1State,
  ): Promise<Execution> {
    const terms = unpackRelayTerms(request.core);
    const executor = await state.getExecutor(terms.executionAuthorityId);
    if (!executor) {
      return NOT_EXECUTED;
    }
    const storageStatus = await state.getExecution(executor, request.id);
    if (storageStatus !== 'none') {
      const payment = await readExecutionPayment(request.id, terms, state);
      const successful = attempts.find(attempt => getMinedStatus(attempt) === 'success');
      const attributed = successful && payment?.payee.equals(successful.payee) ? successful.hash : undefined;
      return {
        status: storageStatus,
        wasExecuted: true,
        income: attributed ? (payment?.amount ?? 0n) : 0n,
        attributedHash: attributed,
      };
    }

    if (!isIncluded(request) || !this.deps.witnessFinder) {
      return NOT_EXECUTED;
    }
    let witness;
    try {
      witness = await this.deps.witnessFinder.findPaymentWitness(request, state);
    } catch (err) {
      if (err instanceof RelayRejectedError || err instanceof RelayCodecError) {
        return NOT_EXECUTED;
      }
      throw err;
    }
    if (!(await state.isConsumed(witness))) {
      return NOT_EXECUTED;
    }
    if (!(await state.isConsumedFinalized(witness))) {
      return { status: 'reversible', wasExecuted: false, income: 0n };
    }
    // Finalized consumption closes the request even if the RPC has pruned the transaction.
    const successful = attempts.find(attempt => getMinedStatus(attempt) === 'success');
    if (successful?.state.type === 'mined') {
      const { blockNumber, blockHash } = successful.state;
      const match = await state
        .getAtomicExecutionAtTx(request.id, request.core.app, executor, successful.hash, blockNumber, blockHash)
        .catch(err => {
          this.deps.log.warn(`Cannot attribute payment for relay request ${request.id}: ${describeError(err)}`);
          return undefined;
        });
      if (match?.status === 'found') {
        const { settlement } = match.event;
        const isOurs = settlement.payee.equals(successful.payee);
        const income = isOurs ? aztecToWei(settlement.gasPayment + settlement.netRelayTip, state.ethPerFeeAsset) : 0n;
        return { status: 'final', wasExecuted: true, income, attributedHash: successful.hash };
      }
      return { status: 'final', wasExecuted: false, income: 0n };
    }
    const checkpoint = await this.deps.blockSource?.getCheckpointData({ number: request.inclusion.checkpointNumber });
    if (checkpoint) {
      try {
        const match = await state.getCanonicalSettlement(request.id, request.core.app, checkpoint.l1.blockNumber);
        if (match.status === 'found') {
          // Nonzero payee is an external atomic execution ('lost'); zero payee is a refund (closes work with 0 income).
          return { status: 'final', wasExecuted: !match.event.payee.isZero(), income: 0n };
        }
      } catch {
        // History unavailable: finalized consumption still closes execution work without falsely attributing execution.
      }
    }
    return { status: 'final', wasExecuted: false, income: 0n };
  }

  private onError(err: unknown): void {
    const message = `Could not follow the executions of the relayer: ${describeError(err)}`;
    if (!this.isFailing) {
      this.deps.log.warn(`Will keep trying. ${message}`);
    }
    this.isFailing = true;
    this.lastError = { message, timestamp: this.deps.dateProvider.now() };
  }
}

/** Returns how the accounts of a pool are doing, or undefined if it is not running. */
export function getAccountUsage(
  pool: Pick<RelayPublisherPool, 'isRunning' | 'attempts' | 'getFreeAccounts' | 'getHeadNumber'>,
): AccountUsage | undefined {
  if (!pool.isRunning) {
    return undefined;
  }
  const ages = getUnresolvedAttempts(pool).map(({ age }) => age);
  return { freeAccounts: pool.getFreeAccounts().length, unresolvedAge: Number(maxBigint(0n, ...ages)) };
}

/** Returns the transactions whose nonce is unused, or none while the last L1 block is not known. */
function getUnresolvedAttempts(
  pool: Pick<FollowedPool, 'attempts' | 'getHeadNumber'>,
): { attempt: L1Attempt; age: bigint }[] {
  const head = pool.getHeadNumber();
  if (head === undefined) {
    return [];
  }
  return pool.attempts
    .getAttempts()
    .filter(({ state }) => state.type === 'missed' || state.type === 'live')
    .map(attempt => ({ attempt, age: head - attempt.target.blockNumber }));
}

function getOutcome(attempt: L1Attempt, wasExecutedByOther: boolean): ExecutionOutcome {
  if (getMinedStatus(attempt) === 'success') {
    return 'included';
  } else if (wasExecutedByOther) {
    return 'lost';
  }
  return hasFailed(attempt) ? 'reverted' : 'missed';
}

function getMinedStatus({ state }: L1Attempt): 'success' | 'reverted' | undefined {
  return state.type === 'mined' ? state.status : undefined;
}

function hasFailed(attempt: L1Attempt): boolean {
  return getMinedStatus(attempt) === 'reverted';
}

/** Returns whether nobody can execute a request any more, as far as the store knows. */
function isClosed({ expired, payload }: RelayRequest): boolean {
  return expired || (payload.status === 'unavailable' && payload.reason === 'closed');
}
