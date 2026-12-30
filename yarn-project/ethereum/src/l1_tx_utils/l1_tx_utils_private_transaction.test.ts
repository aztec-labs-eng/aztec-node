import { pick } from '@aztec-labs/foundation/collection';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';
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
import type { ExtendedViemWalletClient } from '../types.js';
import { type L1TxUtils, type L1TxUtilsConfig, TxUtilsState, createL1TxUtils } from './index.js';

/** The first account of anvil's default mnemonic. */
const FUNDED_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

describeWithAnvil('L1TxUtils with a transaction in a private channel', () => {
  const request = { to: '0x0000000000000000000000000000000000001234' as Hex, data: '0xabcdef' as Hex, value: 1n };

  let anvil: Anvil;
  let rpc: RecordingRpcServer;
  let client: ExtendedViemWalletClient;
  let account: PrivateKeyAccount;
  let cheatCodes: EthCheatCodes;
  let utils: L1TxUtils;

  beforeEach(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    rpc = await startRecordingRpcServer({ forwardTo: started.rpcUrl });
    account = privateKeyToAccount(FUNDED_KEY);
    client = createExtendedL1Client([started.rpcUrl], account, foundry);
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    await cheatCodes.setAutomine(false);
    await cheatCodes.mine();
    utils = makeUtils();
  });

  afterEach(async () => {
    utils.interrupt();
    await rpc.close();
    await anvil.stop();
  });

  const makeUtils = (config: L1TxUtilsConfig = {}) =>
    createL1TxUtils(createExtendedL1Client([rpc.url], account, foundry), {}, { checkIntervalMs: 50, ...config });

  const getSent = () =>
    rpc.requests
      .filter(({ method }) => method === 'eth_sendRawTransaction')
      .map(({ params }) => parseTransaction(String(params[0]) as Hex));

  /** Signs a transaction as for a private channel, and tells the account about it. */
  const signPrivately = async () => {
    const nonce = (await utils.getIdleNonce())!;
    const feesPerGas = await utils.getFeesPerGas();
    const signed = await utils.signWithoutSending(request, { nonce, gasLimit: 100_000n, ...feesPerGas });
    utils.setPrivateTransaction({ nonce, feesPerGas });
    return { ...signed, nonce, feesPerGas };
  };

  const leak = ({ serializedTransaction }: { serializedTransaction: Hex }) =>
    client.sendRawTransaction({ serializedTransaction });

  it('replaces the private transaction even if a node has it', async () => {
    const signed = await signPrivately();
    await leak(signed);
    const { txHash } = await utils.sendTransaction(request);
    await cheatCodes.mine();
    await expect(client.getTransactionReceipt({ hash: txHash })).resolves.toMatchObject({ status: 'success' });
    await expect(client.getTransactionReceipt({ hash: signed.hash })).rejects.toThrow();
    await expect(client.getTransactionCount({ address: account.address })).resolves.toBe(signed.nonce + 1);
  });

  it('goes on with the next nonce once the private transaction is mined, and back to it after a reorg', async () => {
    const signed = await signPrivately();
    await leak(signed);
    await cheatCodes.mine();
    const next = utils.sendAndMonitorTransaction(request);
    await retryFastUntil(() => getSent().length === 1, 'the next transaction');
    await cheatCodes.mine();
    await next;
    expect(getSent()[0].nonce).toBe(signed.nonce + 1);

    await cheatCodes.reorgWithReplacement(2);
    await cheatCodes.rpcCall('anvil_dropAllTransactions', []);
    await utils.sendTransaction(request);
    expect(getSent().at(-1)!.nonce ?? 0).toBe(signed.nonce);
  });

  it('says which fees the next transaction starts with', async () => {
    await signPrivately();
    const replacement = await utils.getInitialFeesPerGas();
    await utils.sendTransaction(request);
    expect(getSent()[0]).toMatchObject(pick(replacement, 'maxFeePerGas', 'maxPriorityFeePerGas'));

    const next = await utils.getInitialFeesPerGas();
    expect(next.maxFeePerGas).toBeLessThan(replacement.maxFeePerGas);
    await utils.sendTransaction(request);
    expect(getSent()[1]).toMatchObject(pick(next, 'maxFeePerGas', 'maxPriorityFeePerGas'));
  });

  it('sends another transaction after the one that is replacing it', async () => {
    const { nonce } = await signPrivately();
    await utils.sendTransaction(request);
    await utils.sendTransaction(request);
    expect(getSent().map(tx => tx.nonce ?? 0)).toEqual([nonce, nonce + 1]);
  });

  it('only replaces it with one of two transactions that are sent at the same time', async () => {
    const { nonce } = await signPrivately();
    await Promise.all([utils.sendTransaction(request), utils.sendTransaction({ ...request, value: 2n })]);
    expect(getSent().map(tx => tx.nonce ?? 0)).toEqual([nonce, nonce + 1]);
  });

  it('sends the transaction at the normal price if the cap leaves no room to replace', async () => {
    const { nonce, feesPerGas } = await signPrivately();
    utils.updateConfig({ maxGwei: Number(feesPerGas.maxFeePerGas) / 1e9 });
    const { state } = await utils.sendTransaction(request);
    expect(state.nonce).toBe(nonce);
    expect(state.feesPerGas.maxFeePerGas).toBeLessThanOrEqual(feesPerGas.maxFeePerGas);
  });

  it('has no nonce for a private transaction while another one is on its way', async () => {
    await expect(utils.getIdleNonce()).resolves.toBe(0);
    await utils.sendTransaction(request);
    expect(utils.state).toBe(TxUtilsState.SENT);
    await expect(utils.getIdleNonce()).resolves.toBeUndefined();
  });
});
