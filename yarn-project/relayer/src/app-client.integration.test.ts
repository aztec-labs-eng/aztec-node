import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type QuotedRequest, RelayClient, type RelayClientOptions, type RelayL1Wallet } from '@aztec-labs/relay-client';
import { getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import {
  DEFAULT_RELAY_PRIORITY_FEE_SETTINGS,
  RELAY_VAULT_ABI,
  type RelayDepositRecord,
  type RelayRequestDraft,
  buildProofRequest,
  buildRelayCall,
  buildVanillaRequest,
  convertToAztec,
  createRelayRequestRecord,
  encodeDeposit,
  encodeExecuteCalldata,
  parseRelayDepositRecord,
  parseRelayRequestDraft,
  parseRelayRequestRecord,
  serializeRelayDepositRecord,
  serializeRelayRequestRecord,
  suggestOffer,
} from '@aztec-labs/relay-lib';
import { type RelayRequestStatus, readRelayMarket } from '@aztec-labs/relay-lib/client';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { SuggestedRelayPrices } from '@aztec-labs/stdlib/interfaces/client';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';
import {
  type Hex,
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  publicActions,
} from 'viem';
import { foundry } from 'viem/chains';

import { TestAppL2 } from './test/app_l2.js';
import { type RelayL1, deployRelayTarget, getTokens, setTokens, setVaultFunds, startRelayL1 } from './test/relay_l1.js';

const AZTEC = 10n ** 18n;
const PAYEE = EthAddress.fromNumber(0xfee);

/** What apps do with the client, with the real contracts on L1 and a fake L2. */
describeWithAnvil('client of apps', () => {
  jest.setTimeout(120_000);

  const app = AztecAddress.fromNumberUnsafe(4);
  const from = AztecAddress.fromNumberUnsafe(5);
  let l1: RelayL1;
  let depositor: EthAddress;
  let token: EthAddress;
  let target: EthAddress;
  let snapshot: Hex;
  let l2: TestAppL2;
  let client: RelayClient;

  beforeAll(async () => {
    l1 = await startRelayL1({ release: await getRelayRelease() });
    depositor = EthAddress.fromString(l1.client.account.address);
    const vault = { address: l1.contracts.vault.toString(), abi: RELAY_VAULT_ABI } as const;
    token = EthAddress.fromString(await l1.publicClient.readContract({ ...vault, functionName: 'AZTEC' }));
    await setVaultFunds(l1, 1_000_000n * AZTEC);
    await setTokens(l1, depositor, 100n * AZTEC);
    target = await deployRelayTarget(l1.client);
    // Forge's deployment tips can dominate the fee history when deployment spans several blocks.
    await mine(DEFAULT_RELAY_PRIORITY_FEE_SETTINGS.blockCount);
    snapshot = await takeSnapshot();
  });

  afterAll(() => l1?.anvil.stop());

  beforeEach(async () => {
    l2 = new TestAppL2(l1);
    client = await createClient();
  });

  afterEach(async () => {
    await goBackTo(snapshot);
    snapshot = await takeSnapshot();
  });

  const takeSnapshot = () => l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  const goBackTo = (id: Hex) => l1.cheatCodes.rpcCall('evm_revert', [id]);
  const mine = (blocks: number) => l1.cheatCodes.rpcCall('anvil_mine', [blocks]);

  /** Delivers the credit of an interaction with the ledger, as the wallet would. */
  const deliver = async (interaction: ContractFunctionInteraction) => {
    const { name, args } = await interaction.getFunctionCall();
    expect(name).toBe('credit_public');
    const [credited, amount, leafIndex] = args.map(arg => arg.toBigInt());
    const { credits } = await readCredits();
    const credit = credits.find(({ messageIndex }) => messageIndex === leafIndex)!;
    expect(credit).toMatchObject({ app: new Fr(credited).toString(), amount });
    await l2.credit(AztecAddress.fromStringUnsafe(credit.app), amount, Fr.fromHexString(credit.messageHash));
  };

  const createClient = (options: Partial<RelayClientOptions> = {}) => {
    const wallet = mock<Wallet>();
    const { l1ChainId, rollupVersion } = l1.deployment;
    wallet.getChainInfo.mockResolvedValue({ chainId: new Fr(l1ChainId), version: new Fr(rollupVersion) });
    return RelayClient.create({
      node: l2.node,
      l1Client: l1.client,
      wallet,
      manifest: l1.manifest,
      senders: { sendL2: (_name, interaction) => deliver(interaction) },
      pollingIntervalMs: 5,
      ...options,
    } as RelayClientOptions);
  };

  /** Reads the deposits and the pushes of the vault. */
  const readCredits = async () => {
    const logs = await l1.publicClient.getContractEvents({
      address: l1.contracts.vault.toString(),
      abi: RELAY_VAULT_ABI,
      eventName: 'CreditSent',
      strict: true,
      fromBlock: 0n,
    });
    return { credits: logs.map(({ args }) => args), hashes: logs.map(({ transactionHash }) => transactionHash) };
  };

  const send = async (to: EthAddress, data: Hex): Promise<Hex> => {
    const hash = await l1.client.sendTransaction({ to: to.toString(), data });
    expect((await l1.client.waitForTransactionReceipt({ hash })).status).toBe('success');
    return hash;
  };

  const approve = (amount: bigint) => {
    const args = [l1.contracts.vault.toString(), amount] as const;
    return send(token, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args }));
  };

  const getAllowance = () =>
    l1.publicClient.readContract({
      address: token.toString(),
      abi: erc20Abi,
      functionName: 'allowance',
      args: [depositor.toString(), l1.contracts.vault.toString()],
    });

  const getNonce = () => l1.publicClient.getTransactionCount({ address: depositor.toString() });

  /** An L1 client whose key is in another program, such as the wallet of a browser. */
  const createWalletOfOther = () =>
    createWalletClient({
      account: depositor.toString(),
      chain: foundry,
      transport: http(l1.rpcUrl),
      pollingInterval: 100,
    }).extend(publicActions) as RelayL1Wallet;

  /** Keeps records in the way that apps do. */
  const makeStore = () => {
    const files: string[] = [];
    return {
      files,
      save: (record: RelayDepositRecord) => Promise.resolve(void files.push(serializeRelayDepositRecord(record))),
      load: (index = files.length - 1) => parseRelayDepositRecord(files[index]),
    };
  };

  describe('deposits', () => {
    const expectDeposits = async (count: number, amount: bigint) => {
      expect((await readCredits()).credits).toHaveLength(count);
      expect(await getTokens(l1, depositor)).toBe(100n * AZTEC - BigInt(count) * amount);
    };

    it('approves exactly the deposit, and delivers it', async () => {
      await approve(AZTEC);
      const store = makeStore();
      const result = await client.fundApp(app, 3n * AZTEC, { from, save: store.save });
      expect(result).toMatchObject({ status: 'delivered', balance: 3n * AZTEC, record: await store.load() });
      expect(await l2.getBalance(app)).toBe(3n * AZTEC);
      expect(await getAllowance()).toBe(0n);
      await expectDeposits(1, 3n * AZTEC);
    });

    it('replaces a lower allowance of a token that only takes a new one if there is none', async () => {
      await approve(AZTEC);
      const { call } = l1.client;
      const strict = await createClient({
        l1Client: {
          ...l1.client,
          call: async args => {
            const isApproval = args.to === token.toString();
            const { args: [, value] = [] } = isApproval
              ? decodeFunctionData({ abi: erc20Abi, data: args.data! })
              : { args: undefined };
            if (value && (await getAllowance()) > 0n) {
              throw new Error('Set the allowance to zero first');
            }
            return await call(args);
          },
        } as RelayL1Wallet,
      });
      expect(await strict.fundApp(app, 3n * AZTEC, { from })).toMatchObject({ status: 'delivered' });
      expect(await getAllowance()).toBe(0n);
    });

    it('leaves an allowance that is enough as it is', async () => {
      await approve(10n * AZTEC);
      const nonce = await getNonce();
      expect(await client.fundApp(app, 3n * AZTEC, { from })).toMatchObject({ status: 'delivered' });
      expect(await getNonce()).toBe(nonce + 1);
      expect(await getAllowance()).toBe(7n * AZTEC);
    });

    it('sends nothing without the tokens, or if the record cannot be saved', async () => {
      const nonce = await getNonce();
      await expect(client.fundApp(app, 101n * AZTEC, { from })).rejects.toMatchObject({ reason: 'insufficient_funds' });
      expect(await getNonce()).toBe(nonce);
      const save = () => Promise.reject(new Error('The disk is full'));
      await expect(client.fundApp(app, AZTEC, { from, save })).rejects.toThrow('The disk is full');
      await expectDeposits(0, AZTEC);
    });

    /** Asks L1 more than what the client asks between two steps, so that it takes the next one if it does not wait. */
    const giveTimeToGoOn = async () => {
      for (let i = 0; i < 30; i++) {
        await getNonce();
      }
    };

    it('sends nothing until the signed deposit is saved', async () => {
      await approve(AZTEC);
      const nonce = await getNonce();
      const broadcasts: Hex[] = [];
      const recording = await createClient({
        l1Client: {
          ...l1.client,
          sendRawTransaction: args => {
            broadcasts.push(args.serializedTransaction);
            return l1.client.sendRawTransaction(args);
          },
        } as RelayL1Wallet,
      });
      let saved: RelayDepositRecord | undefined;
      const save = async (record: RelayDepositRecord) => {
        await giveTimeToGoOn();
        expect(broadcasts).toEqual([]);
        expect(await getNonce()).toBe(nonce);
        saved = record;
      };
      const { record } = await recording.fundApp(app, AZTEC, { save });
      expect(saved).toEqual(record);
      expect(broadcasts).toEqual([saved!.signedTransaction]);
      await expectDeposits(1, AZTEC);
    });

    it('asks a browser wallet for the deposit only after its record is saved', async () => {
      const wallet = createWalletOfOther();
      const steps: string[] = [];
      const other = await createClient({
        l1Client: {
          ...wallet,
          sendTransaction: async transaction => {
            steps.push('send');
            return await wallet.sendTransaction!(transaction);
          },
        } as RelayL1Wallet,
      });
      await approve(AZTEC);
      const save = async ({ txHash, isNonceConfirmed }: RelayDepositRecord) => {
        await giveTimeToGoOn();
        steps.push(isNonceConfirmed ? 'save nonce' : txHash ? 'save hash' : 'save');
      };
      await other.fundApp(app, AZTEC, { save });
      expect(steps).toEqual(['save', 'send', 'save hash', 'save nonce']);
    });

    it('goes on with a deposit that was sent right before a failure', async () => {
      const store = makeStore();
      const failing = await createClient({
        l1Client: {
          ...l1.client,
          sendRawTransaction: async args => {
            await l1.client.sendRawTransaction(args);
            throw new Error('The connection closed');
          },
          getTransaction: () => Promise.reject(new Error('The connection closed')),
        } as RelayL1Wallet,
      });
      await approve(AZTEC);
      await expect(failing.fundApp(app, AZTEC, { from, save: store.save })).rejects.toThrow('The connection closed');
      expect(store.files).toHaveLength(1);
      expect(await client.resumeFunding(await store.load(), { from })).toMatchObject({ status: 'delivered' });
      expect(await client.resumeFunding(await store.load(), { from })).toMatchObject({ status: 'delivered' });
      await expectDeposits(1, AZTEC);
      expect(await l2.getBalance(app)).toBe(AZTEC);
    });

    it('finds the deposit of a wallet whose hash was never saved', async () => {
      const store = makeStore();
      const save = async (record: RelayDepositRecord) => {
        if (record.txHash) {
          await l1.client.waitForTransactionReceipt({ hash: record.txHash });
          throw new Error('The page was closed');
        }
        await store.save(record);
      };
      const other = await createClient({ l1Client: createWalletOfOther() });
      await expect(other.fundApp(app, AZTEC, { from, save })).rejects.toThrow('The page was closed');
      const record = await store.load();
      expect(record.txHash).toBeUndefined();
      expect(await other.resumeFunding(record, { from, save: store.save })).toMatchObject({ status: 'delivered' });
      expect(await store.load()).toMatchObject({ txHash: (await readCredits()).hashes[0] });
      await expectDeposits(1, AZTEC);
    });

    it('sends nothing if nobody can tell whether a wallet sent the deposit', async () => {
      const first = await client.fundApp(app, AZTEC, { from });
      const { record } = first;
      const { hashes } = await readCredits();
      const unknown = { status: 'unknown', reason: 'nonce-not-confirmed', candidates: hashes };
      const lost = { ...record, nonce: record.nonce + 5, txHash: undefined, signedTransaction: undefined };
      expect(await client.resumeFunding(lost, { from })).toMatchObject(unknown);
      // Another transaction has the nonce that the wallet was asked to use, which does not tell what it did.
      const used = { ...lost, nonce: record.nonce - 1 };
      expect(await client.resumeFunding(used, { from })).toMatchObject(unknown);
      expect(await client.resumeFunding({ ...used, txHash: keccak256('0x') }, { from })).toMatchObject(unknown);
      await expectDeposits(1, AZTEC);
    });

    it('does not say that nothing was sent if a wallet used another nonce and its hash was never saved', async () => {
      const wallet = createWalletOfOther();
      const store = makeStore();
      const hashes: Hex[] = [];
      const other = await createClient({
        l1Client: {
          ...wallet,
          sendTransaction: async transaction => {
            // The person sends something else first, which takes the nonce that the client asked for.
            await send(PAYEE, '0x');
            hashes.push(await wallet.sendTransaction!({ ...transaction, nonce: transaction.nonce + 1 }));
            await l1.client.waitForTransactionReceipt({ hash: hashes[0] });
            throw new Error('The page was closed');
          },
        } as RelayL1Wallet,
      });
      await approve(AZTEC);
      await expect(other.fundApp(app, AZTEC, { from, save: store.save })).rejects.toThrow('The page was closed');
      const record = await store.load();
      expect(await other.resumeFunding(record, { from })).toMatchObject({
        status: 'unknown',
        reason: 'nonce-not-confirmed',
        candidates: hashes,
      });
      expect(await l2.getBalance(app)).toBe(0n);
      // The hash is in the history of the wallet.
      expect(await other.resumeFunding({ txHash: hashes[0] }, { from })).toMatchObject({ status: 'delivered' });
      await expectDeposits(1, AZTEC);
    });

    it('makes another deposit of the same amount only when asked for it', async () => {
      const first = await client.fundApp(app, AZTEC, { from });
      const second = await client.fundApp(app, AZTEC, { from });
      expect(second.record.txHash).not.toBe(first.record.txHash);
      expect(second).toMatchObject({ status: 'delivered', balance: 2n * AZTEC });
      await expectDeposits(2, AZTEC);
    });

    it('succeeds if somebody else delivers the deposit first', async () => {
      const slow = await createClient({
        senders: {
          sendL2: async (_name, interaction) => {
            await deliver(interaction);
            await deliver(interaction);
          },
        },
      });
      expect(await slow.fundApp(app, AZTEC, { from })).toMatchObject({ status: 'delivered', balance: AZTEC });
      expect(await l2.getBalance(app)).toBe(AZTEC);
    });

    it('fails if the delivery fails and nobody else delivers the deposit', async () => {
      const failing = await createClient({ senders: { sendL2: () => Promise.reject(new Error('No fee juice')) } });
      const store = makeStore();
      await expect(failing.fundApp(app, AZTEC, { from, save: store.save })).rejects.toThrow('No fee juice');
      expect(await client.resumeFunding(await store.load(), { from })).toMatchObject({ status: 'delivered' });
      await expectDeposits(1, AZTEC);
    });

    it('says how far a deposit is when the time is over, and goes on from its hash', async () => {
      l2.hasMessages = false;
      const { status, record } = await client.fundApp(app, AZTEC);
      const txHash = record.txHash!;
      expect(await client.resumeFunding({ txHash })).toMatchObject({ status: 'deposited', isFinal: false });
      await mine(100);
      expect(await client.resumeFunding({ txHash })).toMatchObject({ status: 'deposited', isFinal: true });
      expect(await client.resumeFunding({ txHash })).toMatchObject({ status, reason: 'no-l2-account' });
      expect(await client.resumeFunding({ txHash }, { from, timeoutS: 0 })).toMatchObject({
        status: 'deposited',
        reason: 'not-delivered',
      });
      l2.hasMessages = true;
      expect(await client.resumeFunding({ txHash }, { from })).toMatchObject({ status: 'delivered', balance: AZTEC });
      await expectDeposits(1, AZTEC);
    });

    describe('what counts as the deposit', () => {
      /** Makes a deposit, and returns its record and a client whose RPC gives something else. */
      const depositWith = async (change: (record: RelayDepositRecord) => Partial<RelayL1Wallet>) => {
        const { record } = await client.fundApp(app, AZTEC);
        // Without the signed bytes, the record alone does not tell what the transaction with the hash does.
        const saved = { ...record, signedTransaction: undefined, isNonceConfirmed: true };
        const l1Client = { ...l1.client, ...change(saved) } as RelayL1Wallet;
        return { record: saved, other: await createClient({ l1Client }) };
      };

      it.each<[string, object]>([
        ['vault', { to: PAYEE.toString() }],
        ['call', { input: encodeDeposit(app, AZTEC + 1n) }],
        ['chain', { chainId: 5 }],
        ['account', { from: PAYEE.toString() }],
        ['nonce', { nonce: 1234 }],
      ])('is not a transaction with another %s', async (name, change) => {
        const { record, other } = await depositWith(() => ({
          getTransaction: (async (args: { hash: Hex }) => ({
            ...(await l1.client.getTransaction(args)),
            ...change,
          })) as never,
        }));
        const unknown = { status: 'unknown', reason: 'contradictory', candidates: [record.txHash] };
        expect(await other.resumeFunding(record, { from })).toMatchObject(unknown);
        // A hash alone says nothing about the nonce.
        if (name !== 'nonce') {
          await expect(other.resumeFunding({ txHash: record.txHash! })).rejects.toMatchObject({
            reason: 'not_a_deposit',
          });
        }
        expect(await l2.getBalance(app)).toBe(0n);
      });

      it('is not a transaction without the event of the vault', async () => {
        const { record, other } = await depositWith(() => ({
          getTransactionReceipt: async (args: { hash: Hex }) => ({
            ...(await l1.client.getTransactionReceipt(args)),
            logs: [],
          }),
        }));
        expect(await other.resumeFunding(record, { from })).toMatchObject({
          status: 'unknown',
          reason: 'contradictory',
        });
      });

      it.each<[string, Partial<RelayL1Wallet>]>([
        ['events', { getLogs: () => Promise.reject(new Error('Pruned')) }],
        [
          'past nonces',
          {
            getTransactionCount: args =>
              args.blockNumber === undefined
                ? l1.client.getTransactionCount(args)
                : Promise.reject(new Error('Missing trie node')),
          },
        ],
        [
          'transactions of the block',
          {
            getBlock: (async (args: Parameters<RelayL1Wallet['getBlock']>[0]) => ({
              ...(await l1.client.getBlock(args)),
              ...(args?.includeTransactions && { transactions: [] }),
            })) as RelayL1Wallet['getBlock'],
          },
        ],
      ])('is unknown if its nonce was used and the RPC does not have the %s', async (_name, change) => {
        await approve(AZTEC);
        const before = await takeSnapshot();
        const { record } = await client.fundApp(app, AZTEC);
        await goBackTo(before);
        await send(PAYEE, '0x');
        const other = await createClient({ l1Client: { ...l1.client, ...change } as RelayL1Wallet });
        expect(await other.resumeFunding(record, { from })).toMatchObject({
          status: 'unknown',
          reason: 'history-unavailable',
        });
        await expectDeposits(0, AZTEC);
      });

      it('takes a transaction that a wallet sent in its place, with a higher fee', async () => {
        await approve(AZTEC);
        const before = await takeSnapshot();
        const { record } = await client.fundApp(app, AZTEC);
        await goBackTo(before);
        const txHash = await send(l1.contracts.vault, encodeDeposit(app, AZTEC));
        const resumed = await client.resumeFunding(record, { from });
        expect(resumed).toMatchObject({ status: 'delivered', record: { txHash, nonce: record.nonce } });
        await expectDeposits(1, AZTEC);
      });
    });

    describe('after a reorg', () => {
      /** Makes a deposit, and takes L1 back to before it. */
      const loseDeposit = async (options: Partial<RelayClientOptions> = {}): Promise<RelayDepositRecord> => {
        await approve(AZTEC);
        const before = await takeSnapshot();
        const { record } = await (await createClient(options)).fundApp(app, AZTEC);
        await expectDeposits(1, AZTEC);
        await goBackTo(before);
        await expectDeposits(0, AZTEC);
        return record;
      };

      it('sends the same transaction again', async () => {
        const record = await loseDeposit();
        const result = await client.resumeFunding(record, { from });
        expect(result).toMatchObject({ status: 'delivered', isFinal: false, record: { txHash: record.txHash } });
        expect((await readCredits()).hashes).toEqual([record.txHash]);
      });

      it('waits for the wallet that has the transaction', async () => {
        const record = await loseDeposit({ l1Client: createWalletOfOther() });
        expect(await client.resumeFunding(record, { from, timeoutS: 0 })).toEqual({ status: 'pending', record });
        await expectDeposits(0, AZTEC);
      });

      it('says that the deposit is gone if another transaction took its nonce, and when that is final', async () => {
        const record = await loseDeposit();
        const transactionHash = await send(PAYEE, '0x');
        const gone = { status: 'not-deposited', reason: 'nonce-used', transactionHash, record } as const;
        expect(await client.resumeFunding(record, { from })).toEqual({ ...gone, isFinal: false });
        await mine(100);
        expect(await client.resumeFunding(record, { from })).toEqual({ ...gone, isFinal: true });
        await expectDeposits(0, AZTEC);
      });
    });

    it('says that a deposit reverted', async () => {
      const nonce = await getNonce();
      const fromBlock = await l1.publicClient.getBlockNumber({ cacheTime: 0 });
      const signedTransaction = await l1.client.account.signTransaction!({
        type: 'eip1559',
        chainId: foundry.id,
        to: l1.contracts.vault.toString(),
        data: encodeDeposit(app, AZTEC),
        nonce,
        gas: 300_000n,
        maxFeePerGas: 10n ** 11n,
        maxPriorityFeePerGas: 1n,
      });
      const { deployment } = l1;
      const transactionHash = keccak256(signedTransaction);
      const txHash = transactionHash;
      const record = { deployment, app, amount: AZTEC, depositor, nonce, fromBlock, txHash, signedTransaction };
      expect(await client.resumeFunding(record as RelayDepositRecord, { from })).toMatchObject({
        status: 'not-deposited',
        reason: 'reverted',
        transactionHash,
        isFinal: false,
      });
    });

    it('rejects the record of another deployment', async () => {
      const { record } = await client.fundApp(app, AZTEC, { from });
      const deployment = { ...record.deployment, vault: EthAddress.random() };
      const other = { ...record, deployment, signedTransaction: undefined };
      await expect(client.resumeFunding(other)).rejects.toMatchObject({ reason: 'wrong_deployment' });
    });
  });

  describe('credits', () => {
    it('delivers everything that was sent to an app, whoever sent it, and only once', async () => {
      l2.hasMessages = false;
      await client.fundApp(app, AZTEC);
      await client.fundApp(app, 2n * AZTEC);
      expect(await client.recoverCredits(app, { from, dryRun: true })).toMatchObject({ delivered: [], balance: 0n });
      const waiting = await client.recoverCredits(app, { from, timeoutS: 0 });
      expect(waiting.waiting.map(({ amount, status }) => ({ amount, status }))).toEqual([
        { amount: AZTEC, status: 'sent' },
        { amount: 2n * AZTEC, status: 'sent' },
      ]);
      l2.hasMessages = true;
      const recovered = await client.recoverCredits(app, { from });
      expect(recovered).toMatchObject({ waiting: [], balance: 3n * AZTEC, pendingInVault: 0n });
      expect(recovered.delivered).toHaveLength(2);
      expect(await client.recoverCredits(app, { from })).toMatchObject({ delivered: [], waiting: [] });
      expect(await l2.getBalance(app)).toBe(3n * AZTEC);
    });
  });

  describe('requests', () => {
    const TARGET_GAS = 100_000;
    const options = { targetGas: TARGET_GAS, validForS: 3600, maxCost: 1000n * AZTEC };

    beforeEach(() => l2.addBalance(app, 1000n * AZTEC));

    const build = (others: Partial<Parameters<RelayClient['buildVanillaRequest']>[2]> = {}) =>
      client.buildVanillaRequest(app, { target, calldata: '0x12345678' }, { ...options, ...others });

    /** A function of the app that makes a request when its transaction is in a block. */
    const makeInteraction = ({ id, core }: QuotedRequest, onSend: () => void = () => {}) => {
      const interaction = mock<ContractFunctionInteraction>();
      interaction.simulate.mockResolvedValue({ result: id.toBigInt() } as never);
      interaction.send.mockImplementation((async () => {
        const txHash = await l2.issue([core]);
        onSend();
        return { txHash };
      }) as never);
      return interaction;
    };

    const execute = async ({ core, payload }: QuotedRequest) => {
      const calldata = encodeExecuteCalldata(buildRelayCall(core, payload!, { witnesses: [] }), PAYEE);
      const hash = await send(EthAddress.fromString(l1.executor), calldata);
      return await l1.publicClient.getTransactionReceipt({ hash });
    };

    const warp = async (seconds: number) => {
      const { timestamp } = await l1.publicClient.getBlock();
      await l1.cheatCodes.warp(Number(timestamp) + seconds);
    };

    it('makes a request that pays a relayer at least what it spends', async () => {
      const request = await build();
      const record = await client.sendRequest(request, makeInteraction(request), { from });
      const { gasUsed, effectiveGasPrice } = await execute(request);
      const { outcome, status } = await client.waitForExecution(record, { timeoutS: 0 });
      expect(outcome).toBe('executed');
      const { gasPayment } = status.execution as { gasPayment: bigint };
      const { expected, reserved } = request.costs;
      expect(gasPayment).toBeLessThanOrEqual(expected.gasPayment);
      expect(gasPayment + request.terms.relayTip).toBeLessThanOrEqual(reserved.total);
      const spent = (gasUsed * effectiveGasPrice * 10n ** 12n) / request.market.ethPerFeeAsset;
      expect(gasPayment + request.terms.relayTip).toBeGreaterThan(spent);
    });

    it('expects the cost that the executor charges', async () => {
      // The target uses almost no gas.
      const request = await client.buildRequest(
        app,
        options,
        (requestContext, terms) =>
          buildVanillaRequest(requestContext, { target, calldata: '0x12345678' }, { ...terms, targetGas: TARGET_GAS }),
        1000,
      );
      const record = await client.sendRequest(request, makeInteraction(request), { from });
      await execute(request);
      const { execution } = await client.getRequestStatus(record);
      const { gasPayment } = execution as { gasPayment: bigint };
      const { expected } = request.costs;
      expect(gasPayment).toBeLessThanOrEqual(expected.gasPayment);
      expect(gasPayment).toBeGreaterThan((expected.gasPayment * 80n) / 100n);
    });

    it('builds nothing that can cost more than the limit', async () => {
      const { costs } = await build();
      await expect(build({ maxCost: costs.reserved.total / 2n })).rejects.toMatchObject({
        reason: 'over_budget',
        message: expect.stringMatching(/up to .* AZTEC, and the limit is /),
        exceeded: [{ name: 'maxCost', value: costs.reserved.total, limit: costs.reserved.total / 2n }],
      });
    });

    it('says when the tip that it suggests is above the limit of the app, and builds with one that the app chooses', async () => {
      const { relayTip } = (await build()).terms;
      const limits = { relayTip: relayTip / 2n };
      await expect(build({ limits })).rejects.toMatchObject({
        reason: 'over_budget',
        exceeded: [{ name: 'relayTip', value: relayTip, limit: relayTip / 2n }],
      });
      expect((await build({ limits, relayTip: relayTip / 2n })).terms.relayTip).toBe(relayTip / 2n);
    });

    it('makes up in the tip for a price cap that is under the prices of now', async () => {
      const usual = await build();
      const cheap = await build({ maxAztecPerGas: 1n });
      const { baseFee, priorityFee } = cheap.market;
      const missing = convertToAztec(BigInt(cheap.terms.maxTotalGasLimit) * (baseFee + priorityFee), cheap.market);
      expect(cheap.terms.relayTip - usual.terms.relayTip).toBeGreaterThan((missing * 9n) / 10n);
    });

    describe('with the prices of the node', () => {
      const HISTORICAL_BASE_FEE = 12_345n;

      const getPrices = async (): Promise<SuggestedRelayPrices> => {
        const { number, hash, timestamp } = await l1.publicClient.getBlock();
        return {
          l1Block: { number, hash, timestamp },
          readAt: timestamp,
          baseFee: 1_000_000n,
          priorityFee: 2_500_000n,
          settlementPriorityFee: 2n,
          priorityFeeSettings: { percentile: 25, blockCount: 8 },
          historicalBaseFee: HISTORICAL_BASE_FEE,
          ethPerFeeAsset: 10n ** 9n,
        };
      };

      it('uses them, with the fee of the vault and separate execution vs settlement priority fees', async () => {
        const prices = await getPrices();
        l2.node.getSuggestedRelayPrices.mockResolvedValue(prices);
        const { market, terms } = await build();
        const { baseFee, priorityFee, settlementPriorityFee, priorityFeeSettings, ethPerFeeAsset } = prices;
        const expected = {
          baseFee,
          priorityFee,
          settlementPriorityFee,
          priorityFeeSettings,
          ethPerFeeAsset,
          historicalBaseFee: HISTORICAL_BASE_FEE,
        };
        expect(market).toMatchObject({ ...expected, source: 'node', l1Block: { hash: prices.l1Block.hash } });
        const { tipFeeBps } = await readRelayMarket(l1.deployment, { l1: l1.publicClient }, terms.deadline);
        expect(market.tipFeeBps).toBe(tipFeeBps);
        expect(terms.relayTip).toBe(suggestOffer({ ...expected, tipFeeBps }).relayTip);
        // Execution priority cap reflects execution priorityFee, not settlementPriorityFee.
        expect(terms.maxPriorityAztecPerGas).toBe(suggestOffer({ ...expected, tipFeeBps }).maxPriorityAztecPerGas);
      });

      it('estimates with the base fee of now if the node does not know the history', async () => {
        l2.node.getSuggestedRelayPrices.mockResolvedValue({ ...(await getPrices()), historicalBaseFee: null });
        const { market, terms } = await build();
        expect(market).toMatchObject({ source: 'node', baseFee: 1_000_000n });
        expect(terms.relayTip).toBe(suggestOffer({ ...market, historicalBaseFee: undefined }).relayTip);
      });

      it('reads L1 directly when client priorityFee settings do not match the node, and uses node when they match', async () => {
        const prices = await getPrices();
        l2.node.getSuggestedRelayPrices.mockResolvedValue(prices);
        const customClient = await createClient({ priorityFee: { percentile: 50, blockCount: 4 } });
        const fromL1 = await customClient.quoteExecution({
          targetGas: TARGET_GAS,
          fixedArgsLength: 0,
          validForS: 3600,
        });
        expect(fromL1.market).toMatchObject({
          source: 'l1',
          priorityFeeSettings: { percentile: 50, blockCount: 4 },
        });
        expect(fromL1.market.historicalBaseFee).toBeUndefined();

        l2.node.getSuggestedRelayPrices.mockResolvedValue({
          ...prices,
          priorityFee: 4_000_000n,
          priorityFeeSettings: { percentile: 50, blockCount: 4 },
        });
        const fromNode = await customClient.quoteExecution({
          targetGas: TARGET_GAS,
          fixedArgsLength: 0,
          validForS: 3600,
        });
        expect(fromNode.market).toMatchObject({
          source: 'node',
          priorityFee: 4_000_000n,
          settlementPriorityFee: 2n,
          priorityFeeSettings: { percentile: 50, blockCount: 4 },
        });
      });

      it.each([
        ['does not have the method', () => Promise.reject(new Error('Method not found'))],
        ['cannot read L1', () => Promise.reject(new Error('The node could not read the prices from L1'))],
        [
          'is of an older version without settlementPriorityFee or priorityFeeSettings',
          async () => {
            const legacy = await getPrices();
            Reflect.deleteProperty(legacy, 'settlementPriorityFee');
            Reflect.deleteProperty(legacy, 'priorityFeeSettings');
            return legacy;
          },
        ],
        [
          'is behind L1',
          async () => {
            const { l1Block, ...prices } = await getPrices();
            return { ...prices, l1Block: { ...l1Block, timestamp: l1Block.timestamp - 200n } };
          },
        ],
      ])('reads L1 itself if the node %s', async (_, answer) => {
        l2.node.getSuggestedRelayPrices.mockImplementation(answer);
        const { market } = await build();
        const { hash, baseFeePerGas } = await l1.publicClient.getBlock();
        expect(market).toMatchObject({ source: 'l1', l1Block: { hash }, baseFee: baseFeePerGas });
        expect(market.historicalBaseFee).toBeUndefined();
      });
    });

    it('sends nothing if the function makes another request, or the app cannot pay for it', async () => {
      const request = await build();
      const other = makeInteraction(await build());
      await expect(client.sendRequest(request, other, { from })).rejects.toMatchObject({ reason: 'request_mismatch' });
      expect(other.send).not.toHaveBeenCalled();

      const interaction = makeInteraction(request);
      await l2.addBalance(app, 1n - (await l2.getBalance(app)));
      await expect(client.sendRequest(request, interaction, { from })).rejects.toMatchObject({
        reason: 'insufficient_balance',
      });
      expect(interaction.send).not.toHaveBeenCalled();
    });

    it('sends nothing with old prices, or after the deadline', async () => {
      const request = await build();
      await warp(1200);
      await expect(client.sendRequest(request, makeInteraction(request), { from })).rejects.toMatchObject({
        reason: 'stale_request',
      });
      const interaction = makeInteraction(request);
      await warp(3600);
      const { anchorTimestamp: _, ...draft } = request;
      await expect(client.sendRequest(draft, interaction, { from })).rejects.toMatchObject({
        reason: 'stale_request',
      });
      expect(interaction.send).not.toHaveBeenCalled();
    });

    it.each([
      ['the prices are old', 1200],
      ['the deadline passed', 3601],
    ])('sends nothing if %s once the draft is saved', async (_name, seconds) => {
      const request = await build();
      const { anchorTimestamp } = request;
      const interaction = makeInteraction(request);
      const save = () => warp(seconds);
      const sent = client.sendRequest(
        { ...request, anchorTimestamp: seconds < 3600 ? anchorTimestamp : undefined },
        interaction,
        { from, save },
      );
      await expect(sent).rejects.toMatchObject({ reason: 'stale_request' });
      expect(interaction.send).not.toHaveBeenCalled();
      expect(await client.findRequestById(request)).toEqual({ status: 'not-found' });
    });

    it('quotes a call before there is a request, with the same costs', async () => {
      const reader = await createClient({ wallet: undefined, l1Client: l1.publicClient });
      const quote = await reader.quoteExecution({ targetGas: TARGET_GAS, fixedArgsLength: 0, validForS: 3600 });
      const request = await build();
      expect(quote.costs).toEqual(request.costs);
      expect(quote.market).toEqual(request.market);
      expect(quote.maxTotalGasLimit).toBe(request.terms.maxTotalGasLimit);
    });

    it('has nothing to wait for once a request that only rewards a proof is in a block', async () => {
      const request = await client.buildRequest(
        app,
        { validForS: 3600, maxCost: 10n * AZTEC, latency: { tip: AZTEC, validForS: 600 } },
        (requestContext, { latencyTip = 0n, latencyDeadline = 0n }) =>
          buildProofRequest(requestContext, { latencyTip, latencyDeadline }),
      );
      const record = await client.sendRequest(request, makeInteraction(request), { from });
      expect(await client.waitForExecution(record, { timeoutS: 0 })).toMatchObject({
        outcome: 'no-execution',
        status: { inclusion: { status: 'included' }, latency: { status: 'pending' } },
      });
    });

    it('does not send a request that L2 has, if the node lost its transaction', async () => {
      const request = await build();
      const interaction = makeInteraction(request);
      await l2.issue([request.core]);
      l2.node.getBlock.mockResolvedValue(undefined);
      expect(await client.findRequestById(request.id)).toEqual({ status: 'history-unavailable' });
      await expect(client.sendRequest(request, interaction, { from })).rejects.toMatchObject({
        reason: 'history_unavailable',
      });
      expect(interaction.send).not.toHaveBeenCalled();
    });

    it('does not show the URL of an RPC, which can have a key, if the simulation fails', async () => {
      const request = await build();
      const interaction = makeInteraction(request);
      interaction.simulate.mockRejectedValue(new Error('Assertion failed at https://node.example/v2/secret-key'));
      const error = await client.sendRequest(request, interaction, { from }).catch(err => err);
      expect(error).toMatchObject({ reason: 'simulation_failed' });
      expect(error.message).toContain('Assertion failed');
      expect(error.message).not.toContain('secret-key');
      expect(interaction.send).not.toHaveBeenCalled();
    });

    it('takes the ID of the request from where the function returns it', async () => {
      const request = await build();
      const interaction = makeInteraction(request);
      interaction.simulate.mockResolvedValue({ result: [7n, request.id.toBigInt()] } as never);
      const getRequestId = ([, id]: bigint[]) => id;
      const record = await client.sendRequest(request, interaction, { from, getRequestId });
      expect(await client.getRequestStatus(record)).toMatchObject({ inclusion: { status: 'included' } });
    });

    it('finds a request whose transaction was sent right before a failure, and does not send it again', async () => {
      const files: string[] = [];
      const save = (record: RelayRequestDraft & { txHash?: TxHash }) =>
        Promise.resolve(void files.push(serializeRelayRequestRecord(record)));
      const request = await build();
      const interaction = makeInteraction(request, () => {
        throw new Error('The page was closed');
      });
      await expect(client.sendRequest(request, interaction, { from, save })).rejects.toThrow('The page was closed');
      expect(files).toHaveLength(1);
      const draft = parseRelayRequestDraft(files[0]);
      expect(draft.txHash).toBeUndefined();

      const balance = await l2.getBalance(app);
      const record = await client.sendRequest(draft, interaction, { from, save });
      expect(await l2.getBalance(app)).toBe(balance);
      expect(parseRelayRequestRecord(files[1])).toEqual(record);
      expect(await client.findRequestById(draft)).toEqual({ status: 'found', record });
      const { core, txHash } = record;
      const found = await client.findRequestById(request.id);
      expect(found).toMatchObject({ status: 'found', record: { core, txHash } });
      expect(await client.findRequestsByTxHash(txHash)).toMatchObject({ status: 'found', records: [{ core, txHash }] });
      expect(await client.findRequestsByTxHash(TxHash.random())).toEqual({ status: 'not-found' });
      // The execution is an event, which the record of a search has to be enough to find.
      await execute(request);
      const { record: other } = found as { record: typeof record };
      expect((await client.waitForExecution(other, { timeoutS: 0 })).outcome).toBe('executed');
    });

    it('stops waiting when nobody can execute a request any more, or the time is over', async () => {
      const request = await build();
      const record = await client.sendRequest(request, makeInteraction(request), { from });
      const outcomes: string[] = [];
      const onProgress = ({ execution }: RelayRequestStatus) => void outcomes.push(execution.status);
      expect((await client.waitForExecution(record, { timeoutS: 0, onProgress })).outcome).toBe('timed-out');
      await warp(3601);
      expect((await client.waitForExecution(record, { timeoutS: 0, onProgress })).outcome).toBe('expired');
      expect(outcomes).toEqual(['pending', 'expired']);
    });

    it('follows a request whose transaction was replaced with another one', async () => {
      const request = await build();
      const { txHash } = await client.sendRequest(request, makeInteraction(request), { from });
      const { deployment, core, payloadFields } = request;
      const old = createRelayRequestRecord(deployment, { core, payloadFields }, TxHash.random());
      await execute(request);
      const { outcome } = await client.waitForExecution(old, { timeoutS: 0 });
      expect(outcome).toBe('executed');
      expect(await client.findRequestById(old)).toMatchObject({ status: 'found', record: { txHash } });
    });
  });

  it('does not work with the clients of another deployment', async () => {
    const wallet = mock<Wallet>();
    wallet.getChainInfo.mockResolvedValue({ chainId: new Fr(1), version: new Fr(l1.deployment.rollupVersion) });
    await expect(createClient({ wallet })).rejects.toMatchObject({ reason: 'wrong_deployment' });
    l2.node.getNodeInfo.mockResolvedValue({ ...l1.deployment, rollupVersion: 1, l1ContractAddresses: {} } as never);
    await expect(createClient()).rejects.toMatchObject({ name: 'RelayCodecError' });
  });

  it('only reads without a wallet or an L1 account', async () => {
    const reader = await createClient({ wallet: undefined, l1Client: l1.publicClient });
    await expect(reader.fundApp(app, AZTEC)).rejects.toMatchObject({ reason: 'no_l1_account' });
    const { record } = await client.fundApp(app, AZTEC);
    expect(await reader.resumeFunding(record, { from })).toMatchObject({ reason: 'no-l2-account' });
    expect(await reader.getAppBalance(app)).toMatchObject({
      spendable: 0n,
      inTransit: [{ amount: AZTEC, depositor, status: 'deliverable' }],
    });
  });
});
