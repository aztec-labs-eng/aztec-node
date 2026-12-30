import { maxBigint } from '@aztec-labs/foundation/bigint';
import { maxBy } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { Logger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { type DateProvider, executeTimeout } from '@aztec-labs/foundation/timer';
import {
  type RelayCore,
  type RelayDeployment,
  RelayFlag,
  computeLedgerMessageLeaf,
  hasFlag,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { RevertCode } from '@aztec-labs/stdlib/avm';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { PublicSimulationOutput, Tx, TxHash } from '@aztec-labs/stdlib/tx';

import type { RelayPayment } from './call-price.js';
import { describeError } from './errors.js';
import type { ExecutionPolicy } from './execution-policy.js';
import type { CanonicalL1State } from './l1-state.js';
import { RelayRejectedError, type RelayResult, toRelayResult } from './rejection.js';
import type { RelayerComponent, RelayerComponentHealth } from './relayer-service.js';
import { capturePayloadFields, findRequests, indexTransactionDebits } from './request-capture.js';
import type { CapturedPayload } from './request-store.js';
import type { FullTxSource } from './request-tracker.js';
import { type PendingCandidate, type PendingRelayRequest, needsProofOfOwnBlock } from './request.js';

const DEFAULT_POLL_INTERVAL_MS = 1000;

/** Transactions to read from the pool at a time, to see if they have requests. */
const MAX_LOADS_PER_PASS = 100;
/** Transactions to read from the pool in an L2 slot. */
const MAX_LOADS_PER_SLOT = 2000;
/** Transactions with requests to remember. */
const MAX_TRANSACTIONS = 64;
/** Most simulations to start in an L2 slot, however many transactions there are. */
const MAX_SIMULATIONS_PER_SLOT = 16;
/** Those of them that are only for transactions that are about to be paid for. */
const RESERVED_SIMULATIONS = 4;
/** How long to wait for a simulation. The next one does not start before it ends in any case. */
const DEFAULT_SIMULATION_TIMEOUT_MS = 5000;
/** How long a simulation can be trusted if there is no other L2 block. */
const MAX_SIMULATION_AGE_MS = 4000;
/** How long to use the prices of an L1 block to decide which requests to simulate. */
const MAX_L1_STATE_AGE_MS = 12_000;
/** Times that the node can fail to simulate a transaction before the relayer leaves it for when a block has it. */
const MAX_FAILURES = 2;

/** The transactions that no block has yet. */
export interface PendingTxSource extends Pick<FullTxSource, 'getTxByHashFromPool'> {
  /** Returns the hashes of the transactions that can go in the next block. */
  getPendingTxHashes(): Promise<TxHash[]>;
  getTxStatus(txHash: TxHash): Promise<'pending' | 'mined' | 'deleted' | undefined>;
  /**
   * Runs the whole public part of a transaction after the last L2 block. Throws if no block could include it, such as if
   * one of its nullifiers is already used.
   */
  simulate(tx: Tx): Promise<Pick<PublicSimulationOutput, 'revertReason' | 'txEffect'>>;
  /** Returns the L2 slot of the current time. */
  getSlotNow(): number;
}

/** The request of a pending transaction, with its payload as the store keeps it. */
export type FoundPendingRequest = PendingCandidate & { captured: CapturedPayload };

/** A transaction with requests that this relayer could execute. */
type PendingTransaction = {
  readonly txHash: TxHash;
  /** The highest of its requests. */
  readonly relayTip: bigint;
  /** Order in which it was found. */
  readonly order: number;
  requests: FoundPendingRequest[];
  /** The last simulation that worked. The requests cannot be executed without one. */
  checked?: { blockHash: string; atMs: number };
  failures: number;
};

export type PendingRequestsDeps = {
  txSource: PendingTxSource;
  /** The L2 chain of the node. */
  blockSource: Pick<L2BlockSource, 'getL2Tips'>;
  /** IDs of the executors in the vault that the relayer uses. */
  executionAuthorityIds: number[];
  /** Says which requests the relayer executes. */
  policy: ExecutionPolicy;
  /** Whether what the relayer has at risk and to settle leaves room for new executions. If not, nothing is simulated. */
  canExecuteNew: () => boolean;
  /** Whether a request could pay enough for its execution at the current prices. */
  isWorthIt: (core: RelayCore) => Promise<boolean>;
  dateProvider: DateProvider;
  log: Logger;
  pollIntervalMs?: number;
  simulationTimeoutMs?: number;
};

/**
 * Finds the requests of transactions that are in the mempool, and checks what they would do in the next L2 block. A
 * transaction is simulated once when it is found, and again right before its request is paid for.
 *
 * Anyone can fill the mempool, so what this does in an L2 slot has a limit, and so does what it remembers. A transaction
 * that does not pass a check, or for which there is no room, is left for when a block has it.
 */
export class PendingRequests implements RelayerComponent {
  public readonly name = 'pending-requests';

  private deployment: RelayDeployment | undefined;
  private running: RunningPromise | undefined;
  private stopping = new AbortController();
  /** Hashes of the pending transactions that were already looked at. */
  private seen = new Set<string>();
  private readonly transactions = new Map<string, PendingTransaction>();
  private nextOrder = 0;
  /** Whether the next simulation is for the transaction that has waited for longest, instead of the highest tip. */
  private isTurnOfOldest = false;
  private work = { slot: -1, simulations: 0, loads: 0 };
  /** Settles when the last simulation ends, whether or not anybody still waits for it. */
  private lastSimulation: Promise<unknown> = Promise.resolve();
  private isFailing = false;
  private lastError: RelayerComponentHealth['lastError'];

  constructor(private readonly deps: PendingRequestsDeps) {}

  public start(deployment: RelayDeployment): Promise<void> {
    this.deployment = deployment;
    this.stopping = new AbortController();
    this.seen.clear();
    this.transactions.clear();
    this.isFailing = false;
    this.running = new RunningPromise(
      () => this.runPass(),
      this.deps.log,
      this.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      err => this.onError(err),
    );
    this.running.start();
    return Promise.resolve();
  }

  public async stop(): Promise<void> {
    this.stopping.abort();
    await this.running?.stop();
    this.transactions.clear();
  }

  public getHealth(): RelayerComponentHealth {
    return { isWorking: !this.isFailing, lastError: this.lastError };
  }

  /** Revisit even transactions previously ignored by the old rules. Keep the slot's work limits. */
  public resetTiming(): void {
    this.seen.clear();
    this.transactions.clear();
    this.isFailing = false;
  }

  /** Looks at the mempool now, without waiting for the next poll. */
  public async sync(): Promise<void> {
    await this.running?.trigger();
  }

  /** Returns the requests that passed all the checks when they were found. */
  public getRequests(): FoundPendingRequest[] {
    return [...this.transactions.values()].flatMap(({ requests, checked }) => (checked ? requests : []));
  }

  /** Returns a request if its transaction was still pending and valid the last time that this looked. */
  public getRequest(id: Fr, txHash: TxHash): FoundPendingRequest | undefined {
    const transaction = this.transactions.get(txHash.toString());
    return transaction?.checked && transaction.requests.find(({ request }) => request.id.equals(id));
  }

  /**
   * Checks again that a transaction can go in the next block and that it leaves a request there. Call it right before
   * the relayer signs, and again before it sends what it signed.
   * @throws RelayRejectedError if it is not so, or if that is not known.
   */
  public async confirm(id: Fr, txHash: TxHash): Promise<void> {
    const { txSource, blockSource, dateProvider } = this.deps;
    const transaction = this.transactions.get(txHash.toString());
    if (!transaction || !this.getRequest(id, txHash)) {
      throw stale(`Transaction ${txHash} is no longer in the mempool`);
    }
    const last = (await blockSource.getL2Tips()).proposed.hash;
    const { checked } = transaction;
    if (checked?.blockHash !== last || dateProvider.now() - checked.atMs > MAX_SIMULATION_AGE_MS) {
      if (!this.takeWork('simulations', MAX_SIMULATIONS_PER_SLOT)) {
        throw stale('There were too many simulations in this L2 slot');
      }
      await this.check(transaction);
      if (!this.getRequest(id, txHash)) {
        throw new RelayRejectedError('invalid-request', 'never', `Transaction ${txHash} no longer has the request`);
      }
    }
    // The pool can know of a block after the chain does, or before it, so both have to agree.
    if ((await txSource.getTxStatus(txHash)) !== 'pending') {
      throw stale(`Transaction ${txHash} is no longer pending`);
    }
    if ((await blockSource.getL2Tips()).proposed.hash !== transaction.checked?.blockHash) {
      throw stale(`There was another L2 block while transaction ${txHash} was checked`);
    }
  }

  private async runPass(): Promise<void> {
    const { policy } = this.deps;
    if (!policy.usesMempool) {
      return;
    }
    const { rules } = policy;
    const hashes = await this.deps.txSource.getPendingTxHashes();
    if (rules !== policy.rules) {
      return;
    }
    const pending = new Map<string, TxHash>(hashes.map(hash => [hash.toString(), hash]));
    this.seen = new Set([...this.seen].filter(key => pending.has(key)));
    [...this.transactions.keys()].filter(key => !pending.has(key)).forEach(key => this.transactions.delete(key));

    const found = [...pending].filter(([key]) => !this.seen.has(key)).slice(0, MAX_LOADS_PER_PASS);
    for (const [key, hash] of found) {
      if (this.stopping.signal.aborted) {
        return;
      }
      if (!this.deps.canExecuteNew() || !this.takeWork('loads', MAX_LOADS_PER_SLOT)) {
        break;
      }
      const tx = await this.deps.txSource.getTxByHashFromPool(hash, { includeProof: false });
      const requests = tx ? await this.readRequests(tx) : [];
      // A timing update invalidates this pass, including any partially filtered transaction.
      if (rules !== policy.rules) {
        return;
      }
      this.seen.add(key);
      if (requests.length > 0) {
        this.add(hash, requests);
      }
    }
    await this.checkNew();
    if (this.isFailing) {
      this.isFailing = false;
      this.deps.log.info('Looking for relay requests in the mempool again after an error');
    }
  }

  /** Simulates transactions that were not simulated yet, while there is work left for this slot. */
  private async checkNew(): Promise<void> {
    while (!this.stopping.signal.aborted && this.deps.canExecuteNew()) {
      const waiting = [...this.transactions.values()].filter(({ checked }) => !checked);
      const next = maxBy(waiting, ({ relayTip, order }) => (this.isTurnOfOldest ? -order : relayTip));
      if (!next || !this.takeWork('simulations', MAX_SIMULATIONS_PER_SLOT - RESERVED_SIMULATIONS)) {
        return;
      }
      this.isTurnOfOldest = !this.isTurnOfOldest;
      await this.check(next).catch(err => {
        if (!(err instanceof RelayRejectedError)) {
          throw err;
        }
      });
    }
  }

  /** Remembers a transaction, unless there are too many that pay more. */
  private add(txHash: TxHash, requests: FoundPendingRequest[]): void {
    const relayTip = maxBigint(...requests.map(({ request }) => unpackRelayTerms(request.core).relayTip));
    const order = this.nextOrder++;
    this.transactions.set(txHash.toString(), { txHash, relayTip, order, requests, failures: 0 });
    if (this.transactions.size > MAX_TRANSACTIONS) {
      const lowest = maxBy([...this.transactions.values()], ({ relayTip }) => -relayTip)!;
      this.transactions.delete(lowest.txHash.toString());
    }
  }

  /** Reads the requests that a transaction could issue and that this relayer could execute, without running anything. */
  private async readRequests(tx: Tx): Promise<FoundPendingRequest[]> {
    const { executionAuthorityIds, policy, isWorthIt, dateProvider, log } = this.deps;
    const deployment = this.deployment!;
    const effects = { revertCode: RevertCode.OK };
    const now = BigInt(Math.floor(dateProvider.now() / 1000));
    const found: FoundPendingRequest[] = [];
    for (const { id, core, payloadFields } of indexTransactionDebits(tx, effects, deployment, log).values()) {
      const { deadline, executionAuthorityId } = unpackRelayTerms(core);
      const isForThisRelayer = executionAuthorityIds.includes(executionAuthorityId);
      const waitsForBlock = policy.getTiming(core.app) !== 'mempool';
      if (core.payloadHash.isZero() || deadline < now || !isForThisRelayer || waitsForBlock) {
        continue;
      }
      const { captured, payload } = capturePayloadFields({ id, core }, payloadFields, tx.txHash, log);
      // The rest needs a block, or a proof.
      if (!payload || needsProofOfOwnBlock(payload) || hasFlag(payload.flags, RelayFlag.RESOLVED_ARGS)) {
        continue;
      }
      const { status } = await toRelayResult(() => Promise.resolve(policy.assertAllows({ app: core.app, payload })));
      if (status === 'ok' && (await isWorthIt(core))) {
        const request: PendingRelayRequest = {
          id,
          core,
          messageHash: computeLedgerMessageLeaf(id, deployment),
          txHash: tx.txHash,
          anchorTimestamp: tx.data.constants.anchorBlockHeader.globalVariables.timestamp,
        };
        found.push({ request, payload, captured });
      }
    }
    return found;
  }

  /**
   * Simulates a transaction, and keeps the requests that it leaves in its effects. Forgets it if there are none.
   * @throws RelayRejectedError if the node could not tell.
   */
  private async check(transaction: PendingTransaction): Promise<void> {
    const { txSource, blockSource, dateProvider, log } = this.deps;
    const { txHash } = transaction;
    const key = txHash.toString();
    const blockHash = (await blockSource.getL2Tips()).proposed.hash;
    const atMs = dateProvider.now();
    const tx = await txSource.getTxByHashFromPool(txHash, { includeProof: false });
    if (!tx) {
      this.transactions.delete(key);
      return;
    }
    let output: Awaited<ReturnType<PendingTxSource['simulate']>>;
    try {
      output = await this.simulate(tx);
    } catch (err) {
      // It can be the fault of the transaction or of the node. In the second case, another one may work.
      transaction.checked = undefined;
      if (++transaction.failures >= MAX_FAILURES) {
        this.transactions.delete(key);
      }
      const message = `Cannot simulate L2 transaction ${txHash}: ${describeError(err)}`;
      log.verbose(message, { txHash });
      throw new RelayRejectedError('unavailable', 'new-state', message);
    }
    transaction.requests = await this.findIssued(tx, output, transaction.requests);
    if (transaction.requests.length === 0) {
      log.verbose(`L2 transaction ${txHash} would not leave its relay requests in a block`, { txHash });
      this.transactions.delete(key);
      return;
    }
    transaction.failures = 0;
    transaction.checked = { blockHash, atMs };
  }

  /** Returns the requests that are in the effects of a transaction, with the message that pays for each. */
  private async findIssued(
    tx: Tx,
    { revertReason, txEffect }: Awaited<ReturnType<PendingTxSource['simulate']>>,
    requests: FoundPendingRequest[],
  ): Promise<FoundPendingRequest[]> {
    if (revertReason || !txEffect.revertCode.isOK()) {
      return [];
    }
    const { log } = this.deps;
    const deployment = this.deployment!;
    const issued = (await findRequests(txEffect, deployment, log)).requests;
    const debits = indexTransactionDebits(tx, txEffect, deployment, log);
    return requests.filter(
      ({ request: { id, core, messageHash } }) =>
        issued.some(other => other.id.equals(id) && other.messageHash.equals(messageHash)) &&
        capturePayloadFields({ id, core }, debits.get(id.toString())?.payloadFields, tx.txHash, log).captured.status ===
          'available',
    );
  }

  /** Simulates a transaction once the previous simulation ends, and gives up on it if that takes too long. */
  private simulate(tx: Tx): ReturnType<PendingTxSource['simulate']> {
    const { txSource, simulationTimeoutMs = DEFAULT_SIMULATION_TIMEOUT_MS } = this.deps;
    const previous = this.lastSimulation;
    const run = async (signal: AbortSignal) => {
      await previous;
      signal.throwIfAborted();
      this.stopping.signal.throwIfAborted();
      return await txSource.simulate(tx);
    };
    return executeTimeout(
      signal => {
        const simulation = run(signal);
        this.lastSimulation = simulation.catch(() => {});
        return simulation;
      },
      simulationTimeoutMs,
      'simulation of an L2 transaction',
    );
  }

  /** Counts some work, or returns false if there was as much as the limit in this slot. */
  private takeWork(kind: 'simulations' | 'loads', limit: number): boolean {
    const slot = this.deps.txSource.getSlotNow();
    if (slot !== this.work.slot) {
      this.work = { slot, simulations: 0, loads: 0 };
    }
    if (this.work[kind] >= limit) {
      return false;
    }
    this.work[kind]++;
    return true;
  }

  private onError(err: unknown): void {
    const message = `Could not look for relay requests in the mempool: ${describeError(err)}`;
    if (!this.isFailing) {
      this.deps.log.warn(`Will keep trying. ${message}`);
    }
    this.isFailing = true;
    this.lastError = { message, timestamp: this.deps.dateProvider.now() };
  }
}

/** Returns a check of whether a request could pay for its execution, with an L1 block that is a few seconds old at most. */
export function createWorthCheck(
  getL1State: () => Promise<CanonicalL1State>,
  checkPayment: (payment: RelayPayment) => Promise<RelayResult<void>>,
  dateProvider: DateProvider,
): (core: RelayCore) => Promise<boolean> {
  let last: { state: CanonicalL1State; atMs: number } | undefined;
  return async core => {
    if (!last || dateProvider.now() - last.atMs > MAX_L1_STATE_AGE_MS) {
      last = { state: await getL1State(), atMs: dateProvider.now() };
    }
    const terms = unpackRelayTerms(core);
    const result = await checkPayment({ terms, state: last.state, netRelayTip: terms.relayTip });
    return result.status === 'ok';
  };
}

function stale(message: string): RelayRejectedError {
  return new RelayRejectedError('stale', 'new-state', message);
}
