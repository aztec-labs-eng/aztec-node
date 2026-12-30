import type { L1AttemptJournal } from '@aztec-labs/ethereum/l1-attempts';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type PromiseWithResolvers, promiseWithResolvers } from '@aztec-labs/foundation/promise';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import { type Hex, numberToHex, parseGwei } from 'viem';

import type { AssembledRelayCall } from '../call-assembler.js';
import type { RelayPayment } from '../call-price.js';
import type { L1Fees } from '../l1-state.js';
import type { PreparedRelayCall } from '../prepared-call.js';
import type { RelayRejection } from '../rejection.js';
import type {
  RelaySendQuote,
  RelaySendResult,
  RelaySendSlot,
  RelaySender,
  ReserveOptions,
  SendOutcome,
} from '../relay-sender.js';
import { getExecutionWorkKey } from '../request-reservations.js';
import type { RelayRequestStore } from '../request-store.js';
import type { FakeL1 } from './fake_l1.js';

const FEES = { maxFeePerGas: parseGwei('10'), maxPriorityFeePerGas: parseGwei('1') };

/**
 * What a sender does with a call:
 * - `lands`: sends a transaction that is mined in the next block.
 * - `reverts`: the same, but the transaction reverts.
 * - `misses`: sends a transaction that no block has, in any of the blocks of `window`.
 * - `fails-before-signing`, `fails-after-signing`: throws. In the second case the transaction is mined.
 * - `hangs-before-signing`, `hangs-after-signing`: stops there, as if the process had crashed, until it is released.
 * - `forgets-to-record`: says that it sent the transaction, but did not record it.
 */
export type SendBehavior =
  | 'lands'
  | 'reverts'
  | 'misses'
  | 'fails-before-signing'
  | 'fails-after-signing'
  | 'hangs-before-signing'
  | 'hangs-after-signing'
  | 'forgets-to-record';

/** Sends calls to a fake L1. Uses a real journal in the way that a sender has to. */
export class FakeSender implements RelaySender {
  public behavior: SendBehavior = 'lands';
  /** Rejects requests with a lower tip. */
  public minTip = 0n;
  /** Rejects calls before simulating them. */
  public rejection: RelayRejection | undefined;
  /** Fees that require a second simulation on the same account. */
  public shorterFees?: L1Fees;
  /** Calls that it was asked to send, whatever became of them. */
  public readonly calls: { id: string; account: EthAddress; hash?: Hex }[] = [];
  /** What it says about the transactions that it sends. */
  public outcome: SendOutcome = 'accepted-privately';
  /** In how many blocks each transaction can be. */
  public window = 1;
  private readonly leased = new Set<string>();
  /** Resolves once a call hangs. */
  public readonly hanging: PromiseWithResolvers<void> = promiseWithResolvers<void>();
  private readonly released: PromiseWithResolvers<void> = promiseWithResolvers<void>();
  private static hashCount = 0;

  constructor(
    private readonly accounts: EthAddress[],
    private readonly journal: L1AttemptJournal,
    private readonly tracker: { readonly requests: RelayRequestStore },
    private readonly l1: FakeL1,
    private readonly deployment: RelayDeployment,
  ) {}

  private hang(): Promise<void> {
    this.hanging.resolve();
    return this.released.promise;
  }

  /** Lets the calls that hang go on. */
  public release(): void {
    this.released.resolve();
  }

  /** Takes an account for good, as another part of the relayer can do for a while. */
  public occupy(account: EthAddress): void {
    this.leased.add(account.toString());
  }

  public getFreeAccounts(): EthAddress[] {
    return this.accounts.filter(
      account => !this.leased.has(account.toString()) && this.journal.getSenderStatus(account).type === 'available',
    );
  }

  public canUseAnyAccount(): boolean {
    return this.getFreeAccounts().length > 0;
  }

  public canUseAccount(): boolean {
    return true;
  }

  public checkPayment({ netRelayTip }: RelayPayment): ReturnType<RelaySender['checkPayment']> {
    const rejection: RelayRejection = { code: 'unprofitable', retry: 'new-state', message: 'The tip is too low' };
    return Promise.resolve(
      netRelayTip < this.minTip ? { status: 'rejected', rejection } : { status: 'ok', value: undefined },
    );
  }

  public tryReserve(
    _call: AssembledRelayCall,
    { account: only }: ReserveOptions = {},
  ): ReturnType<RelaySender['tryReserve']> {
    if (this.rejection) {
      return Promise.resolve({ status: 'rejected', rejection: this.rejection });
    }
    // Never the last one if it can choose, so that a worker which needs that one has to ask for it.
    const last = this.calls.at(-1)?.account;
    const accounts = this.getFreeAccounts().filter(free => !only || free.equals(only));
    const account = accounts.find(free => !last?.equals(free)) ?? accounts.at(0);
    if (!account) {
      return Promise.resolve({ status: 'busy' });
    }
    this.leased.add(account.toString());
    const quote: RelaySendQuote = {
      fees: FEES,
      checkPrice: () => undefined,
      send: (call, signal) => this.send(call, account, signal),
    };
    const { shorterFees } = this;
    const slot: RelaySendSlot = {
      account,
      quote: shorterFees
        ? {
            ...quote,
            checkPrice: () => ({ status: 'reprice', quote: { ...quote, fees: shorterFees } }),
          }
        : quote,
      [Symbol.dispose]: () => this.leased.delete(account.toString()),
    };
    return Promise.resolve({ status: 'ok', value: slot });
  }

  private async send(prepared: PreparedRelayCall, account: EthAddress, signal: AbortSignal): Promise<RelaySendResult> {
    const { behavior } = this;
    const { id } = prepared.call.request;
    const sent: (typeof this.calls)[number] = { id: id.toString(), account };
    this.calls.push(sent);
    if (behavior === 'fails-before-signing') {
      throw new Error('The signer is down');
    } else if (behavior === 'forgets-to-record') {
      return { status: 'recorded', outcome: this.outcome, lastBlock: prepared.call.state.nextBlock.number };
    } else if (behavior === 'hangs-before-signing') {
      await this.hang();
      signal.throwIfAborted();
    }

    const tx = await prepared.getTransactionToSign(account, this.tracker.requests, this.window);
    if (tx.status === 'rejected') {
      return tx;
    }
    const status = this.journal.getSenderStatus(account);
    if (status.type !== 'available') {
      throw new Error('The account cannot be used');
    }
    const hash = numberToHex(0xabc0000 + ++FakeSender.hashCount, { size: 32 });
    const { gasLimit, maxFeePerGas, maxPriorityFeePerGas, target } = tx.value;
    await this.journal.record({
      hash,
      deployment: { ...this.deployment, ledger: this.deployment.ledger.toString() },
      route: { type: 'private', endpointIds: ['TEST'] },
      target,
      role: 'execution',
      work: [{ key: getExecutionWorkKey(id) }],
      payee: account,
      sender: account,
      nonce: status.nonce,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas,
    });
    sent.hash = hash;
    if (behavior !== 'misses') {
      this.l1.pending.push({
        hash,
        sender: account,
        nonce: status.nonce,
        requestId: id,
        reverts: behavior === 'reverts',
      });
    }
    if (behavior === 'fails-after-signing') {
      throw new Error('The endpoint did not answer');
    } else if (behavior === 'hangs-after-signing') {
      await this.hang();
    }
    return { status: 'recorded', outcome: this.outcome, lastBlock: target.blockNumber };
  }
}
