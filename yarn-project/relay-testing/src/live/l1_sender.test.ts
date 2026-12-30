import { TestERC20Abi, TestERC20Bytecode } from '@aztec-foundation/l1-artifacts';

import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { type Anvil, EthCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { readFile, writeFile } from 'fs/promises';
import { join } from 'path';
import { type Hex, TransactionReceiptNotFoundError, encodeFunctionData } from 'viem';
import { foundry } from 'viem/chains';

import { LiveJournal } from './journal.js';
import { type L1Call, L1Sender, type L1SenderOptions } from './l1_sender.js';
import { makeLiveConfig, makeTemporaryDirectory } from './test/config.js';

const MNEMONIC = 'test test test test test test test test test test test junk';
const RECIPIENT = EthAddress.fromNumber(0xb0b).toString();
const OPTIONS: L1SenderOptions = { timeoutS: 30, pollingIntervalS: 0.02 };
/** Only for what never gets into a block. It looks at least once, however slow the machine is. */
const SHORT_WAIT = { timeoutS: 0.2 };

describe('sender of the L1 transactions of a live test', () => {
  let anvil: Anvil;
  let cheatCodes: EthCheatCodes;
  let client: ExtendedViemWalletClient;
  let token: Hex;
  let directory: Awaited<ReturnType<typeof makeTemporaryDirectory>>;
  let journal: LiveJournal;
  let mint: L1Call;
  let balanceBefore: bigint;

  const log = createLogger('relay-testing:test');
  const readBalance = () =>
    client.readContract({ address: token, abi: TestERC20Abi, functionName: 'balanceOf', args: [RECIPIENT] });
  const getMinted = async () => (await readBalance()) - balanceBefore;

  const makeSender = (options: Partial<L1SenderOptions> = {}, sendingClient = client) =>
    new L1Sender(sendingClient, journal, { ...OPTIONS, ...options }, log);

  /** Returns a sender with only what is on disk, as another process has. */
  const restart = async () => {
    journal.close();
    journal = await LiveJournal.open(directory.path);
    return makeSender();
  };

  /** Returns a client whose RPC fails to answer, whether or not it takes the transaction. */
  const makeBrokenClient = (takesIt: boolean): ExtendedViemWalletClient => ({
    ...client,
    sendRawTransaction: async args => {
      if (takesIt) {
        await client.sendRawTransaction(args);
      }
      throw new Error('No answer from https://user:secret@rpc.test');
    },
    getTransaction: () => Promise.reject(new Error('No answer from https://user:secret@rpc.test')),
  });

  /** Returns a client whose RPC does not have receipts. */
  const makePrunedClient = (): ExtendedViemWalletClient => ({
    ...client,
    getTransactionReceipt: ({ hash }) => Promise.reject(new TransactionReceiptNotFoundError({ hash })),
  });

  beforeAll(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    client = createExtendedL1Client([started.rpcUrl], MNEMONIC, foundry);
    const hash = await client.deployContract({
      abi: TestERC20Abi,
      bytecode: TestERC20Bytecode,
      args: ['Test', 'TST', client.account.address],
    });
    token = (await client.waitForTransactionReceipt({ hash })).contractAddress!;
  });

  beforeEach(async () => {
    await cheatCodes.setAutomine(true, { silent: true });
    directory = await makeTemporaryDirectory();
    journal = await LiveJournal.create(directory.path, makeLiveConfig());
    balanceBefore = await readBalance();
    mint = {
      to: EthAddress.fromString(token),
      data: encodeFunctionData({ abi: TestERC20Abi, functionName: 'mint', args: [RECIPIENT, 1n] }),
    };
  });

  afterEach(async () => {
    journal.close();
    await directory[Symbol.asyncDispose]();
  });

  afterAll(() => anvil?.stop());

  it('does each operation once, however many times it is asked for', async () => {
    const { transactionHash } = await makeSender().send('mint', mint);
    expect((await makeSender().send('mint', mint)).transactionHash).toBe(transactionHash);
    expect((await (await restart()).send('mint', mint)).transactionHash).toBe(transactionHash);
    expect(await getMinted()).toBe(1n);

    await expect(makeSender().send('mint', { ...mint, aztec: 1n })).rejects.toThrow('another transaction for mint');
    await makeSender().send('mint-again', mint);
    expect(await getMinted()).toBe(2n);
  });

  it.each([true, false])('goes on with the same transaction after a lost answer (RPC took it: %s)', async takesIt => {
    await makeSender(takesIt ? {} : SHORT_WAIT, makeBrokenClient(takesIt))
      .send('mint', mint)
      .then(
        () => expect(takesIt).toBe(true),
        err => {
          expect(takesIt).toBe(false);
          expect(err).toMatchObject({ reason: 'not_included' });
          expect(err.message).not.toContain('secret');
        },
      );
    const [{ hash }] = journal.getL1Operation('mint')!.attempts;

    const sender = await restart();
    // It counts as spent since it was sent, whatever happened to it.
    expect(sender.getSpent().eth).toBeGreaterThan(0n);
    await sender.recover();
    expect((await sender.send('mint', mint)).transactionHash).toBe(hash);
    expect(await getMinted()).toBe(1n);
  });

  it('sends the same transaction again after a reorg', async () => {
    const { transactionHash } = await makeSender().send('mint', mint);
    await cheatCodes.reorg(1);
    expect(await getMinted()).toBe(0n);
    // Anvil keeps the transactions of the blocks that it drops.
    await cheatCodes.dropTransaction(transactionHash);

    const sender = await restart();
    await sender.recover();
    expect((await sender.send('mint', mint)).transactionHash).toBe(transactionHash);
    expect(await getMinted()).toBe(1n);
  });

  it('stops if the nonce was used in a final block and it cannot find how', async () => {
    // The process stops after the RPC takes the transaction, and then the RPC forgets old receipts.
    await cheatCodes.setAutomine(false, { silent: true });
    await expect(makeSender(SHORT_WAIT).send('mint', mint)).rejects.toThrow('Run this again');
    await cheatCodes.setAutomine(true, { silent: true });
    await cheatCodes.mine();
    await cheatCodes.mineUntilFinalized(await cheatCodes.blockNumber());
    const [{ hash, maxCost }] = journal.getL1Operation('mint')!.attempts;
    await restart();
    const sender = makeSender({}, makePrunedClient());
    await expect(sender.send('mint', mint)).rejects.toThrow(hash);
    await expect(sender.recover()).rejects.toThrow(hash);
    expect(await getMinted()).toBe(1n);
    expect(journal.getL1Operation('mint')!.attempts).toHaveLength(1);
    expect(sender.getSpent().eth).toBe(maxCost);
  });

  it('makes another transaction only once the failure of the first one is final', async () => {
    await cheatCodes.setAutomine(false, { silent: true });
    await expect(makeSender(SHORT_WAIT).send('mint', mint)).rejects.toThrow('Run this again');
    const code = await cheatCodes.getBytecode(mint.to);
    await cheatCodes.etch(mint.to, '0xfe');
    await cheatCodes.mine();
    await cheatCodes.etch(mint.to, code);
    await cheatCodes.setAutomine(true, { silent: true });

    await expect((await restart()).send('mint', mint)).rejects.toMatchObject({ reason: 'reverted' });
    expect(journal.getL1Operation('mint')!.attempts).toHaveLength(1);
    await cheatCodes.mineUntilFinalized(await cheatCodes.blockNumber());
    await (await restart()).send('mint', mint);
    expect(await getMinted()).toBe(1n);
    // What the first one cost still counts.
    const [first, second] = journal.getL1Operation('mint')!.attempts;
    expect(first.cost).toBeGreaterThan(0n);
    expect(makeSender().getSpent().eth).toBe(first.cost! + second.maxCost);
  });

  it('does not do again what was done, if the RPC does not have its receipt any more', async () => {
    const { blockNumber } = await makeSender().send('mint', mint);
    await cheatCodes.mineUntilFinalized(blockNumber);
    await expect(makeSender({}, makePrunedClient()).send('mint', mint)).rejects.toThrow('has no receipt');
    expect(await getMinted()).toBe(1n);
    expect(journal.getL1Operation('mint')!.included).toBeDefined();
  });

  it('counts all that a transaction can cost until a reorg cannot change it', async () => {
    const { blockNumber } = await makeSender().send('mint', mint);
    const [{ maxCost }] = journal.getL1Operation('mint')!.attempts;
    expect(makeSender().getSpent().eth).toBe(maxCost);
    await cheatCodes.mineUntilFinalized(blockNumber);
    const sender = makeSender();
    await sender.recover();
    expect(sender.getSpent().eth).toBeLessThan(maxCost);
    expect(sender.getSpent().eth).toBeGreaterThan(0n);
  });

  it('can pay a base fee that is several times higher, and says what waits for a lower one', async () => {
    await cheatCodes.setAutomine(false, { silent: true });
    const { baseFeePerGas } = await client.getBlock();
    const sent = makeSender(SHORT_WAIT).send('mint', mint);
    await expect(sent).rejects.toThrow('Run this again');
    const [{ hash, nonce }] = journal.getL1Operation('mint')!.attempts;

    await cheatCodes.setNextBlockBaseFeePerGas(baseFeePerGas! * 100n);
    await cheatCodes.mine();
    const [waiting, ...others] = await makeSender().findWaiting();
    expect(others).toEqual([]);
    expect(waiting).toMatchObject({ name: 'mint', hash, nonce });
    expect(waiting.maxFeePerGas).toBeGreaterThan(baseFeePerGas! * 4n);
    expect(waiting.maxFeePerGas).toBeLessThan(waiting.baseFeePerGas);

    // The RPC can forget it meanwhile, so what sends it again has to be the same.
    await cheatCodes.setAutomine(true, { silent: true });
    await cheatCodes.setNextBlockBaseFeePerGas(baseFeePerGas! * 4n);
    const { transactionHash, blockNumber } = await (await restart()).send('mint', mint);
    expect(transactionHash).toBe(hash);
    expect((await client.getBlock({ blockNumber })).baseFeePerGas).toBe(baseFeePerGas! * 4n);
    expect(await makeSender().findWaiting()).toEqual([]);
    expect(await getMinted()).toBe(1n);
  });

  it('goes on after a person replaces a transaction that waits', async () => {
    await cheatCodes.setAutomine(false, { silent: true });
    await expect(makeSender(SHORT_WAIT).send('mint', mint)).rejects.toThrow('Run this again');
    const [{ nonce }] = journal.getL1Operation('mint')!.attempts;
    const [{ maxFeePerGas }] = await makeSender().findWaiting();
    const fees = { maxFeePerGas: maxFeePerGas * 2n, maxPriorityFeePerGas: maxFeePerGas };
    const hash = await client.sendTransaction({ to: client.account.address, value: 0n, nonce, ...fees });
    await cheatCodes.setAutomine(true, { silent: true });
    await cheatCodes.mine();
    const { blockNumber } = await client.waitForTransactionReceipt({ hash });
    expect(await makeSender().findWaiting()).toEqual([]);
    await cheatCodes.mineUntilFinalized(blockNumber);

    await expect((await restart()).send('mint', mint)).rejects.toThrow(
      'remove mint from the operations in journal.json',
    );
    journal.close();
    const path = join(directory.path, 'journal.json');
    const { operations: _, ...others } = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...others, operations: {} }));
    await (await restart()).send('mint', mint);
    expect(await getMinted()).toBe(1n);
  });

  it('does not send when the account has transactions of somebody else', async () => {
    await cheatCodes.setAutomine(false, { silent: true });
    await client.sendTransaction({ to: RECIPIENT, value: 1n });
    await expect(makeSender().send('mint', mint)).rejects.toThrow('not of this journal');
    expect(journal.operations).toEqual([]);
    await cheatCodes.mine();
  });

  it('does not send again what is over the limits of now', async () => {
    const aztec = 10n;
    await expect(makeSender(SHORT_WAIT, makeBrokenClient(false)).send('first', { ...mint, aztec })).rejects.toThrow();
    journal.close();
    journal = await LiveJournal.open(directory.path);
    await expect(makeSender({ maxAztec: 9n }).recover()).rejects.toMatchObject({ reason: 'over_limit' });
    await expect(makeSender({ maxEth: 0n }).recover()).rejects.toMatchObject({ reason: 'over_limit' });
    expect(await getMinted()).toBe(0n);
    await makeSender({ maxAztec: aztec }).recover();
    expect(await getMinted()).toBe(1n);
  });

  it('never spends more than its limits, with what it already sent', async () => {
    const aztec = 10n;
    await makeSender({ maxAztec: 15n }).send('first', { ...mint, aztec });
    const { eth, aztec: spent } = makeSender().getSpent();
    expect(spent).toBe(aztec);
    expect(eth).toBeGreaterThan(0n);

    await expect(makeSender({ maxAztec: 15n }).send('second', { ...mint, aztec })).rejects.toMatchObject({
      reason: 'over_limit',
    });
    await expect(makeSender({ maxEth: eth }).send('second', mint)).rejects.toMatchObject({ reason: 'over_limit' });
    expect(await getMinted()).toBe(1n);
    expect(journal.operations).toHaveLength(1);
    // What it did already costs nothing more.
    await makeSender({ maxEth: eth, maxAztec: aztec }).send('first', { ...mint, aztec });
    await makeSender({ maxAztec: 20n }).send('second', { ...mint, aztec });
    expect(await getMinted()).toBe(2n);
  });
});
