import { TimeoutError } from '@aztec-labs/foundation/error';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { TestDateProvider } from '@aztec-labs/foundation/timer';
import { type Hex, parseTransaction } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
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
import { type L1TxUtils, type L1TxUtilsConfig, createL1TxUtils } from './index.js';

/** The first account of anvil's default mnemonic. */
const FUNDED_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SLOT_SECONDS = 12;
/** Code that loops 10,000 times, which takes about 260,000 gas. */
const LOOP = '0x6127105b60019003806003570000';

describeWithAnvil('L1TxUtils with ordinary transactions', () => {
  const account = privateKeyToAccount(FUNDED_KEY);
  const contract = EthAddress.fromString('0x0000000000000000000000000000000000001234');
  const request = { to: contract.toString(), data: '0xabcdef' as Hex };

  let anvil: Anvil;
  let rpc: RecordingRpcServer;
  let client: ExtendedViemWalletClient;
  let cheatCodes: EthCheatCodes;
  let dateProvider: TestDateProvider;
  let utils: L1TxUtils | undefined;
  /** How many more times the node fails a transaction before it takes it. */
  let failures: number;

  beforeEach(async () => {
    failures = 0;
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    rpc = await startRecordingRpcServer({
      forwardTo: started.rpcUrl,
      answer: (method, forward) => {
        if (method === 'eth_sendRawTransaction' && failures > 0) {
          failures--;
          throw new RpcErrorAnswer(-32005, 'request rate limit exceeded');
        }
        return forward();
      },
    });
    client = createExtendedL1Client([started.rpcUrl], account, foundry);
    dateProvider = new TestDateProvider();
    cheatCodes = new EthCheatCodes([started.rpcUrl], dateProvider);
    await cheatCodes.setAutomine(false);
    await cheatCodes.setBlockInterval(SLOT_SECONDS);
    await cheatCodes.mine();
  });

  afterEach(async () => {
    utils?.interrupt();
    await rpc.close();
    await anvil.stop();
  });

  const makeUtils = (config: L1TxUtilsConfig = {}) =>
    (utils = createL1TxUtils(
      createExtendedL1Client([rpc.url], account, foundry),
      { dateProvider },
      { checkIntervalMs: 50, ...config },
    ));

  const getSentBytes = () =>
    rpc.requests.filter(({ method }) => method === 'eth_sendRawTransaction').map(({ params }) => params[0] as Hex);
  const getSent = () => getSentBytes().map(bytes => parseTransaction(bytes));

  it('sends the same bytes again if the node fails', async () => {
    failures = 2;
    await makeUtils().sendTransaction(request);
    const sent = getSentBytes();
    expect(sent).toHaveLength(3);
    expect(new Set(sent).size).toEqual(1);
  });

  it('raises the fees and then cancels at the same nonce, which the next transaction does not use', async () => {
    const utils = makeUtils({
      stallTimeMs: 2 * SLOT_SECONDS * 1000,
      maxSpeedUpAttempts: 1,
      txTimeoutMs: 6 * SLOT_SECONDS * 1000,
      cancelTxOnTimeout: true,
    });
    const outcome = utils.sendAndMonitorTransaction(request).catch(err => err);
    await retryFastUntil(() => getSent().length === 1, 'the transaction');
    await cheatCodes.mineEmptyBlock(2);
    await retryFastUntil(() => getSent().length === 2, 'the transaction with higher fees');
    await cheatCodes.mineEmptyBlock(4);
    await retryFastUntil(() => getSent().length === 3, 'the cancellation');
    await expect(outcome).resolves.toBeInstanceOf(TimeoutError);

    const sent = getSent();
    const targets = [contract.toString(), contract.toString(), account.address.toLowerCase()];
    expect(sent.map(({ to }) => to?.toLowerCase())).toEqual(targets);
    expect(sent.map(({ nonce = 0 }) => nonce)).toEqual([0, 0, 0]);
    for (const [earlier, later] of [sent.slice(0, 2), sent.slice(1)]) {
      expect(later.maxFeePerGas).toBeGreaterThan(earlier.maxFeePerGas!);
      expect(later.maxPriorityFeePerGas).toBeGreaterThan(earlier.maxPriorityFeePerGas!);
    }

    await cheatCodes.mine();
    await expect(client.getTransactionCount({ address: account.address })).resolves.toEqual(1);
    await utils.sendTransaction(request);
    expect(getSent().at(-1)!.nonce).toEqual(1);
  });

  it('uses the next nonce after a transaction that runs out of gas in a block', async () => {
    await cheatCodes.etch(contract, LOOP);
    const utils = makeUtils();
    const first = utils.sendAndMonitorTransaction(request, { gasLimit: 100_000n });
    await retryFastUntil(() => getSent().length === 1, 'the transaction');
    await cheatCodes.mine();
    await expect(first).resolves.toMatchObject({ receipt: { status: 'reverted', gasUsed: 100_000n } });

    const second = utils.sendAndMonitorTransaction(request, { gasLimit: 500_000n });
    await retryFastUntil(() => getSent().length === 2, 'the next transaction');
    await cheatCodes.mine();
    await expect(second).resolves.toMatchObject({ receipt: { status: 'success' } });
    expect(getSent().map(({ nonce = 0 }) => nonce)).toEqual([0, 1]);
  });
});
