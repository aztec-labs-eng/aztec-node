import { FeeAssetHandlerAbi } from '@aztec-foundation/l1-artifacts/FeeAssetHandlerAbi';
import { TestERC20Abi } from '@aztec-foundation/l1-artifacts/TestERC20Abi';

import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import type { L1ContractAddresses } from '@aztec-labs/ethereum/l1-contract-addresses';
import { type Anvil, EthCheatCodes, RollupCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import {
  BlockNumber,
  CheckpointNumber,
  EpochNumber,
  IndexWithinCheckpoint,
  SlotNumber,
} from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { deployRelayForTests } from '@aztec-labs/relay-deployment/test';
import {
  RELAY_DEPLOYMENTS,
  RELAY_VAULT_ABI,
  type RelayManifest,
  type RelayWithdrawalRecord,
  computeWithdrawalId,
  computeWithdrawalMessage,
  createRelayWithdrawalRecord,
  serializeRelayManifest,
  serializeRelayWithdrawalRecord,
  toRelayDeployment,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { computeEpochOutHash, computeL2ToL1MembershipWitnessFromMessagesInEpoch } from '@aztec-labs/stdlib/messaging';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import {
  BlockHeader,
  DroppedTxReceipt,
  MinedTxReceipt,
  PendingTxReceipt,
  TxEffect,
  TxExecutionResult,
  TxHash,
  type TxReceipt,
  TxStatus,
} from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import { Command } from 'commander';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { type Server, createServer } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, encodeFunctionData, numberToHex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { injectCommands } from './index.js';

const OWNER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const RPC_KEY = 'key-of-the-rpc';
const NODE_PATH = '/key-of-the-node';

// Runs the commands as a user would, against the contracts of a rollup on anvil and a node that only has one transaction.
// The node answers just what any public node does, so nothing here can need a relayer or an admin API.
describe('relay-withdrawals commands', () => {
  let anvil: Anvil;
  let cheatCodes: EthCheatCodes;
  let rollupCheatCodes: RollupCheatCodes;
  let client: ExtendedViemWalletClient;
  let l1: L1ContractAddresses;
  let rollupVersion: number;
  /** An older deployment of the same rollup, and the one that replaced it. */
  let manifests: { old: RelayManifest; current: RelayManifest };

  let server: Server;
  let rpcUrl: string;
  let nodeUrl: string;
  /** What to do when the RPC gets a request for a method: before it answers, or instead of answering if it throws. */
  let beforeAnswer: Map<string, () => Promise<unknown>>;
  /** Methods for which the RPC does what it is asked and then fails. */
  let failingAfter: Set<string>;
  /** The block that the RPC takes for the last one, other than to count the transactions of an account. */
  let laggingBlock: Hex | undefined;
  let node: Record<string, () => unknown>;

  let directory: string;
  let withdrawalPath: string;
  let manifestPath: string;
  let key: Hex;
  let account: Hex;
  let record: RelayWithdrawalRecord;
  let output: string[];
  let lastCheckpoint = 0;

  const execute = async (name: string, ...args: string[]) => {
    output.length = 0;
    process.exitCode = undefined;
    const program = new Command('aztec').exitOverride().configureOutput({ writeErr: () => {} });
    injectCommands(program, message => output.push(message), createLogger('cli:test:relay'));
    const urls = ['--l1-rpc-urls', rpcUrl, '--node-url', nodeUrl];
    await program.parseAsync(['node', 'aztec', 'relay-withdrawals', name, ...urls, ...args]);
    return { code: process.exitCode ?? 0, text: output.join('\n') };
  };

  const run = (name: string, ...args: string[]) => execute(name, '--withdrawal', withdrawalPath, ...args);

  const getStatus = async (...args: string[]) => {
    const { code, text } = await run('status', '--json', ...args);
    return { ...JSON.parse(text), code };
  };

  const finalize = (...args: string[]) => run('finalize', '--private-key', key, ...args);

  const sendAsOwner = async (to: Hex, data: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash: await client.sendTransaction({ to, data }) });
    expect(receipt.status).toEqual('success');
  };

  const finalizeAsSomebodyElse = async () => {
    const { call } = await getStatus();
    return () => sendAsOwner(call.to, call.data);
  };

  const getTokens = (owner: EthAddress) =>
    client.readContract({
      address: l1.feeJuiceAddress.toString(),
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [owner.toString()],
    });

  const getSentCount = () => client.getTransactionCount({ address: account });

  /** Deposits what the handler of the fee asset mints, and returns how much it was. */
  const deposit = async (app: AztecAddress, vault: EthAddress) => {
    const owner = EthAddress.fromString(client.account.address);
    const token = l1.feeJuiceAddress.toString();
    const before = await getTokens(owner);
    await sendAsOwner(
      l1.feeAssetHandlerAddress!.toString(),
      encodeFunctionData({ abi: FeeAssetHandlerAbi, functionName: 'mint', args: [owner.toString()] }),
    );
    const amount = (await getTokens(owner)) - before;
    const spender = vault.toString();
    await sendAsOwner(
      token,
      encodeFunctionData({ abi: TestERC20Abi, functionName: 'approve', args: [spender, amount] }),
    );
    const args = [app.toString(), amount] as const;
    await sendAsOwner(spender, encodeFunctionData({ abi: RELAY_VAULT_ABI, functionName: 'deposit', args }));
    return amount;
  };

  const mine = (status: MinedTxReceipt['status'], l2ToL1Msgs: Fr[], result = TxExecutionResult.SUCCESS) =>
    new MinedTxReceipt(
      record.txHash,
      status,
      result,
      0n,
      BlockHash.random(),
      BlockNumber(lastCheckpoint + 1),
      SlotNumber(1),
      0,
      EpochNumber(1),
      TxEffect.from({ ...TxEffect.empty(), l2ToL1Msgs }),
    );

  const setReceipt = (receipt: TxReceipt) => (node.getTxReceipt = () => receipt);

  /** Withdraws all that an app has in a deployment, in a block without a proof. */
  const withdrawAll = async (manifest: RelayManifest) => {
    const deployment = toRelayDeployment(manifest);
    const app = await AztecAddress.random();
    const amount = await deposit(app, deployment.vault);
    const withdrawal = { app, salt: Fr.random(), amount, recipient: EthAddress.random() };
    record = createRelayWithdrawalRecord(deployment, withdrawal, TxHash.random());
    await writeFile(withdrawalPath, serializeRelayWithdrawalRecord(record));
    await writeFile(manifestPath, serializeRelayManifest(manifest));

    const data = {
      header: BlockHeader.random(),
      archive: AppendOnlyTreeSnapshot.random(),
      blockHash: BlockHash.random(),
      checkpointNumber: CheckpointNumber(lastCheckpoint + 1),
      indexWithinCheckpoint: IndexWithinCheckpoint(0),
    };
    node.getBlockData = () => data;
    node.getL2ToL1MembershipWitness = () => undefined;
    setReceipt(mine(TxStatus.CHECKPOINTED, [computeWithdrawalMessage(withdrawal, deployment)]));
  };

  /** Proves an epoch in which the withdrawal is in the first of two checkpoints, for the L1 contracts and the node. */
  const prove = async () => {
    const message = computeWithdrawalMessage(record.withdrawal, record.deployment);
    const messages = [[[[message]]], [[[Fr.random()]]]];
    const ethPerFeeAsset = 10n ** 9n;
    const feeHeader = { excessMana: 0n, manaUsed: 0n, ethPerFeeAsset, protocolFee: 0n, proverCost: 0n };
    await rollupCheatCodes.advanceToNextEpoch();
    const [epochNumber, slot] = await Promise.all([rollupCheatCodes.getEpoch(), rollupCheatCodes.getSlot()]);
    lastCheckpoint += messages.length;
    await rollupCheatCodes.setPendingCheckpoint(CheckpointNumber(lastCheckpoint), slot, feeHeader);
    await rollupCheatCodes.insertOutbox(epochNumber, messages.length, computeEpochOutHash(messages).toBigInt());
    await rollupCheatCodes.markAsProven(CheckpointNumber(lastCheckpoint));
    const witness = {
      epochNumber,
      numCheckpointsInEpoch: messages.length,
      ...computeL2ToL1MembershipWitnessFromMessagesInEpoch(messages, message, 0, 0, 0),
    };
    node.getL2ToL1MembershipWitness = () => witness;
    setReceipt(mine(TxStatus.PROVEN, [message]));
  };

  beforeAll(async () => {
    const started = await startAnvil({ port: 0 });
    anvil = started.anvil;
    ({ l1ContractAddresses: l1, rollupVersion } = await deployAztecL1Contracts(started.rpcUrl, OWNER_KEY, foundry.id, {
      ...DefaultL1ContractsConfig,
      vkTreeRoot: Fr.random(),
      protocolContractsHash: Fr.random(),
      genesisArchiveRoot: Fr.random(),
      realVerifier: false,
    }));
    cheatCodes = new EthCheatCodes([started.rpcUrl], new DateProvider());
    rollupCheatCodes = new RollupCheatCodes(cheatCodes, l1);
    client = createExtendedL1Client([started.rpcUrl], OWNER_KEY, foundry);
    const rollup = l1.rollupAddress;
    const old = await deployRelayForTests(client, { rollup });
    manifests = { old, current: await deployRelayForTests(client, { rollup, governance: EthAddress.random() }) };

    server = createServer((request, response) => {
      const handle = async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(chunk);
        }
        const body = Buffer.concat(chunks).toString();
        const lag = (text: string) => {
          const request: { method: string; params: unknown[] } = JSON.parse(text);
          const index = request.method === 'eth_getBlockByNumber' ? 0 : 1;
          const methods = ['eth_getBlockByNumber', 'eth_call', 'eth_estimateGas'];
          if (methods.includes(request.method) && (request.params[index] ?? 'latest') === 'latest') {
            request.params[index] = laggingBlock;
          }
          return JSON.stringify(request);
        };
        const answer = (status: number, text: string) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(text);
        };
        const requests: { id: number; method: string }[] = [JSON.parse(body)].flat();
        try {
          if (request.url === NODE_PATH) {
            const results = requests.map(({ id, method }) => {
              const answerMethod = node[method.replace(/^.*_/, '')];
              if (!answerMethod) {
                throw new Error(`Unexpected request for ${method}`);
              }
              return { jsonrpc: '2.0', id, result: answerMethod() ?? null };
            });
            return answer(200, jsonStringify(results));
          }
          for (const { method } of requests) {
            const action = beforeAnswer.get(method);
            beforeAnswer.delete(method);
            await action?.();
          }
          const headers = { 'content-type': 'application/json' };
          const forwarded = await fetch(started.rpcUrl, {
            method: 'POST',
            body: laggingBlock ? lag(body) : body,
            headers,
          });
          const text = await forwarded.text();
          if (requests.some(({ method }) => failingAfter.has(method))) {
            throw new Error('Failed after the request');
          }
          answer(200, text);
        } catch {
          // Like some providers, which repeat the request. With 400, the clients do not try again.
          answer(400, `Failed at ${rpcUrl} or ${nodeUrl}`);
        }
      };
      handle().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    nodeUrl = `${origin}${NODE_PATH}`;
    rpcUrl = `${origin}/${RPC_KEY}`;
  });

  beforeEach(async () => {
    beforeAnswer = new Map();
    failingAfter = new Set();
    laggingBlock = undefined;
    output = [];
    directory = await mkdtemp(join(tmpdir(), 'relay-withdrawals-'));
    withdrawalPath = join(directory, 'withdrawal.json');
    manifestPath = join(directory, 'manifest.json');
    key = generatePrivateKey();
    account = privateKeyToAddress(key);
    await cheatCodes.setBalance(EthAddress.fromString(account), 10n ** 20n);
    const nodeInfo = {
      nodeVersion: '1.0.0',
      l1ChainId: foundry.id,
      rollupVersion,
      l1ContractAddresses: l1,
      protocolContractAddresses: {
        classRegistry: AztecAddress.fromNumberUnsafe(3),
        feeJuice: AztecAddress.fromNumberUnsafe(5),
        instanceRegistry: AztecAddress.fromNumberUnsafe(2),
        multiCallEntrypoint: AztecAddress.fromNumberUnsafe(4),
      },
      realProofs: false,
      txsLimits: { gas: { daGas: 1, l2Gas: 1 } },
    };
    // Ahead of any block of anvil, whose time the tests move.
    node = { getNodeInfo: () => nodeInfo, getSyncedL1Timestamp: () => 10n ** 11n };
    await withdrawAll(manifests.old);
  });

  afterEach(async () => {
    process.exitCode = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    await anvil?.stop();
  });

  it('recovers the whole balance of an app from an old deployment, once it is proven', async () => {
    const { vault } = record.deployment;
    const { amount, recipient } = record.withdrawal;
    const before = await getTokens(vault);

    expect(await getStatus()).toMatchObject({ status: 'waiting', reason: 'not-proven', code: 0 });
    expect(await finalize()).toMatchObject({ code: 2, text: expect.stringMatching(/\[waiting\]/) });
    expect(await getSentCount()).toEqual(0);

    await prove();
    expect(await getStatus()).toMatchObject({ status: 'ready', code: 0 });
    const { code, text } = await finalize();
    expect(code).toEqual(0);
    expect(text).toContain(account);
    const { number, hash } = await client.getBlock();
    expect(text).toContain(`until L1 block ${number} is final`);
    expect(text).toContain(hash);
    expect(await getTokens(recipient)).toEqual(amount);
    expect(await getTokens(vault)).toEqual(before - amount);

    // Nothing is sent again.
    expect(await getStatus()).toMatchObject({ status: 'finalized', code: 0 });
    expect(await finalize()).toMatchObject({ code: 0, text: expect.stringMatching(/finalized/) });
    expect(await getSentCount()).toEqual(1);
    expect(await getTokens(recipient)).toEqual(amount);
  });

  it('prepares a call that any account can send', async () => {
    expect(await run('prepare')).toMatchObject({ code: 2, text: expect.stringMatching(/\[waiting\]/) });
    await prove();
    const { code, text } = await run('prepare');
    expect(code).toEqual(0);
    const call = JSON.parse(text);
    expect(call).toEqual({
      chainId: foundry.id,
      to: record.deployment.vault.toString(),
      data: expect.stringMatching(/^0x/),
      value: '0',
    });
    await sendAsOwner(call.to, call.data);
    expect(await getTokens(record.withdrawal.recipient)).toEqual(record.withdrawal.amount);
    expect(await getStatus()).toMatchObject({ status: 'finalized' });
  });

  describe('choosing the withdrawal', () => {
    const getValues = () => {
      const { app, salt, amount, recipient } = record.withdrawal;
      return [
        ...['--app', app.toString(), '--salt', salt.toString(), '--amount', amount.toString()],
        ...['--recipient', recipient.toString(), '--tx-hash', record.txHash.toString()],
      ];
    };

    it('takes the values with the manifest of their deployment, or with a vault that is known', async () => {
      await prove();
      const byManifest = await execute('prepare', ...getValues(), '--manifest', manifestPath);
      expect(JSON.parse(byManifest.text).to).toEqual(record.deployment.vault.toString());

      const vault = record.deployment.vault.toString();
      await expect(execute('prepare', ...getValues(), '--vault', vault)).rejects.toThrow(/does not know the vault/);
      const known = RELAY_DEPLOYMENTS as RelayManifest[];
      known.push(manifests.current, manifests.old);
      try {
        expect(await execute('prepare', ...getValues(), '--vault', vault)).toEqual(byManifest);
      } finally {
        known.length = 0;
      }
    });

    it('needs the L1 RPC to tell the status, and not to read the values', async () => {
      failingAfter.add('eth_chainId');
      const { code, text } = await execute('status', ...getValues(), '--manifest', manifestPath);
      expect(code).toEqual(4);
      expect(text).toMatch(/The L1 RPC did not answer/);
    });

    it('never picks a deployment', async () => {
      await expect(execute('status', ...getValues())).rejects.toThrow(/Pass the deployment/);
    });

    it('does not finalize a withdrawal in another deployment', async () => {
      await prove();
      const other = join(directory, 'other.json');
      await writeFile(other, serializeRelayManifest(manifests.current));
      const { code, text } = await execute('status', ...getValues(), '--manifest', other);
      expect(code).toEqual(3);
      expect(text).toMatch(/the ledger and the vault of the deployment/);
      await expect(run('status', '--manifest', other)).rejects.toThrow(/another deployment/);
      await expect(run('status', '--vault', manifests.current.vault.toString())).rejects.toThrow(/and not from/);

      const { deployment } = record;
      const wrongVersion = { ...record, deployment: { ...deployment, rollupVersion: rollupVersion + 1 } };
      await writeFile(withdrawalPath, serializeRelayWithdrawalRecord(wrongVersion));
      await expect(run('status')).rejects.toThrow(/rollup version/);
      const noVault = { ...record, deployment: { ...deployment, vault: EthAddress.random() } };
      await writeFile(withdrawalPath, serializeRelayWithdrawalRecord(noVault));
      await expect(run('status')).rejects.toThrow(/There is no relay vault/);
    });

    it('rejects values that are missing, that are not valid or that are given twice', async () => {
      const manifest = ['--manifest', manifestPath];
      await expect(execute('status', ...getValues().slice(2), ...manifest)).rejects.toThrow(/all of --app/);
      await expect(run('status', '--amount', '1')).rejects.toThrow(/cannot be used with/);
      for (const amount of ['1.5', '0x10', '1e18', '-1', '']) {
        const values = [...getValues(), `--amount=${amount}`];
        await expect(execute('status', ...values, ...manifest)).rejects.toThrow(/whole number/);
      }
      const hash = record.txHash.toString();
      for (const wrongHash of [hash.slice(0, -2), '1', `${hash}00`]) {
        const values = [...getValues(), '--tx-hash', wrongHash];
        await expect(execute('status', ...values, ...manifest)).rejects.toThrow(/32 bytes/);
      }
      await expect(execute('status', ...getValues(), '--amount', '0', ...manifest)).rejects.toThrow(/zero amount/);
      await writeFile(withdrawalPath, '{}');
      await expect(run('status')).rejects.toThrow(/Cannot read the record/);
      // Such as the file with the key of the account.
      await writeFile(withdrawalPath, `PRIVATE_KEY=${key}`);
      const error = await run('status').catch(err => err);
      expect(error.message).toMatch(/Cannot read the record/);
      expect(error.message).not.toContain('PRIVATE');
    });
  });

  it('tells a wrong value from a transaction that reverted', async () => {
    await prove();
    const { withdrawal } = record;
    const wrong = { ...record, withdrawal: { ...withdrawal, amount: withdrawal.amount - 1n } };
    await writeFile(withdrawalPath, serializeRelayWithdrawalRecord(wrong));
    expect(await getStatus()).toMatchObject({ status: 'mismatch', reason: 'wrong-data', code: 3 });
    setReceipt(mine(TxStatus.PROVEN, [], TxExecutionResult.REVERTED));
    expect(await getStatus()).toMatchObject({ status: 'mismatch', reason: 'reverted', code: 3 });
    expect((await finalize()).code).toEqual(3);
    expect(await getSentCount()).toEqual(0);
  });

  it('looks for the payment on L1 if the node does not have the transaction', async () => {
    await prove();
    const finalizeAsOther = await finalizeAsSomebodyElse();
    setReceipt(new PendingTxReceipt(record.txHash, undefined));
    expect(await getStatus()).toMatchObject({ status: 'waiting', reason: 'not-included', code: 0 });

    setReceipt(new DroppedTxReceipt(record.txHash));
    const withdrawalId = computeWithdrawalId(record.withdrawal, record.deployment).toString();
    const missing = { status: 'unknown', reason: 'transaction-not-found', code: 4, withdrawalId };
    expect(await getStatus()).toMatchObject({ ...missing, hasNoPayment: false });
    expect(await getStatus('--manifest', manifestPath)).toMatchObject({ ...missing, hasNoPayment: true });
    expect((await finalize()).code).toEqual(4);

    await finalizeAsOther();
    expect(await getStatus()).toMatchObject({ ...missing, hasNoPayment: false });
    for (const args of [
      ['--manifest', manifestPath],
      ['--from-block', '1'],
    ]) {
      const expected = { status: 'finalized', transactionHash: expect.stringMatching(/^0x/), code: 0 };
      expect(await getStatus(...args)).toMatchObject(expected);
    }
  });

  it('sends nothing if the node and the L1 RPC do not agree, or if one of them fails', async () => {
    await prove();
    // The node is on another fork, with another root for the epoch.
    const messages = [[[[computeWithdrawalMessage(record.withdrawal, record.deployment)]]], [[[Fr.random()]]]];
    const witness = node.getL2ToL1MembershipWitness() as object;
    const { root, siblingPath } = computeL2ToL1MembershipWitnessFromMessagesInEpoch(
      messages,
      messages[0][0][0][0],
      0,
      0,
      0,
    );
    node.getL2ToL1MembershipWitness = () => ({ ...witness, root, siblingPath });
    expect(await getStatus()).toMatchObject({ status: 'unknown', reason: 'rpcs-disagree', code: 4 });
    expect((await finalize()).code).toEqual(4);

    delete node.getTxReceipt;
    expect(await getStatus()).toMatchObject({ status: 'unknown', reason: 'node-failed', code: 4 });
    failingAfter.add('eth_call');
    expect(await getStatus()).toMatchObject({ status: 'unknown', reason: 'l1-failed', code: 4 });
    expect((await finalize()).code).toEqual(4);
    expect(await getSentCount()).toEqual(0);
  });

  it('sends nothing if the call fails in the simulation', async () => {
    await prove();
    // The vault does not have the tokens, which cannot happen without changing the state by hand.
    const { vault } = record.deployment;
    const balance = await getTokens(vault);
    const transfer = async (from: EthAddress, to: Hex) => {
      const data = encodeFunctionData({ abi: TestERC20Abi, functionName: 'transfer', args: [to, balance] });
      await cheatCodes.startImpersonating(from);
      await cheatCodes.rpcCall('eth_sendTransaction', [
        { from: from.toString(), to: l1.feeJuiceAddress.toString(), data },
      ]);
      await cheatCodes.stopImpersonating(from);
    };
    await transfer(vault, client.account.address);
    await expect(finalize()).rejects.toThrow(/fails in a simulation, so nothing was sent.*ERC20InsufficientBalance/);
    failingAfter.add('eth_estimateGas');
    await transfer(EthAddress.fromString(client.account.address), vault.toString());
    await expect(finalize()).rejects.toThrow(/could not be simulated, so nothing was sent/);
    failingAfter.clear();
    expect(await getSentCount()).toEqual(0);
    expect((await finalize()).code).toEqual(0);
  });

  describe('if somebody else finalizes it', () => {
    beforeEach(prove);

    it.each([
      ['before the simulation', 'eth_estimateGas'],
      ['between the simulation and the signature', 'eth_getBalance'],
    ])('succeeds without sending anything, %s', async (_when, method) => {
      beforeAnswer.set(method, await finalizeAsSomebodyElse());
      expect(await finalize()).toMatchObject({ code: 0, text: expect.stringMatching(/\[finalized\]/) });
      expect(await getSentCount()).toEqual(0);
      expect(await getTokens(record.withdrawal.recipient)).toEqual(record.withdrawal.amount);
    });

    it('succeeds although its own transaction reverts', async () => {
      beforeAnswer.set('eth_sendRawTransaction', await finalizeAsSomebodyElse());
      const { code, text } = await finalize();
      expect(code).toEqual(0);
      expect(text).toMatch(/failed, since another one finalized/);
      expect(await getSentCount()).toEqual(1);
      expect(await getTokens(record.withdrawal.recipient)).toEqual(record.withdrawal.amount);
    });
  });

  it('sends one transaction although the RPC fails after it takes it', async () => {
    await prove();
    failingAfter.add('eth_sendRawTransaction');
    expect((await finalize()).code).toEqual(0);
    expect(await getSentCount()).toEqual(1);
    expect(await getTokens(record.withdrawal.recipient)).toEqual(record.withdrawal.amount);
  });

  it('does not send a transaction while the account has another one that waits', async () => {
    await prove();
    // The RPC never says what happened, but it has the transaction.
    await cheatCodes.setAutomine(false, { silent: true });
    try {
      failingAfter.add('eth_sendRawTransaction');
      failingAfter.add('eth_getTransactionByHash');
      await expect(finalize()).rejects.toThrow(/Transaction 0x[0-9a-f]{64} may have been sent/);
      failingAfter.clear();
      await expect(finalize()).rejects.toThrow(/transactions that are not included yet/);
    } finally {
      await cheatCodes.setAutomine(true, { silent: true });
    }
    await cheatCodes.mine();
    expect(await finalize()).toMatchObject({ code: 0, text: expect.stringMatching(/\[finalized\]/) });
    expect(await getSentCount()).toEqual(1);
  });

  it('does not send another transaction if some answers of the RPC are from before the first one', async () => {
    await prove();
    // The state that the cheat codes write is only in the blocks after it.
    await cheatCodes.mine();
    const blockBefore = numberToHex((await client.getBlock()).number);
    expect((await finalize()).code).toEqual(0);
    laggingBlock = blockBefore;
    expect(await getStatus()).toMatchObject({ status: 'ready' });
    await expect(finalize()).rejects.toThrow(/answers from different blocks/);
    expect(await getSentCount()).toEqual(1);
  });

  it('needs a valid key, also when there is nothing to send', async () => {
    await expect(run('finalize')).rejects.toThrow(/Pass either/);
    const wrongKey = `${key.slice(0, -2)}zz`;
    await expect(run('finalize', '--private-key', wrongKey)).rejects.toThrow(/private key is not valid/);
    await prove();
    await cheatCodes.setBalance(EthAddress.fromString(account), 1n);
    await expect(finalize()).rejects.toThrow(/can take/);
  });

  it('does not show the key of the account or the URLs', async () => {
    const shown: string[] = [];
    const show = async (command: Promise<{ text: string }>) => {
      const error = await command.then(() => undefined).catch((err: Error) => err);
      shown.push(...output, `${error?.stack}`, JSON.stringify(error, Object.getOwnPropertyNames(error ?? {})));
      return error;
    };
    await prove();
    failingAfter.add('eth_call');
    await show(run('status', '--json'));
    failingAfter.clear();
    failingAfter.add('eth_sendRawTransaction');
    failingAfter.add('eth_getTransactionByHash');
    expect(await show(finalize())).toBeDefined();
    failingAfter.clear();
    failingAfter.add('eth_getTransactionCount');
    await show(finalize());
    delete node.getNodeInfo;
    await show(finalize());
    expect(await show(run('finalize', '--private-key', `${key.slice(0, -2)}zz`))).toBeDefined();
    expect(shown.join('\n')).toMatch(/What failed|"cause"/);
    for (const secret of [RPC_KEY, NODE_PATH, key.slice(2, -2)]) {
      expect(shown.join('\n')).not.toContain(secret);
    }
  });
});
