import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { type Hex, keccak256 } from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { getPublicClient } from '../client.js';
import { type Anvil, EthCheatCodes, describeWithAnvil, startAnvil } from '../test/index.js';
import type { ViemPublicClient } from '../types.js';
import type { L1Attempt } from './attempt.js';
import { L1AttemptJournal } from './l1_attempt_journal.js';
import type { IL1AttemptStore } from './store.js';

/** The first account of anvil's default mnemonic. */
const FUNDED_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

describeWithAnvil('L1AttemptJournal on anvil', () => {
  let anvil: Anvil;
  let client: ViemPublicClient;
  let cheatCodes: EthCheatCodes;
  let account: PrivateKeyAccount;
  let sender: EthAddress;
  let journal: L1AttemptJournal;

  beforeAll(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    client = getPublicClient({ l1RpcUrls: [started.rpcUrl], l1ChainId: foundry.id });
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    account = privateKeyToAccount(FUNDED_KEY);
    sender = EthAddress.fromString(account.address);

    const store: IL1AttemptStore = {
      saveAttempts: () => Promise.resolve(),
      loadAttempts: () => Promise.resolve([]),
      deleteAttempts: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    journal = await L1AttemptJournal.open({ client, store, l1ChainId: foundry.id, senders: [sender] });
    await cheatCodes.mine(3);
  });

  afterAll(async () => {
    await journal?.stop();
    await anvil?.stop();
  });

  const reconcile = async () => {
    const { number, hash } = await client.getBlock({ blockTag: 'latest', includeTransactions: false });
    return await journal.reconcile({ number, hash });
  };

  /** Signs a transfer for the next block and records it, without sending it. */
  const signAndRecord = async (value: bigint) => {
    const status = journal.getSenderStatus(sender);
    if (status.type !== 'available') {
      throw new Error(`Account is fenced: ${status.reason}`);
    }
    const { nonce } = status;
    const fees = { maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 1n };
    const to = EthAddress.random().toString();
    const serializedTransaction = await account.signTransaction({
      chainId: foundry.id,
      type: 'eip1559',
      nonce,
      gas: 21_000n,
      to,
      value,
      ...fees,
    });
    const parent = await client.getBlock({ blockTag: 'latest', includeTransactions: false });
    const attempt = await journal.record({
      hash: keccak256(serializedTransaction),
      deployment: { rollupVersion: 1, ledger: '0x01', vault: EthAddress.random() },
      route: { type: 'private', endpointIds: ['TEST'] },
      target: { blockNumber: parent.number + 1n, parentHash: parent.hash },
      role: 'execute',
      work: [{ key: `transfer-${value}` }],
      payee: EthAddress.random(),
      sender,
      nonce,
      gasLimit: 21_000n,
      value,
      ...fees,
    });
    return { attempt, send: () => client.sendRawTransaction({ serializedTransaction }) };
  };

  const getState = ({ hash }: L1Attempt) => journal.getAttempts().find(attempt => attempt.hash === hash)?.state;

  it('follows two transactions with one nonce through a miss, a late inclusion, a reorg and finality', async () => {
    await reconcile();
    const first = await signAndRecord(1n);
    await cheatCodes.mine();
    await reconcile();
    expect(getState(first.attempt)).toMatchObject({ type: 'missed' });

    const second = await signAndRecord(2n);
    expect(second.attempt.nonce).toBe(first.attempt.nonce);
    const receipt = await waitForReceipt(await first.send());
    await reconcile();
    expect(getState(first.attempt)).toEqual({
      type: 'mined',
      irreversible: false,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      status: 'success',
      cost: receipt.gasUsed * receipt.effectiveGasPrice,
    });
    expect(getState(second.attempt)).toMatchObject({ type: 'displaced', winner: first.attempt.hash });

    await cheatCodes.reorgWithReplacement(1);
    const { reorgedSenders } = await reconcile();
    expect(reorgedSenders).toEqual([sender]);
    expect(getState(first.attempt)).toMatchObject({ type: 'missed' });

    await waitForReceipt(await second.send());
    await cheatCodes.mine(3);
    await reconcile();
    expect(getState(first.attempt)).toEqual({ type: 'displaced', irreversible: true, winner: second.attempt.hash });
    expect(getState(second.attempt)).toMatchObject({ type: 'mined', irreversible: true });
  });

  const waitForReceipt = (hash: Hex) => client.waitForTransactionReceipt({ hash, pollingInterval: 100 });
});
