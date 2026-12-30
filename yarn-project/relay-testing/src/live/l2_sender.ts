import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import type { Logger } from '@aztec-labs/foundation/log';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { type MinedTxReceipt, Tx, TxStatus } from '@aztec-labs/stdlib/tx';

import { LiveTestError } from './errors.js';
import type { L2Attempt, LiveJournal } from './journal.js';
import { type PollOptions, poll } from './poll.js';

/** An operation whose transaction is being made. */
type OpenOperation = { name: string; content: string; wasSent: boolean; cutoff?: number };

/**
 * Makes sure that each L2 transaction is in the journal before a node gets it. A wallet has to use {@link node}, which
 * only takes transactions that are part of an operation.
 *
 * An operation gets a second transaction only when the first one reverted, cannot be in the chain any more, or the node
 * refuses it. **Each operation has to be one that the chain accepts only once**, such as the consumption of a message, a
 * request with its ID, or a deployment, or that changes nothing the second time. Then it does not matter if the chain
 * gets both.
 */
export class L2Sender {
  /** What the wallet has to use as its node. */
  public readonly node: AztecNode;

  private open: OpenOperation | undefined;

  constructor(
    private readonly inner: AztecNode,
    private readonly journal: LiveJournal,
    private readonly options: PollOptions,
    private readonly log: Logger,
  ) {
    this.node = new Proxy(inner, {
      get: (target, property) => {
        if (property === 'sendTx') {
          return (tx: Tx) => this.saveAndDeliver(tx);
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /** Sends again all that a reorg or a process that stopped left out of the chain, if it still can be in it. */
  public async recover(): Promise<void> {
    for (const [name, operation] of this.journal.operations) {
      if (operation.chain === 'l2' && !operation.included?.isFinal && operation.attempts.length > 0) {
        await this.follow(name);
      }
    }
  }

  /**
   * Does something on L2 once, no matter how many times this is called with the same name.
   * @param content - All that decides what the transaction does, to notice another one with the same name.
   * @param sendTx - Makes the transaction and sends it with the wallet, without waiting for it.
   * @returns The receipt of the transaction that did it, which is in a checkpoint.
   */
  public async send(
    name: string,
    content: string,
    sendTx: () => Promise<unknown>,
    cutoff?: number,
  ): Promise<MinedTxReceipt> {
    const saved = this.journal.getL2Operation(name);
    if (saved && saved.content !== content) {
      throw new LiveTestError('journal', `The journal has another transaction for ${name}, so this was not sent.`);
    }
    const receipt = saved && saved.attempts.length > 0 ? await this.follow(name) : undefined;
    if (receipt?.hasExecutionSucceeded()) {
      return receipt;
    }

    const operation: OpenOperation = { name, content, cutoff, wasSent: false };
    this.open = operation;
    try {
      await sendTx();
    } finally {
      this.open = undefined;
    }
    const attempt = operation.wasSent && this.journal.getL2Operation(name)?.attempts.at(-1);
    if (!attempt) {
      throw new Error(`No transaction was sent for ${name}`);
    }
    const sent = await this.follow(name);
    if (!sent?.hasExecutionSucceeded()) {
      const reason = sent ? 'reverted' : 'cannot be in the chain any more';
      throw new LiveTestError('reverted', `L2 transaction ${attempt.hash} for ${name} ${reason}. Run this again.`);
    }
    return sent;
  }

  private async saveAndDeliver(tx: Tx): Promise<void> {
    if (!this.open || this.open.wasSent) {
      throw new Error('The wallet sent an L2 transaction that is not part of an operation');
    }
    const { name, content, cutoff } = this.open;
    if (cutoff !== undefined && Date.now() >= cutoff) {
      throw new LiveTestError('refused', 'The wave cutoff passed while preparing the request. Resume to drain it.');
    }
    const hash = tx.getTxHash();
    const attempt: L2Attempt = {
      hash,
      expiresAt: tx.data.expirationTimestamp,
      anchorBlockHash: await tx.data.constants.anchorBlockHeader.hash(),
    };
    // The bytes first, so that the journal never has a transaction without them.
    await this.journal.saveTransaction(hash.toString(), tx.toBuffer());
    const attempts = [...(this.journal.getL2Operation(name)?.attempts ?? []), attempt];
    await this.journal.saveOperation(name, { chain: 'l2', content, attempts });
    this.open.wasSent = true;
    this.log.info(`Sending L2 transaction ${hash} for ${name}`, { txHash: hash, expiresAt: attempt.expiresAt });
    let refusal: string | undefined;
    try {
      refusal = await this.deliver(tx);
    } catch (err) {
      // What follows it sends it again.
      this.log.warn(`Could not send L2 transaction ${hash} for ${name}: ${describeErrorWithoutUrls(err)}`, {
        txHash: hash,
      });
    }
    if (refusal) {
      throw new LiveTestError('not_included', `The node does not take the L2 transaction for ${name}: ${refusal}`);
    }
  }

  /**
   * Returns why a transaction is not valid, if the node does not take it because of that. The answer to an earlier try can
   * be lost, so it asks again. Any other failure is thrown, since the transaction can still get to the chain.
   */
  private async deliver(tx: Tx): Promise<string | undefined> {
    try {
      await this.inner.sendTx(tx);
      return undefined;
    } catch (err) {
      const receipt = await this.inner.getTxReceipt(tx.getTxHash());
      if (!receipt.isDropped()) {
        return undefined;
      }
      const validity = await this.inner.isValidTx(tx);
      if (validity.result === 'invalid') {
        return validity.reason.join(', ');
      }
      throw err;
    }
  }

  /**
   * Waits until the last transaction of an operation is in a checkpoint, sending its same bytes again if needed.
   * @returns Its receipt, or the one of an earlier transaction that got to the chain after all. It is undefined if it
   * cannot be in the chain any more, or the node refuses it.
   */
  private async follow(name: string): Promise<MinedTxReceipt | undefined> {
    const { attempts, content, included: before } = this.journal.getL2Operation(name)!;
    const { hash, expiresAt, anchorBlockHash } = attempts.at(-1)!;
    let wasSent = false;
    const { receipt } = await poll(`L2 transaction ${hash} for ${name}`, this.options, async () => {
      for (const earlier of attempts.slice(0, -1)) {
        const receipt = await this.inner.getTxReceipt(earlier.hash);
        if (receipt.isMined() && receipt.status !== TxStatus.PROPOSED && receipt.hasExecutionSucceeded()) {
          return { receipt };
        }
      }
      // The receipt goes last: if the chain was past the expiration before it, and it is not there, it never will be.
      const tip = await this.inner.getBlockData('checkpointed');
      const anchor = await this.inner.getBlockData(anchorBlockHash);
      const receipt = await this.inner.getTxReceipt(hash);
      if (receipt.isMined()) {
        return receipt.status === TxStatus.PROPOSED ? undefined : { receipt };
      }
      if (receipt.isPending()) {
        return undefined;
      }
      if (before?.isFinal) {
        throw new Error(`The node does not have L2 transaction ${before.hash}, which was final`);
      }
      const tx = Tx.fromBuffer(await this.journal.readTransaction(hash.toString()));
      const anchorNumber = tx.data.constants.anchorBlockHeader.getBlockNumber();
      if (!anchor && (!tip || tip.header.getBlockNumber() < anchorNumber)) {
        throw new Error(`The node does not have L2 block ${anchorNumber} yet`);
      }
      if (!anchor || (tip && tip.header.globalVariables.timestamp > expiresAt)) {
        return { receipt: undefined };
      }
      if (!wasSent) {
        const refusal = await this.deliver(tx);
        if (refusal) {
          this.log.warn(`The node does not take L2 transaction ${hash} for ${name} again: ${refusal}`, {
            txHash: hash,
          });
          return { receipt: undefined };
        }
        wasSent = true;
      }
      return undefined;
    });
    const included = receipt?.hasExecutionSucceeded()
      ? {
          hash: receipt.txHash.toString(),
          blockNumber: BigInt(receipt.blockNumber),
          isFinal: receipt.status === TxStatus.FINALIZED,
        }
      : undefined;
    await this.journal.saveOperation(name, { chain: 'l2', content, attempts, included });
    return receipt;
  }
}
