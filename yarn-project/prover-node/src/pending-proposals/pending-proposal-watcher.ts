import { RollupAbi } from '@aztec-foundation/l1-artifacts';

import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { LruSet } from '@aztec-labs/foundation/collection';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import type { Checkpoint } from '@aztec-labs/stdlib/checkpoint';
import { type Hex, createPublicClient, fallback, http, isHex } from 'viem';

import {
  type ExpectedProposal,
  type PendingProposal,
  type PendingProposalContext,
  PendingProposalRejectedError,
  getExpectedProposal,
  mayPropose,
  readPendingProposal,
} from './pending-proposal.js';

const POLL_INTERVAL_MS = 500;
/** Longest wait for each answer of an L1 node. A later one is of no use for the next L1 block. */
const REQUEST_TIMEOUT_MS = 2000;
/** More than an L1 block with all its calldata, or a transaction with all the blobs that a block can have. */
const MAX_ANSWER_BYTES = 10 * 1024 * 1024;
/** Most transactions to read in each poll. There is normally one, and another while it is being replaced. */
const MAX_CANDIDATES = 3;
const MAX_REJECTED = 100;

export type PendingProposalWatcherDeps = PendingProposalContext & {
  /** See {@link createPendingProposalClient}. */
  client: Pick<ViemPublicClient, 'getBlock' | 'readContract' | 'request'>;
  /** Called after each change of the proposal. Must not throw. */
  onChange?: (proposal: PendingProposal | undefined) => void;
  pollIntervalMs?: number;
  log?: Logger;
};

/** Returns a client that gives up on an L1 node that is slow, or that answers too much. */
export function createPendingProposalClient(
  { l1RpcUrls, l1ChainId }: { l1RpcUrls: string[]; l1ChainId: number },
  { timeoutMs = REQUEST_TIMEOUT_MS, maxAnswerBytes = MAX_ANSWER_BYTES } = {},
): ViemPublicClient {
  const options = { batch: false, timeout: timeoutMs, retryCount: 0, maxResponseBodySize: maxAnswerBytes };
  return createPublicClient({
    chain: createEthereumChain(l1RpcUrls, l1ChainId).chainInfo,
    transport: fallback(
      l1RpcUrls.map(url => http(url, options)),
      { retryCount: 0 },
    ),
    ccipRead: false,
  });
}

/**
 * Looks for the signed proposal of one checkpoint among the transactions that wait for the next L1 block. It asks for the
 * pending block, and then for the signed bytes of the transaction, with its blobs. Many L1 nodes do not give one of those,
 * and then there is no proposal. Nothing that a node answers is taken without checking it against the checkpoint.
 *
 * Sends no requests until it starts, nor after it stops.
 */
export class PendingProposalWatcher {
  private readonly log: Logger;
  private readonly poller: RunningPromise;
  private readonly rejected = new LruSet<Hex>(MAX_REJECTED);
  private expected: ExpectedProposal | undefined;
  private proposal: PendingProposal | undefined;
  private isStopped = false;
  private lastProblem: string | undefined;

  constructor(
    private readonly checkpoint: Checkpoint,
    private readonly deps: PendingProposalWatcherDeps,
  ) {
    this.log = deps.log ?? createLogger('prover-node:pending-proposal-watcher');
    this.poller = new RunningPromise(() => this.poll(), this.log, deps.pollIntervalMs ?? POLL_INTERVAL_MS);
  }

  public start(): void {
    this.poller.start();
  }

  public async stop(): Promise<void> {
    this.isStopped = true;
    this.proposal = undefined;
    await this.poller.stop();
  }

  /** Returns the proposal that the last poll found. It can have landed or been replaced since. */
  public getProposal(): PendingProposal | undefined {
    return this.proposal;
  }

  /** Asks L1 again, and returns the proposal if it still waits for the next block, on the same parent. Never throws. */
  public async refresh(): Promise<PendingProposal | undefined> {
    if (this.isStopped) {
      return undefined;
    }
    // Rejects if the watcher stops meanwhile, which leaves no proposal.
    await this.poller.trigger().catch(() => {});
    return this.proposal;
  }

  private async poll(): Promise<void> {
    let proposal: PendingProposal | undefined;
    try {
      this.expected ??= await getExpectedProposal(this.checkpoint);
      proposal = await this.find(this.expected);
    } catch (err) {
      this.report(`L1 did not answer: ${describeErrorWithoutUrls(err)}`);
    }
    if (this.isStopped || proposal?.hash === this.proposal?.hash) {
      return;
    }
    this.proposal = proposal;
    const { number: checkpointNumber } = this.checkpoint;
    if (proposal) {
      const { hash, sender, nonce } = proposal;
      this.log.info(`Found the pending proposal of checkpoint ${checkpointNumber}`, { hash, sender, nonce });
    } else {
      this.log.verbose(`The proposal of checkpoint ${checkpointNumber} is not pending any more`, { checkpointNumber });
    }
    this.deps.onChange?.(proposal);
  }

  private async find(expected: ExpectedProposal): Promise<PendingProposal | undefined> {
    const { client, rollup } = this.deps;
    const reads = [
      client.getBlock({ blockTag: 'pending', includeTransactions: true }),
      client.readContract({ address: rollup.toString(), abi: RollupAbi, functionName: 'archive' }),
    ] as const;
    // If one fails, the other could still send requests to more L1 nodes after the watcher stops.
    await Promise.allSettled(reads);
    const [block, parentArchive] = await Promise.all(reads);
    if (parentArchive !== this.checkpoint.header.lastArchiveRoot.toString()) {
      this.report('L1 does not have its parent as the last checkpoint');
      return undefined;
    }
    const candidates = block.transactions
      .filter(transaction => mayPropose(transaction, expected, rollup) && !this.rejected.has(transaction.hash))
      .slice(0, MAX_CANDIDATES);
    const known = candidates.find(({ hash }) => hash === this.proposal?.hash);
    if (known) {
      return this.proposal;
    }
    for (const { hash } of candidates) {
      const proposal = await this.read(hash, expected);
      if (proposal) {
        return proposal;
      }
    }
    if (candidates.length === 0) {
      this.report('the pending block of the L1 node does not have it');
    }
    return undefined;
  }

  private async read(hash: Hex, expected: ExpectedProposal): Promise<PendingProposal | undefined> {
    const serializedTransaction = await this.getSignedTransaction(hash);
    if (!serializedTransaction) {
      this.report('the L1 node does not give its signed bytes');
      return undefined;
    }
    try {
      return await readPendingProposal(hash, serializedTransaction, expected, this.deps);
    } catch (err) {
      if (err instanceof PendingProposalRejectedError) {
        this.rejected.add(hash);
      }
      this.report(describeErrorWithoutUrls(err));
      return undefined;
    }
  }

  private async getSignedTransaction(hash: Hex): Promise<Hex | undefined> {
    const request: (args: { method: 'eth_getRawTransactionByHash'; params: [Hex] }) => Promise<unknown> =
      this.deps.client.request;
    const answer = await request({ method: 'eth_getRawTransactionByHash', params: [hash] });
    return isHex(answer) && answer.length > 2 ? answer : undefined;
  }

  /** Logs why there is no proposal, once for each reason in a row. */
  private report(problem: string): void {
    if (problem !== this.lastProblem) {
      this.lastProblem = problem;
      const checkpointNumber = this.checkpoint.number;
      this.log.verbose(`No pending proposal of checkpoint ${checkpointNumber}: ${problem}`, { checkpointNumber });
    }
  }
}
