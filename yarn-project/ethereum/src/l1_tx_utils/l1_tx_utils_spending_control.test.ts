import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { jest } from '@jest/globals';
import { type Hex, parseTransaction } from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { createExtendedL1Client } from '../client.js';
import {
  type Anvil,
  EthCheatCodes,
  type RecordingRpcServer,
  describeWithAnvil,
  startAnvil,
  startRecordingRpcServer,
} from '../test/index.js';
import {
  type IL1TxGuard,
  type IL1TxStore,
  type L1Broadcast,
  type L1TxApprovalContext,
  type L1TxCost,
  L1TxNotApprovedError,
  type L1TxSpendingControl,
  type L1TxState,
  type L1TxUtils,
  type L1TxUtilsConfig,
  TxUtilsState,
  createL1TxUtils,
} from './index.js';

/** The first account of anvil's default mnemonic. */
const FUNDED_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

describeWithAnvil('L1TxUtils with a spending control', () => {
  const request = { to: '0x0000000000000000000000000000000000001234' as Hex, data: '0xabcdef' as Hex, value: 1n };
  const logger = createLogger('ethereum:test:l1_tx_utils_spending_control');

  let anvil: Anvil;
  let rpc: RecordingRpcServer;
  let account: PrivateKeyAccount;
  let cheatCodes: EthCheatCodes;
  let store: MemoryStore;
  let control: FakeControl;
  let utils: L1TxUtils;
  let broadcasts: L1Broadcast[];
  const guard: IL1TxGuard = {
    getNextNonce: () => 0,
    beforeBroadcast: tx => Promise.resolve(void broadcasts.push(tx)),
    findWinner: () => Promise.resolve(undefined),
  };
  /** Runs before the RPC gets each transaction. */
  let beforeSend: () => Promise<unknown>;

  beforeEach(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    rpc = await startRecordingRpcServer({
      forwardTo: started.rpcUrl,
      answer: async (method, forward) => {
        if (method === 'eth_sendRawTransaction') {
          await beforeSend();
        }
        return forward();
      },
    });
    beforeSend = () => Promise.resolve();
    account = privateKeyToAccount(FUNDED_KEY);
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    await cheatCodes.setAutomine(false);
    await cheatCodes.mine();
    store = new MemoryStore();
    broadcasts = [];
    control = new FakeControl(() => getSent().length);
    utils = makeUtils();
  });

  afterEach(async () => {
    utils.interrupt();
    await utils.waitMonitoringStopped(5);
    await rpc.close();
    await anvil.stop();
  });

  const makeUtils = (config: L1TxUtilsConfig = {}, guard?: IL1TxGuard, beforeSigning?: () => Promise<void>) => {
    const client = createExtendedL1Client([rpc.url], account, foundry);
    if (beforeSigning) {
      const sign = client.signTransaction.bind(client);
      jest.spyOn(client, 'signTransaction').mockImplementation(async transaction => {
        await beforeSigning();
        return sign(transaction);
      });
    }
    return createL1TxUtils(
      client,
      { logger, store, guard },
      { checkIntervalMs: 50, stallTimeMs: 12_000, txTimeoutMs: 600_000, cancelTxOnTimeout: true, ...config },
    );
  };

  const getSent = () =>
    rpc.requests
      .filter(({ method }) => method === 'eth_sendRawTransaction')
      .map(({ params }) => parseTransaction(String(params[0]) as Hex));

  const isCancellation = (tx: ReturnType<typeof getSent>[number]) =>
    tx.to?.toLowerCase() === account.address.toLowerCase() && tx.gas === 21_000n;

  /** Makes time pass without mining what is pending, since it does not fit in the block. */
  const stall = async (seconds: number) => {
    await cheatCodes.setBlockGasLimit(1n);
    await cheatCodes.warp((await cheatCodes.lastBlockTimestamp()) + seconds);
    await cheatCodes.setBlockGasLimit(30_000_000n);
  };

  it('signs nothing if the first cost is not approved', async () => {
    control.isApproved = () => false;
    await expect(utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control })).rejects.toThrow(
      expect.objectContaining({ name: 'L1TxNotApprovedError', wasSent: false }),
    );
    expect(getSent()).toEqual([]);
    expect(utils.state).toBe(TxUtilsState.IDLE);
  });

  it('signs nothing if the control fails', async () => {
    control.isApproved = () => {
      throw new Error('No prices');
    };
    await expect(utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control })).rejects.toThrow(
      'No prices',
    );
    expect(getSent()).toEqual([]);
  });

  it('does not sign if the proof is abandoned during commit', async () => {
    utils = makeUtils({}, undefined, () => Promise.reject(new Error('Unexpected signature')));
    control.isApproved = () => {
      control.isGivenUp = true;
      return true;
    };

    await expect(utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control })).rejects.toThrow(
      expect.objectContaining({ name: 'L1TxNotApprovedError', wasSent: false }),
    );
    expect(getSent()).toEqual([]);
    expect(control.notSent).toEqual([control.asked[0].context.attemptId]);
  });

  it('does not journal or send an attempt whose relative timeout expired during signing', async () => {
    utils = makeUtils({ txTimeoutMs: 1_000 }, guard, () => stall(2));

    await expect(utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control })).rejects.toThrow(
      expect.objectContaining({ name: 'L1TxNotApprovedError', wasSent: false }),
    );
    expect(broadcasts).toEqual([]);
    expect(getSent()).toEqual([]);
    expect(control.notSent).toEqual([control.asked[0].context.attemptId]);
  });

  it('commits before signing and revalidates before broadcast for each attempt', async () => {
    const sending = utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control });
    await retryFastUntil(() => getSent().length === 1, 'first send');
    await stall(20);
    await retryFastUntil(() => getSent().length === 2, 'replacement');
    await cheatCodes.mine();
    await sending;

    expect(control.asked).toMatchObject(
      getSent().flatMap(({ gas, maxFeePerGas, maxPriorityFeePerGas, nonce }, sentBefore) => [
        {
          cost: { gasLimit: gas, feesPerGas: { maxFeePerGas, maxPriorityFeePerGas } },
          context: { phase: 'commit', nonce },
          sentBefore,
        },
        {
          cost: { gasLimit: gas, feesPerGas: { maxFeePerGas, maxPriorityFeePerGas } },
          context: { phase: 'revalidate', nonce },
          sentBefore,
        },
      ]),
    );
    expect(control.asked[0].context.attemptId).toBe(control.asked[1].context.attemptId);
    expect(control.asked[2].context.attemptId).toBe(control.asked[3].context.attemptId);
    expect(control.asked[0].context.attemptId).not.toBe(control.asked[2].context.attemptId);
    expect(control.notSent).toEqual([]);
  });

  it('leaves the pending transaction as it is if only its replacement costs too much', async () => {
    const sending = utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control });
    await retryFastUntil(() => getSent().length === 1, 'first send');
    const paid = getSent()[0].maxFeePerGas!;
    control.isApproved = ({ feesPerGas }) => feesPerGas.maxFeePerGas <= paid;
    await stall(20);
    await retryFastUntil(() => control.asked.length === 4, 'both costs to be asked for');
    await cheatCodes.mine();

    expect((await sending).receipt.status).toBe('success');
    expect(getSent()).toHaveLength(1);
    expect(control.asked[3].context).toEqual({
      phase: 'revalidate',
      attemptId: control.asked[0].context.attemptId,
      nonce: 0,
    });
    expect(control.notSent).toEqual([]);
  });

  it('withholds broadcast before the guard and cleans up if terms change after signing', async () => {
    utils = makeUtils({}, guard);
    control.isApproved = (_cost, context) => context.phase === 'commit';

    await expect(utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control })).rejects.toThrow(
      expect.objectContaining({ name: 'L1TxNotApprovedError', wasSent: false }),
    );
    expect(broadcasts).toEqual([]);
    expect(getSent()).toEqual([]);
    expect(control.notSent).toEqual([control.asked[0].context.attemptId]);
  });

  it('withholds a replacement before the guard and preserves the older attempt if terms change after signing', async () => {
    utils = makeUtils({}, guard);
    const sending = utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control });
    await retryFastUntil(() => getSent().length === 1, 'first send');
    const firstAttemptId = control.asked[0].context.attemptId;
    control.isApproved = (_cost, context) => context.phase === 'commit' || context.attemptId === firstAttemptId;

    await stall(20);
    await retryFastUntil(() => control.asked.length === 5, 'replacement revalidation and fallback');
    await cheatCodes.mine();

    expect((await sending).receipt.status).toBe('success');
    expect(getSent()).toHaveLength(1);
    expect(broadcasts).toHaveLength(1);
    expect(control.notSent).toEqual([control.asked[2].context.attemptId]);
  });

  it('signs nothing that is not reserved, and leaves its nonce for the next one', async () => {
    control.isReserved = () => false;
    await expect(utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control })).rejects.toThrow(
      expect.objectContaining({ name: 'L1TxNotApprovedError', wasSent: false }),
    );
    expect(control.reserved).toMatchObject([{ nonce: 0 }]);
    expect(getSent()).toEqual([]);
    expect(utils.state).toBe(TxUtilsState.IDLE);

    const sending = utils.sendAndMonitorTransaction(request);
    await retryFastUntil(() => getSent().length === 1, 'the next one');
    await cheatCodes.mine();
    await sending;
    // An L1 transaction with nonce 0 has none when it is parsed.
    expect(getSent()[0].nonce ?? 0).toEqual(0);
  });

  it('reserves what each signature can cost, once its nonce is known and before anything goes out', async () => {
    const sending = utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control });
    await retryFastUntil(() => getSent().length === 1, 'first send');
    await stall(20);
    await retryFastUntil(() => getSent().length === 2, 'replacement');
    await cheatCodes.mine();
    await sending;

    expect(control.reserved).toMatchObject(
      getSent().map(({ gas, maxFeePerGas, maxPriorityFeePerGas, nonce = 0 }, sentBefore) => ({
        gasLimit: gas,
        feesPerGas: { maxFeePerGas, maxPriorityFeePerGas },
        nonce,
        sentBefore,
      })),
    );
  });

  it('leaves the pending transaction as it is while its replacement cannot be reserved, and asks again', async () => {
    const sending = utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control });
    await retryFastUntil(() => getSent().length === 1, 'first send');
    control.isReserved = () => false;
    await stall(20);
    // Whoever approves has to know that the pending one is still the one that can land.
    await retryFastUntil(() => control.asked.length === 4, 'the pending one to be approved again');
    expect(control.asked[3].cost.feesPerGas.maxFeePerGas).toEqual(getSent()[0].maxFeePerGas);
    control.isReserved = () => true;
    await stall(20);
    await retryFastUntil(() => getSent().length === 2, 'replacement');
    await cheatCodes.mine();

    expect((await sending).receipt.status).toBe('success');
    expect(getSent().map(isCancellation)).toEqual([false, false]);
  });

  it('cancels the transaction if its replacement cannot be reserved and it does not pay itself any more', async () => {
    const sending = utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control });
    const failure = expect(sending).rejects.toThrow(
      expect.objectContaining({ name: 'L1TxNotApprovedError', wasSent: true }),
    );
    await retryFastUntil(() => getSent().length === 1, 'first send');
    const paid = getSent()[0].maxFeePerGas!;
    control.isReserved = () => false;
    control.isApproved = ({ feesPerGas }) => feesPerGas.maxFeePerGas > paid;
    await stall(20);
    await failure;
    await retryFastUntil(() => getSent().length === 2, 'cancellation');
    expect(getSent().map(isCancellation)).toEqual([false, true]);
  });

  it('reserves nothing for a cancellation', async () => {
    const sending = utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control });
    const failure = expect(sending).rejects.toThrow(L1TxNotApprovedError);
    await retryFastUntil(() => getSent().length === 1, 'first send');
    control.isReserved = () => false;
    control.isGivenUp = true;
    await failure;
    await retryFastUntil(() => getSent().length === 2, 'cancellation');
    expect(getSent().map(isCancellation)).toEqual([false, true]);
    expect(control.reserved).toHaveLength(1);
  });

  it('cancels the transaction if neither its replacement nor itself are approved', async () => {
    const sending = utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control });
    const failure = expect(sending).rejects.toThrow(
      expect.objectContaining({ name: 'L1TxNotApprovedError', wasSent: true }),
    );
    await retryFastUntil(() => getSent().length === 1, 'first send');
    control.isApproved = () => false;
    await stall(20);
    await failure;
    await retryFastUntil(() => getSent().length === 2, 'cancellation');
    expect(getSent().map(isCancellation)).toEqual([false, true]);
  });

  it('cancels the transaction as soon as it is abandoned', async () => {
    const sending = utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control });
    const failure = expect(sending).rejects.toThrow(L1TxNotApprovedError);
    await retryFastUntil(() => getSent().length === 1, 'first send');
    control.isGivenUp = true;
    await failure;
    await retryFastUntil(() => getSent().length === 2, 'cancellation');
    expect(getSent().map(isCancellation)).toEqual([false, true]);

    await cheatCodes.mine();
    await retryFastUntil(() => utils.state === TxUtilsState.MINED, 'the account to be free');
  });

  it('leaves the account free if the abandoned transaction lands before its cancellation', async () => {
    const sending = utils.sendAndMonitorTransaction(request, {}, undefined, { spendingControl: control });
    const failure = expect(sending).rejects.toThrow(L1TxNotApprovedError);
    await retryFastUntil(() => getSent().length === 1, 'first send');
    beforeSend = () => cheatCodes.mine();
    control.isGivenUp = true;
    await failure;
    await retryFastUntil(() => utils.state === TxUtilsState.MINED, 'the account to be free');
  });

  it('cancels a transaction of before a restart that has no replacements left', async () => {
    await utils.sendTransaction(request, {}, undefined, TxUtilsState.SENT, { spendingControl: control });
    utils.interrupt();

    utils = makeUtils({ maxSpeedUpAttempts: 0, stallTimeMs: 1_000 });
    await utils.loadStateAndResumeMonitoring();
    await retryFastUntil(() => getSent().length === 2, 'cancellation');
    expect(getSent().map(isCancellation)).toEqual([false, true]);
  });

  it('replaces no transaction of before a restart, and cancels it if it does not land', async () => {
    const { state } = await utils.sendTransaction(request, {}, undefined, TxUtilsState.SENT, {
      spendingControl: control,
    });
    expect(state.hasSpendingControl).toBe(true);
    utils.interrupt();

    utils = makeUtils();
    await utils.loadStateAndResumeMonitoring();
    await stall(20);
    await retryFastUntil(() => getSent().length === 2, 'cancellation');
    expect(getSent().map(isCancellation)).toEqual([false, true]);
  });
});

