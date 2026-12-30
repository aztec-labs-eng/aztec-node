import { TimeoutError } from '@aztec-labs/foundation/error';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { jest } from '@jest/globals';
// The one of foundation does not take options, and leaves out nested errors.
// eslint-disable-next-line no-restricted-imports
import { inspect } from 'node:util';
import { type Hex, keccak256, parseTransaction } from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { createExtendedL1Client } from '../client.js';
import {
  type Anvil,
  EthCheatCodes,
  type RecordingRpcServer,
  RpcErrorAnswer,
  describeWithAnvil,
  startAnvil,
  startRecordingRpcServer,
} from '../test/index.js';
import type { ExtendedViemWalletClient } from '../types.js';
import {
  DisplacedTransactionError,
  type IL1TxGuard,
  type L1Broadcast,
  type L1TxUtils,
  type L1TxUtilsConfig,
  TxUtilsState,
  UnknownMinedTxError,
  createL1TxUtils,
} from './index.js';

/** The first account of anvil's default mnemonic. */
const FUNDED_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

describeWithAnvil('L1TxUtils with an owner of its nonces', () => {
  const request = { to: EthAddress.fromNumber(0x1234).toString(), data: '0xabcdef' as Hex, value: 1n };
  const logger = createLogger('ethereum:test:l1_tx_utils_guard');

  let anvil: Anvil;
  let rpc: RecordingRpcServer;
  /** Replaces the answers to sends, if set. */
  let answerSend: ((forward: () => Promise<unknown>) => unknown) | undefined;
  let account: PrivateKeyAccount;
  let client: ExtendedViemWalletClient;
  let cheatCodes: EthCheatCodes;
  let guard: FakeGuard;
  let utils: L1TxUtils;

  beforeEach(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    answerSend = undefined;
    rpc = await startRecordingRpcServer({
      forwardTo: started.rpcUrl,
      answer: (method, forward) =>
        method === 'eth_sendRawTransaction' && answerSend ? answerSend(forward) : forward(),
    });
    account = privateKeyToAccount(FUNDED_KEY);
    client = createExtendedL1Client([rpc.url], account, foundry);
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    await cheatCodes.setAutomine(false);
    await cheatCodes.mine();
    guard = new FakeGuard(() => getSentTransactions());
    utils = makeUtils();
  });

  afterEach(async () => {
    utils.interrupt();
    await utils.waitMonitoringStopped(5);
    await rpc.close();
    await anvil.stop();
  });

  const makeUtils = (config: Partial<L1TxUtilsConfig> = {}) =>
    createL1TxUtils(
      client,
      { logger, guard },
      {
        checkIntervalMs: 50,
        stallTimeMs: 12_000,
        txTimeoutMs: 60_000,
        cancelTxOnTimeout: false,
        gasLimitBufferPercentage: 20,
        ...config,
      },
    );

  const getSentTransactions = (): Hex[] =>
    rpc.requests
      .filter(({ method }) => method === 'eth_sendRawTransaction')
      .map(({ params }) => String(params[0]) as Hex);

  const getSentHashes = () => getSentTransactions().map(tx => keccak256(tx));

  const waitForSends = (count: number) => retryFastUntil(() => getSentTransactions().length >= count, `${count} sends`);

  /** Takes the last transaction sent out of the pool, and makes L1 time pass. */
  const passTime = async (seconds: number) => {
    await cheatCodes.dropTransaction(getSentHashes().at(-1)!);
    await cheatCodes.warp((await cheatCodes.lastBlockTimestamp()) + seconds);
  };

  /** Sends another transaction of the account with the given nonce, which L1TxUtils does not know. */
  const mineOther = async (nonce: number): Promise<Hex> => {
    const hash = await client.sendTransaction({ to: account.address, nonce, gas: 21_000n, maxFeePerGas: 10n ** 11n });
    await cheatCodes.mine();
    return hash;
  };

  it('takes nonces from the owner, and asks it before sending a transaction and its speed-ups', async () => {
    const sending = utils.sendAndMonitorTransaction(request);
    await waitForSends(1);
    await passTime(20);
    await waitForSends(2);
    await cheatCodes.mine();
    const { receipt } = await sending;

    const [first, second] = getSentHashes();
    expect(receipt.transactionHash).toBe(second);
    expect(guard.broadcasts).toMatchObject([
      { hash: first, nonce: 0, kind: 'initial', value: 1n, timeoutMs: 60_000 },
      { hash: second, nonce: 0, kind: 'speed-up', value: 1n, replaces: first, timeoutMs: 40_000 },
    ]);
    const signed = parseTransaction(getSentTransactions()[0]);
    expect(guard.broadcasts[0]).toMatchObject({
      gasLimit: signed.gas,
      maxFeePerGas: signed.maxFeePerGas,
      maxPriorityFeePerGas: signed.maxPriorityFeePerGas,
    });
    expect(guard.sentBefore).toEqual([0, 1]);
  });

  it('asks the owner before sending a cancellation', async () => {
    utils = makeUtils({ cancelTxOnTimeout: true, maxSpeedUpAttempts: 0, txCancellationFinalTimeoutMs: 24_000 });
    const sending = utils.sendAndMonitorTransaction(request);
    const timeout = expect(sending).rejects.toThrow(TimeoutError);
    await waitForSends(1);
    // The transaction stays in the pool, since only one that is pending is cancelled.
    await cheatCodes.setBlockGasLimit(1n);
    await cheatCodes.warp((await cheatCodes.lastBlockTimestamp()) + 100);
    await timeout;
    await waitForSends(2);

    const [first, second] = getSentHashes();
    expect(guard.broadcasts.at(-1)).toMatchObject({
      hash: second,
      nonce: 0,
      kind: 'cancellation',
      replaces: first,
      gasLimit: 21_000n,
      value: 0n,
      timeoutMs: 24_000,
    });
    expect(guard.sentBefore).toEqual([0, 1]);
  });

  it('does not send anything that the owner rejects', async () => {
    guard.rejecting = true;
    await expect(utils.sendTransaction(request)).rejects.toThrow('rejected by the owner');
    expect(getSentTransactions()).toEqual([]);

    guard.rejecting = false;
    const sending = utils.sendAndMonitorTransaction(request);
    await waitForSends(1);
    guard.rejecting = true;
    await passTime(20);
    await retryFastUntil(() => guard.rejections >= 3, 'rejected speed-ups');
    expect(getSentTransactions()).toHaveLength(1);

    guard.rejecting = false;
    await waitForSends(2);
    await cheatCodes.mine();
    await expect(sending).resolves.toMatchObject({ receipt: { status: 'success' } });
  });

  it('fails instead of moving to another nonce', async () => {
    // One is that of the other transaction.
    await mineOther(0);
    await expect(utils.sendTransaction(request)).rejects.toThrow();
    expect(getSentTransactions().map(tx => parseTransaction(tx).nonce)).toEqual([0, 0]);
  });

  it('reports which transaction of the owner displaced the one it sent', async () => {
    const sending = utils.sendAndMonitorTransaction(request);
    const failure = sending.catch((err: unknown) => err);
    await waitForSends(1);
    await cheatCodes.dropTransaction(getSentHashes()[0]);
    const winner = await mineOther(0);
    // Until the owner can tell, it keeps monitoring.
    await retryFastUntil(() => guard.winnerRequests >= 2, 'requests to the owner');
    expect(utils.isMonitoring).toBe(true);

    guard.winner = { hash: winner };
    const error = await failure;
    expect(error).toBeInstanceOf(DisplacedTransactionError);
    expect(error).toMatchObject({ nonce: 0, winner });
    expect(utils.isMonitoring).toBe(false);
  });

  it('reports an unknown transaction if the owner does not know it either', async () => {
    guard.winner = { hash: undefined };
    const failure = expect(utils.sendAndMonitorTransaction(request)).rejects.toThrow(UnknownMinedTxError);
    await waitForSends(1);
    await cheatCodes.dropTransaction(getSentHashes()[0]);
    await mineOther(0);
    await failure;
  });

  it('stops monitoring when interrupted, even if the owner cannot tell what used the nonce', async () => {
    const failure = expect(utils.sendAndMonitorTransaction(request)).rejects.toThrow(TimeoutError);
    await waitForSends(1);
    await cheatCodes.dropTransaction(getSentHashes()[0]);
    await mineOther(0);
    await retryFastUntil(() => guard.winnerRequests >= 1, 'request to the owner');
    utils.interrupt();
    await failure;
  });

  it('finds a speed-up that arrived although its send failed', async () => {
    const sending = utils.sendAndMonitorTransaction(request);
    await waitForSends(1);
    answerSend = async forward => {
      await forward();
      throw new RpcErrorAnswer(-32000, 'lost answer');
    };
    await passTime(20);
    await waitForSends(2);
    await cheatCodes.mine();
    const { receipt } = await sending;
    expect(getSentHashes()).toContain(receipt.transactionHash);
    expect(receipt.transactionHash).not.toBe(getSentHashes()[0]);
    expect(receipt.status).toBe('success');
  });

  it('is idle after a timeout only once the owner settles it', async () => {
    const failure = expect(utils.sendAndMonitorTransaction(request)).rejects.toThrow(TimeoutError);
    await waitForSends(1);
    await passTime(100);
    await failure;
    expect(utils.state).toBe(TxUtilsState.NOT_MINED);
    await utils.settleTimedOutTransaction();
    expect(utils.state).toBe(TxUtilsState.IDLE);
  });

  it('keeps signed bytes out of the errors and logs of a failed send', async () => {
    const lines: unknown[] = [];
    using _error = jest.spyOn(logger, 'error').mockImplementation((...args) => void lines.push(args));
    using _warn = jest.spyOn(logger, 'warn').mockImplementation((...args) => void lines.push(args));
    using _info = jest.spyOn(logger, 'info').mockImplementation((...args) => void lines.push(args));
    using _verbose = jest.spyOn(logger, 'verbose').mockImplementation((...args) => void lines.push(args));
    using _debug = jest.spyOn(logger, 'debug').mockImplementation((...args) => void lines.push(args));
    answerSend = () => {
      throw new RpcErrorAnswer(-32000, 'insufficient funds for gas');
    };
    const error = await utils.sendTransaction(request).catch((err: unknown) => err);

    const [signed] = getSentTransactions();
    expect(error).toBeInstanceOf(Error);
    const text = inspect([error, lines], { depth: Infinity, showHidden: true, maxStringLength: Infinity });
    expect(text).toContain('insufficient funds');
    expect(text).toContain('[redacted]');
    expect(text).not.toContain(signed.slice(2));
    // The error is still recognized.
    expect(utils.getInsufficientFundsAtBalance()).toBeDefined();
  });

  it('signs without sending', async () => {
    const opts = { nonce: 3, gasLimit: 50_000n, maxFeePerGas: 20n, maxPriorityFeePerGas: 2n };
    const { hash, serializedTransaction } = await utils.signWithoutSending(request, opts);

    expect(hash).toBe(keccak256(serializedTransaction));
    expect(parseTransaction(serializedTransaction)).toMatchObject({
      type: 'eip1559',
      chainId: foundry.id,
      ...request,
      nonce: 3,
      gas: 50_000n,
      maxFeePerGas: 20n,
      maxPriorityFeePerGas: 2n,
    });
    expect(getSentTransactions()).toEqual([]);
    expect(utils.state).toBe(TxUtilsState.IDLE);
  });
});

/** Allows the nonce 0, and records what it is asked. */
class FakeGuard implements IL1TxGuard {
  public readonly broadcasts: L1Broadcast[] = [];
  /** How many transactions had been sent before each broadcast. */
  public readonly sentBefore: number[] = [];
  public rejecting = false;
  public rejections = 0;
  /** What it knows about the transaction that used the nonce. Cannot tell if unset. */
  public winner: { hash: Hex | undefined } | undefined;
  public winnerRequests = 0;

  constructor(private readonly getSent: () => Hex[]) {}

  public getNextNonce(): number {
    return 0;
  }

  public beforeBroadcast(tx: L1Broadcast): Promise<void> {
    if (this.rejecting) {
      this.rejections++;
      return Promise.reject(new Error('rejected by the owner'));
    }
    this.sentBefore.push(this.getSent().length);
    this.broadcasts.push(tx);
    return Promise.resolve();
  }

  public findWinner(): Promise<Hex | undefined> {
    this.winnerRequests++;
    return this.winner ? Promise.resolve(this.winner.hash) : Promise.reject(new Error('not known yet'));
  }
}
