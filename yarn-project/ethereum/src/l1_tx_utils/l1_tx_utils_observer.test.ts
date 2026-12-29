import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { DateProvider, Timer } from '@aztec-labs/foundation/timer';
import { type Hex, keccak256 } from 'viem';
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
import type { ExtendedViemWalletClient } from '../types.js';
import { type L1SignedTransaction, type L1TxUtils, type L1TxUtilsConfig, createL1TxUtils } from './index.js';

/** The first account of anvil's default mnemonic. */
const FUNDED_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

describeWithAnvil('L1TxUtils with an observer of its transactions', () => {
  const request = { to: EthAddress.fromNumber(0x1234).toString(), data: '0xabcdef' as Hex, value: 1n };
  const logger = createLogger('ethereum:test:l1_tx_utils_observer');

  let anvil: Anvil;
  let rpc: RecordingRpcServer;
  let account: PrivateKeyAccount;
  let client: ExtendedViemWalletClient;
  let cheatCodes: EthCheatCodes;
  /** What the observer was told, with how many transactions had been sent by then. */
  let observed: (L1SignedTransaction & { sentBefore: number })[];
  let onSigned: () => Promise<void>;
  let utils: L1TxUtils;

  beforeEach(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    rpc = await startRecordingRpcServer({ forwardTo: started.rpcUrl });
    account = privateKeyToAccount(FUNDED_KEY);
    client = createExtendedL1Client([rpc.url], account, foundry);
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    await cheatCodes.setAutomine(false);
    await cheatCodes.mine();
    observed = [];
    onSigned = () => Promise.resolve();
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
      {
        logger,
        observer: {
          onSigned: tx => {
            observed.push({ ...tx, sentBefore: getSentHashes().length });
            return onSigned();
          },
        },
      },
      {
        checkIntervalMs: 50,
        stallTimeMs: 12_000,
        txTimeoutMs: 60_000,
        cancelTxOnTimeout: false,
        gasLimitBufferPercentage: 20,
        ...config,
      },
    );

  const getSentHashes = (): Hex[] =>
    rpc.requests
      .filter(({ method }) => method === 'eth_sendRawTransaction')
      .map(({ params }) => keccak256(String(params[0]) as Hex));

  const waitForSends = (count: number) => retryFastUntil(() => getSentHashes().length >= count, `${count} sends`);

  it('tells it of a transaction and its speed-ups before they are sent', async () => {
    const sending = utils.sendAndMonitorTransaction(request, undefined, undefined, { purpose: 'something' });
    await waitForSends(1);
    await cheatCodes.dropTransaction(getSentHashes()[0]);
    await cheatCodes.warp((await cheatCodes.lastBlockTimestamp()) + 20);
    await waitForSends(2);
    await cheatCodes.mine();
    await sending;

    const [first, second] = getSentHashes();
    const common = { sender: EthAddress.fromString(account.address), nonce: 0, isPrivate: false };
    expect(observed).toEqual([
      { ...common, hash: first, purpose: 'something', sentBefore: 0 },
      { ...common, hash: second, replaces: first, sentBefore: 1 },
    ]);
  });

  it('tells it of a cancellation before it is sent', async () => {
    utils = makeUtils({ cancelTxOnTimeout: true, maxSpeedUpAttempts: 0, txCancellationFinalTimeoutMs: 24_000 });
    const timeout = expect(utils.sendAndMonitorTransaction(request)).rejects.toThrow();
    await waitForSends(1);
    // The transaction stays in the pool, since only one that is pending is cancelled.
    await cheatCodes.setBlockGasLimit(1n);
    await cheatCodes.warp((await cheatCodes.lastBlockTimestamp()) + 100);
    await timeout;
    await waitForSends(2);

    const [first, second] = getSentHashes();
    expect(observed.at(-1)).toMatchObject({ hash: second, replaces: first, nonce: 0, sentBefore: 1 });
  });

  it('tells it of a transaction for another channel', async () => {
    const fees = { gasLimit: 100_000n, maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 1n };
    const { hash } = await utils.signWithoutSending(request, { nonce: 7, ...fees, purpose: 'something' });
    expect(observed).toMatchObject([{ hash, nonce: 7, isPrivate: true, purpose: 'something' }]);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('The disk is full'))],
    [
      'throws',
      () => {
        throw new Error('The disk is full');
      },
    ],
    ['never answers', () => new Promise<void>(() => {})],
  ])('sends the transaction in a short time if the observer %s', async (_, answer) => {
    onSigned = answer;
    const timer = new Timer();
    const { txHash } = await utils.sendTransaction(request);
    expect(getSentHashes()).toEqual([txHash]);
    expect(timer.ms()).toBeLessThan(5_000);
  });
});