class FakeControl implements L1TxSpendingControl {
  public readonly asked: { cost: L1TxCost; context: L1TxApprovalContext; sentBefore: number }[] = [];
  public readonly notSent: string[] = [];
  public readonly reserved: (L1TxCost & { nonce: number; sentBefore: number })[] = [];
  public isReserved: () => boolean = () => true;
  public isApproved: (cost: L1TxCost, context: L1TxApprovalContext) => boolean = () => true;
  public isGivenUp = false;

  constructor(private readonly countSent: () => number) {}

  public approve(cost: L1TxCost, context: L1TxApprovalContext): Promise<boolean> {
    this.asked.push({ cost, context, sentBefore: this.countSent() });
    return Promise.resolve().then(() => this.isApproved(cost, context));
  }

  public onNotSent(attemptId: string): void {
    this.notSent.push(attemptId);
  }

  public reserve(cost: L1TxCost & { nonce: number }): Promise<boolean> {
    this.reserved.push({ ...cost, sentBefore: this.countSent() });
    return Promise.resolve().then(() => this.isReserved());
  }

  public isAbandoned(): boolean {
    return this.isGivenUp;
  }
}

/** Keeps the states of the only account of the test. */
class MemoryStore implements IL1TxStore {
  private readonly states = new Map<number, L1TxState>();
  private lastId = 0;

  public consumeNextStateId(): Promise<number> {
    return Promise.resolve(++this.lastId);
  }

  public saveState(_account: string, state: L1TxState): Promise<L1TxState> {
    this.states.set(state.id, structuredClone(state));
    return Promise.resolve(state);
  }

  public saveBlobs(): Promise<void> {
    return Promise.resolve();
  }

  public loadStates(): Promise<L1TxState[]> {
    return Promise.resolve([...this.states.values()]);
  }

  public loadState(_account: string, id: number): Promise<L1TxState | undefined> {
    return Promise.resolve(this.states.get(id));
  }

  public deleteState(_account: string, ...ids: number[]): Promise<void> {
    ids.forEach(id => this.states.delete(id));
    return Promise.resolve();
  }

  public clearStates(): Promise<void> {
    this.states.clear();
    return Promise.resolve();
  }

  public getAllAccounts(): Promise<string[]> {
    return Promise.resolve([]);
  }

  public close(): Promise<void> {
    return Promise.resolve();
  }
}
