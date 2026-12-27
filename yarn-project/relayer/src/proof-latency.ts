import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { minBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { execWithSignal } from '@aztec-labs/foundation/timer';
import { RelayFlag, hasFlag } from '@aztec-labs/relay-lib';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import { type Hex, parseAbiItem } from 'viem';

import { describeError } from './errors.js';
import { type LocationSource, MessageLocator } from './message-locator.js';
import type { ProofLatencyMetrics } from './metrics.js';
import type { RelayCandidate } from './request.js';

const PROOF_EVENT = parseAbiItem('event L2ProofVerified(uint256 indexed checkpointNumber, address indexed proverId)');

/** Most L1 blocks to look for a proof in, which is more than the rollup waits for one. */
const MAX_SEARCH_BLOCKS = 1000n;

/** Most executions that wait to be measured. The others are not. */
const MAX_PENDING = 64;
const DEFAULT_TIMEOUT_MS = 30_000;

export type ProofLatencyDeps = {
  l1Client: Pick<ViemPublicClient, 'getLogs' | 'getTransactionReceipt'>;
  rollup: EthAddress;
  /** The L2 chain of the node. */
  blockSource: LocationSource & Pick<L2BlockSource, 'getBlockData' | 'getCheckpointData'>;
  metrics: Pick<ProofLatencyMetrics, 'record'>;
  log: Logger;
  /** Most time for an execution. */
  timeoutMs?: number;
};

/**
 * Measures how long the proofs that executions needed took, and how long the executions took after them. Reads from L1
 * only twice for each execution of the relayer, in the background and one after another, so that a slow RPC delays nobody.
 * Where each one was in its block is only in the logs.
 */
export class ProofLatency {
  private readonly locator: MessageLocator;
  private pending: { candidate: RelayCandidate; hash: Hex }[] = [];
  private running: Promise<void> | undefined;
  private stopping = new AbortController();

  constructor(private readonly deps: ProofLatencyDeps) {
    this.locator = new MessageLocator(deps.blockSource);
  }

  public start(): void {
    this.stopping = new AbortController();
  }

  /** Stops without waiting for what is not measured yet. */
  public async stop(): Promise<void> {
    this.stopping.abort();
    this.pending = [];
    await this.running;
  }

  /**
   * Measures a final execution later, if it needed a proof. Never throws.
   * @param hash - The L1 transaction that executed the request.
   */
  public add(candidate: RelayCandidate, hash: Hex): void {
    if (this.stopping.signal.aborted || this.pending.length >= MAX_PENDING) {
      return;
    }
    this.pending.push({ candidate, hash });
    this.running ??= this.measurePending();
  }

  private async measurePending(): Promise<void> {
    for (let next = this.pending.shift(); next; next = this.pending.shift()) {
      await this.measure(next.candidate, next.hash);
    }
    // Together with the last look at the list, so that nothing is added in between.
    this.running = undefined;
  }

  /** Measures a final execution now. Never throws. */
  public async measure(candidate: RelayCandidate, hash: Hex): Promise<void> {
    const { log, timeoutMs = DEFAULT_TIMEOUT_MS } = this.deps;
    const { id } = candidate.request;
    const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(timeoutMs)]);
    try {
      await execWithSignal(() => this.tryMeasure(candidate, hash, signal), signal);
    } catch (err) {
      log.verbose(`Could not measure the proof that relay request ${id} needed: ${describeError(err)}`, { id });
    }
  }

  private async tryMeasure(candidate: RelayCandidate, hash: Hex, signal: AbortSignal): Promise<void> {
    const { metrics, log } = this.deps;
    const { id } = candidate.request;
    const checkpoint = await this.getLastCheckpoint(candidate);
    if (!checkpoint) {
      return;
    }
    const execution = await this.deps.l1Client.getTransactionReceipt({ hash });
    const proof = await this.findProof(checkpoint, execution.blockNumber);
    if (!proof) {
      log.verbose(`Did not find the proof that relay request ${id} needed`, { id, ...checkpoint });
      return;
    }
    if (signal.aborted) {
      return;
    }
    metrics.record(
      Number(proof.blockNumber - checkpoint.l1BlockNumber),
      Number(execution.blockNumber - proof.blockNumber),
    );
    log.info(`Relay request ${id} was executed after the proof of checkpoint ${proof.checkpointNumber}`, {
      id,
      checkpointNumber: checkpoint.number,
      checkpointL1Block: checkpoint.l1BlockNumber,
      proofL1Block: proof.blockNumber,
      proofTxIndex: proof.transactionIndex,
      executionL1Block: execution.blockNumber,
      executionTxIndex: execution.transactionIndex,
    });
  }

  /** Returns the last checkpoint that had to be proven, and the L1 block that has it. */
  private async getLastCheckpoint({
    request,
    payload,
  }: RelayCandidate): Promise<{ number: CheckpointNumber; l1BlockNumber: bigint } | undefined> {
    const { blockSource } = this.deps;
    const requestTx = await this.locator.getRequestTx(request);
    const txs = hasFlag(payload.flags, RelayFlag.REQUIRE_PROVEN) ? [requestTx] : [];
    for (const reference of payload.messages) {
      txs.push((await this.locator.locate(reference, requestTx)).tx);
    }
    const blocks = await Promise.all(
      txs.map(({ l2BlockNumber }) => blockSource.getBlockData({ number: l2BlockNumber })),
    );
    const number = Math.max(...blocks.map(block => block?.checkpointNumber ?? 0));
    if (number <= 0) {
      return undefined;
    }
    const checkpoint = await blockSource.getCheckpointData({ number: CheckpointNumber(number) });
    return checkpoint && { number: checkpoint.checkpointNumber, l1BlockNumber: checkpoint.l1.blockNumber };
  }

  /** Returns the first proof that covers a checkpoint, up to an L1 block. */
  private async findProof({ number, l1BlockNumber }: { number: number; l1BlockNumber: bigint }, lastBlock: bigint) {
    const logs = await this.deps.l1Client.getLogs({
      address: this.deps.rollup.toString(),
      event: PROOF_EVENT,
      fromBlock: l1BlockNumber,
      toBlock: minBigint(lastBlock, l1BlockNumber + MAX_SEARCH_BLOCKS),
      strict: true,
    });
    const log = logs.find(({ args }) => args.checkpointNumber >= BigInt(number));
    return log && { ...log, checkpointNumber: log.args.checkpointNumber };
  }
}
