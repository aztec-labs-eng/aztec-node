import { BlockNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { createLogger } from '@aztec-labs/foundation/log';
import type { BlockData } from '@aztec-labs/stdlib/block';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { mockTx } from '@aztec-labs/stdlib/testing';
import {
  BlockHeader,
  DroppedTxReceipt,
  GlobalVariables,
  MinedTxReceipt,
  type MinedTxStatus,
  PendingTxReceipt,
  type Tx,
  TxExecutionResult,
  TxStatus,
} from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';

import { LiveJournal } from './journal.js';
import { L2Sender } from './l2_sender.js';
import { makeLiveConfig, makeTemporaryDirectory } from './test/config.js';

const OPTIONS = { timeoutS: 30, pollingIntervalS: 0.01 };
/** Only for what never gets into a block. It looks at least once, however slow the machine is. */
const SHORT_WAIT = { ...OPTIONS, timeoutS: 0.2 };

/** A chain with one block on which all the transactions are built, whose rules the tests change. */
class FakeNode {
  public timestamp = 1000n;
  public hasAnchor = true;
  public blockNumber = 6;
  public status: MinedTxStatus = TxStatus.CHECKPOINTED;
  /** What happens to the transactions that the node gets. */
  public mode: 'includes' | 'reverts' | 'refuses' | 'fails' | 'loses' | 'includes-without-answer' = 'includes';
  public readonly delivered: string[] = [];
  private readonly outcomes = new Map<string, TxExecutionResult>();
  private readonly anchor = BlockHeader.random({ blockNumber: BlockNumber(5) });

  public async makeTx(seed: number): Promise<Tx> {
    const tx = await mockTx(seed, { anchorBlockHeader: this.anchor });
    tx.data.expirationTimestamp = 2000n;
    return tx;
  }

  /** Puts a transaction in the chain, whoever sent it. */
  public include(hash: string): void {
    this.outcomes.set(hash, TxExecutionResult.SUCCESS);
  }

  public isValidTx() {
    return this.mode === 'fails'
      ? Promise.reject(new Error('HTTP 503'))
      : Promise.resolve(
          this.mode === 'refuses'
            ? { result: 'invalid' as const, reason: ['Invalid tx'] }
            : { result: 'valid' as const },
        );
  }

  /** Takes a transaction out of the chain. */
  public drop(hash: string): void {
    this.outcomes.delete(hash);
  }

  public sendTx(tx: Tx): Promise<void> {
    const hash = tx.getTxHash().toString();
    if (this.mode === 'refuses') {
      return Promise.reject(new Error('Invalid tx, says https://user:secret@node.test'));
    }
    if (this.mode === 'fails') {
      return Promise.reject(new Error('HTTP 503 from https://user:secret@node.test'));
    }
    this.delivered.push(hash);
    if (this.mode !== 'loses') {
      this.outcomes.set(hash, this.mode === 'reverts' ? TxExecutionResult.REVERTED : TxExecutionResult.SUCCESS);
    }
    return this.mode === 'includes-without-answer' ? Promise.reject(new Error('Timeout')) : Promise.resolve();
  }

  public async getTxReceipt(hash: ReturnType<Tx['getTxHash']>) {
    const result = this.outcomes.get(hash.toString());
    if (result === undefined) {
      return new DroppedTxReceipt(hash);
    }
    const block = [await this.anchor.hash(), BlockNumber(6), SlotNumber(1), 0, EpochNumber(1), undefined] as const;
    return new MinedTxReceipt(hash, this.status, result, 1n, ...block);
  }

  public getBlockData(query: unknown): Promise<BlockData | undefined> {
    if (query !== 'checkpointed') {
      return Promise.resolve(this.hasAnchor ? ({ header: this.anchor } as BlockData) : undefined);
    }
    const header = BlockHeader.empty({
      globalVariables: GlobalVariables.empty({
        timestamp: this.timestamp,
        blockNumber: BlockNumber(this.blockNumber),
      }),
    });
    return Promise.resolve({ header } as BlockData);
  }
}

describe('sender of the L2 transactions of a live test', () => {
  let node: FakeNode;
  let directory: Awaited<ReturnType<typeof makeTemporaryDirectory>>;
  let journal: LiveJournal;
  let seed: number;

  const log = createLogger('relay-testing:test');
  const makeSender = (options = OPTIONS) => {
    const inner = mock<AztecNode>({
      sendTx: tx => node.sendTx(tx),
      getTxReceipt: hash => node.getTxReceipt(hash) as never,
      getBlockData: query => node.getBlockData(query),
      isValidTx: () => node.isValidTx(),
    });
    return new L2Sender(inner, journal, options, log);
  };

  /** Returns a sender with only what is on disk, as another process has. */
  const restart = async (options = OPTIONS) => {
    journal.close();
    journal = await LiveJournal.open(directory.path);
    return makeSender(options);
  };

  /** Sends an operation as a wallet does, which makes another transaction each time. */
  const send = (sender: L2Sender, name = 'claim', content = 'claim 1') =>
    sender.send(name, content, async () => sender.node.sendTx(await node.makeTx(seed++)));

  const getAttempts = () => journal.getL2Operation('claim')!.attempts.map(({ hash }) => hash.toString());

  beforeEach(async () => {
    node = new FakeNode();
    seed = 1;
    directory = await makeTemporaryDirectory();
    journal = await LiveJournal.create(directory.path, makeLiveConfig());
  });

  afterEach(async () => {
    journal.close();
    await directory[Symbol.asyncDispose]();
  });

  it('does each operation once, however many times it is asked for', async () => {
    const { txHash } = await send(makeSender());
    expect((await send(await restart())).txHash).toEqual(txHash);
    expect(node.delivered).toEqual([txHash.toString()]);
    await expect(send(makeSender(), 'claim', 'claim 2')).rejects.toThrow('another transaction for claim');
  });

  it('does not deliver or journal a new request after the wave cutoff', async () => {
    const sender = makeSender();
    const tx = await node.makeTx(seed++);
    await expect(sender.send('late', 'late', () => sender.node.sendTx(tx), Date.now() - 1)).rejects.toThrow('cutoff');
    expect(node.delivered).toEqual([]);
    expect(journal.getL2Operation('late')).toBeUndefined();
  });

  it('only sends what is part of an operation', async () => {
    const sender = makeSender();
    const tx = await node.makeTx(1);
    await expect(sender.node.sendTx(tx)).rejects.toThrow('not part of an operation');
    const sendTwo = async () => {
      await sender.node.sendTx(tx);
      await sender.node.sendTx(await node.makeTx(2));
    };
    await expect(sender.send('claim', 'claim 1', sendTwo)).rejects.toThrow('not part of an operation');
    await expect(sender.send('other', 'other', () => Promise.resolve())).rejects.toThrow('No transaction was sent');
    expect(node.delivered).toEqual([tx.getTxHash().toString()]);
  });

  it('takes a transaction that the node has, even if it did not answer', async () => {
    node.mode = 'includes-without-answer';
    const { txHash } = await send(makeSender());
    expect(node.delivered).toEqual([txHash.toString()]);
  });

  it('sends the same bytes again when a node loses the transaction', async () => {
    node.mode = 'loses';
    await expect(send(makeSender(SHORT_WAIT))).rejects.toThrow('Run this again');
    node.mode = 'includes';
    const sender = await restart();
    await sender.recover();
    await send(sender);
    expect(getAttempts()).toHaveLength(1);
    expect(new Set(node.delivered)).toEqual(new Set(getAttempts()));
  });

  it('sends the same bytes again after a reorg', async () => {
    const { txHash } = await send(makeSender());
    node.drop(txHash.toString());
    const sender = await restart();
    await sender.recover();
    expect((await send(sender)).txHash).toEqual(txHash);
    expect(node.delivered).toEqual([txHash.toString(), txHash.toString()]);
  });

  it.each([
    ['expired', () => (node.timestamp = 2001n)],
    ['lost the block that it was built on', () => (node.hasAnchor = false)],
  ])('makes another transaction once the first one %s', async (_name, change) => {
    node.mode = 'loses';
    await expect(send(makeSender(SHORT_WAIT))).rejects.toThrow('Run this again');
    change();
    // Nobody asks for the operation here, so this only finds out that there is nothing to send.
    await (await restart()).recover();
    expect(getAttempts()).toHaveLength(1);

    node.mode = 'includes';
    const { txHash } = await send(makeSender());
    expect(getAttempts()).toHaveLength(2);
    expect(getAttempts()[1]).toBe(txHash.toString());
  });

  it('makes another transaction after one that reverted', async () => {
    node.mode = 'reverts';
    await expect(send(makeSender())).rejects.toMatchObject({ reason: 'reverted' });
    node.mode = 'includes';
    await send(await restart());
    expect(getAttempts()).toHaveLength(2);
  });

  it('sends the same bytes again when a node fails, which does not say that it refuses them', async () => {
    node.mode = 'fails';
    const error = await send(makeSender(SHORT_WAIT)).catch(err => err);
    expect(error.message).toContain('Run this again');
    expect(error.message).not.toContain('secret');
    await expect((await restart(SHORT_WAIT)).recover()).rejects.toThrow('Run this again');
    node.mode = 'includes';
    await send(makeSender());
    expect(getAttempts()).toHaveLength(1);
  });

  it('finds an earlier transaction that got to the chain after all', async () => {
    node.mode = 'loses';
    await expect(send(makeSender(SHORT_WAIT))).rejects.toThrow('Run this again');
    node.mode = 'refuses';
    await expect(send(await restart())).rejects.toThrow('Invalid tx');
    const [first, second] = getAttempts();
    expect(second).toBeDefined();

    node.include(first);
    await (await restart()).recover();
    expect(journal.getL2Operation('claim')!.included?.hash).toBe(first);
    expect((await send(makeSender())).txHash.toString()).toBe(first);
    expect(getAttempts()).toHaveLength(2);
  });

  it('does not do again what is final, if the node does not have it', async () => {
    node.status = TxStatus.FINALIZED;
    const { txHash } = await send(makeSender());
    node.drop(txHash.toString());
    node.hasAnchor = false;
    await expect(send(await restart(SHORT_WAIT))).rejects.toThrow('Run this again');
    expect(getAttempts()).toHaveLength(1);
    expect(journal.getL2Operation('claim')!.included).toBeDefined();
  });

  it('waits for a node that is behind the block that a transaction was built on', async () => {
    node.mode = 'loses';
    await expect(send(makeSender(SHORT_WAIT))).rejects.toThrow('Run this again');
    node.mode = 'includes';
    node.hasAnchor = false;
    node.blockNumber = 4;
    await expect(send(await restart(SHORT_WAIT))).rejects.toThrow('Run this again');
    expect(getAttempts()).toHaveLength(1);
  });

  it('tells why the node refuses a transaction, without its URL', async () => {
    node.mode = 'refuses';
    const error = await send(makeSender()).catch(err => err);
    expect(error.message).toContain('Invalid tx');
    expect(error.message).not.toContain('secret');
    node.mode = 'includes';
    await send(await restart());
    expect(getAttempts()).toHaveLength(1);
  });

  it('waits for a transaction that is in the pool', async () => {
    const pending = jest.spyOn(node, 'getTxReceipt');
    pending.mockImplementationOnce(hash => Promise.resolve(new PendingTxReceipt(hash, undefined) as never));
    await send(makeSender());
    expect(node.delivered).toHaveLength(1);
  });
});
