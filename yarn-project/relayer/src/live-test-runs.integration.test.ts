import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { OutboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import { DEPLOYER_ADDRESS } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { asyncMap } from '@aztec-labs/foundation/async-map';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { BlockNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { mapValues } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { RelayTestSweepAbi, RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import { getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import {
  CREDIT_SECRET,
  type OutboxWitness,
  RELAY_LEDGER_BALANCES_SLOT,
  RelayFlag,
  buildRelayCall,
  buildSettlementItem,
  computeLedgerMessageLeaf,
  computeReservation,
  computeWithdrawalMessage,
  createRelayRequestRecord,
  encodeExecuteCalldata,
  encodeSettle,
  getRecordPayload,
  hasFlag,
  toOutboxWitness,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { makeRequestEffects } from '@aztec-labs/relay-lib/test';
import {
  L1Sender,
  LIVE_APP_NAMES,
  LIVE_SCENARIO_NAMES,
  LiveJournal,
  type LiveRun,
  type LiveRunOptions,
  type LiveSession,
  approve,
  buildRunReport,
  computeLiveFixtures,
  createJournaledClient,
  createRun,
  findLastRun,
  followRun,
  getAztecToken,
  getRun,
  mintTestTokens,
  readBalances,
  readRunFacts,
  sendRequest,
  withdrawAll,
} from '@aztec-labs/relay-testing/live';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { L1PublishedData } from '@aztec-labs/stdlib/checkpoint';
import { deriveStorageSlotInMap, siloNullifier } from '@aztec-labs/stdlib/hash';
import { computeFeeJuiceMessageNullifier } from '@aztec-labs/stdlib/messaging';
import {
  BlockHeader,
  DroppedTxReceipt,
  GlobalVariables,
  MinedTxReceipt,
  type TxEffect,
  TxExecutionResult,
  TxHash,
  TxStatus,
} from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { mock } from 'jest-mock-extended';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, concatHex, encodeEventTopics, encodeFunctionData, parseAbi } from 'viem';
import { foundry } from 'viem/chains';

import { logCode } from './test/bytecode.js';
import { TestL2Chain } from './test/l2_chain.js';
import { type RelayL1, getTokens, setVaultFunds, startRelayL1 } from './test/relay_l1.js';

const MNEMONIC = 'test test test test test test test test test test test junk';
const AZTEC = 10n ** 18n;
const OPERATOR_PAYEE = EthAddress.fromNumber(0xfee);
const PROVER = EthAddress.fromNumber(0xabc);
const PROOF_ABI = parseAbi(['event L2ProofVerified(uint256 indexed checkpointNumber, address indexed proverId)']);

/** The actions of the live tests with the real contracts on L1. The L2 chain and its ledger are not real. */
describeWithAnvil('runs of the live tests', () => {
  jest.setTimeout(120_000);

  const log = createLogger('relayer:test:live');

  let l1: RelayL1;
  let relayer: ExtendedViemWalletClient;
  let snapshot: Hex;
  let directory: string;
  let chain: TestL2Chain;
  let session: LiveSession;
  /** What each app has in the ledger. */
  let balances: Map<string, bigint>;
  /** When the request was in a checkpoint on L1. */
  let checkpointTime: bigint;
  /** Credits that were delivered. */
  let consumed: Set<string>;

  beforeAll(async () => {
    l1 = await startRelayL1({ release: await getRelayRelease() });
    relayer = createExtendedL1Client([l1.rpcUrl], MNEMONIC, foundry, undefined, 5);
    await setVaultFunds(l1, 1_000_000n * AZTEC);
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  afterAll(() => l1?.anvil.stop());

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'live-runs-test-'));
    chain = new TestL2Chain(new OutboxContract(l1.publicClient, l1.contracts.outbox));
    balances = new Map();
    consumed = new Set();
    session = await openSession();
    for (const { salt, initCode } of Object.values(session.fixtures.l1)) {
      await send(EthAddress.fromString(DEPLOYER_ADDRESS), concatHex([salt, initCode]));
    }
    await mintTestTokens(session, 'mint', 100n * AZTEC);
  });

  afterEach(async () => {
    session.journal.close();
    await rm(directory, { recursive: true, force: true });
    await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  /** Sends a transaction from the relayer. */
  const send = async (to: EthAddress, data: Hex): Promise<Hex> => {
    const hash = await relayer.sendTransaction({ to: to.toString(), data });
    expect((await relayer.waitForTransactionReceipt({ hash })).status).toBe('success');
    return hash;
  };

  /** Opens the session of the live tests, or what another process has of it. */
  const openSession = async (): Promise<LiveSession> => {
    const { client, deployment, contracts, executor } = l1;
    const manifest = {
      ...deployment,
      rollup: contracts.rollup,
      executors: [{ authorityId: 1, address: EthAddress.fromString(executor) }],
    };
    const journal = await LiveJournal.create(directory, {
      ...deployment,
      rollup: contracts.rollup,
      l1Account: EthAddress.fromString(client.account.address),
      l2Account: AztecAddress.fromNumberUnsafe(7),
      recipient: EthAddress.fromNumber(0xb0b),
      recovery: EthAddress.fromNumber(0xc0c),
      serverHost: 'relay.test',
      unlistedHost: 'unlisted.test',
      salt: new Fr(1),
    });
    const fixtures = await computeLiveFixtures(journal.config);
    await journal.save(mapValues(fixtures.apps, ({ instance }) => instance.address));
    const polling = { timeoutS: 5, pollingIntervalS: 0.02 };
    const node = mock<LiveSession['node']>();
    node.getTxReceipt.mockImplementation(async hash => {
      const { l2BlockNumber, l2BlockHash, data } = (await chain.getTxEffect(hash))!;
      return makeReceipt(hash, l2BlockNumber, l2BlockHash, data) as never;
    });
    node.getTxEffect.mockImplementation(hash => chain.getTxEffect(hash) as never);
    node.getNodeInfo.mockResolvedValue({
      ...deployment,
      l1ContractAddresses: { rollupAddress: contracts.rollup },
    } as never);
    node.getSyncedL1Timestamp.mockImplementation(async () => (await l1.publicClient.getBlock()).timestamp);
    node.getBlockData.mockImplementation(async query => {
      const block =
        query instanceof BlockHash ? { hash: query } : { number: BlockNumber(typeof query === 'number' ? query : 1) };
      const { timestamp } = await l1.publicClient.getBlock();
      const globalVariables = GlobalVariables.empty({ timestamp });
      const header = BlockHeader.empty({ globalVariables });
      return { ...(await chain.getBlockData(block)), header } as never;
    });
    node.getCheckpointsData.mockImplementation(async query => {
      const checkpoint = 'from' in query ? await chain.getCheckpointData({ number: query.from }) : undefined;
      return (checkpoint ? [{ ...checkpoint, l1: new L1PublishedData(1n, checkpointTime, '0x') }] : []) as never;
    });
    node.getL2ToL1MembershipWitness.mockImplementation((...args) => chain.getL2ToL1MembershipWitness(...args));
    node.getL1ToL2MessageMembershipWitness.mockResolvedValue([0n, undefined as never]);
    node.findLeavesIndexes.mockImplementation(async (_tip, _tree, leaves) => {
      const nullifiers = await asyncMap([...consumed], async name => {
        const nullifier = await computeFeeJuiceMessageNullifier(Fr.fromHexString(name.split(':')[1]), CREDIT_SECRET);
        return await siloNullifier(deployment.ledger, nullifier);
      });
      return leaves.map(leaf => (nullifiers.some(value => value.equals(leaf)) ? ({} as never) : undefined));
    });
    node.getPublicStorageAt.mockImplementation(async (_tip, _contract, slot) => {
      for (const [app, balance] of balances) {
        const address = AztecAddress.fromStringUnsafe(app);
        if ((await deriveStorageSlotInMap(RELAY_LEDGER_BALANCES_SLOT, address)).equals(slot)) {
          return new Fr(balance);
        }
      }
      return Fr.ZERO;
    });

    const { l1ChainId, rollupVersion } = deployment;
    const wallet = mock<LiveSession['wallet']>();
    wallet.getChainInfo.mockResolvedValue({ chainId: new Fr(l1ChainId), version: new Fr(rollupVersion) });
    const session = {
      client,
      node,
      wallet,
      manifest,
      deployment,
      journal,
      l1: new L1Sender(client, journal, polling, log),
      l2: {
        recover: () => Promise.resolve(),
        send: (name: string, content: string) => sendL2(journal, name, content),
      },
      fixtures,
      polling,
      log,
      close: () => Promise.resolve(),
    };
    return { ...session, relay: await createJournaledClient(session, l1.manifest) };
  };

  const makeReceipt = (hash: TxHash, blockNumber: BlockNumber, blockHash = BlockHash.ZERO, effect?: TxEffect) => {
    const block = [blockHash, blockNumber, SlotNumber(1), 0, EpochNumber(1), effect as undefined] as const;
    return new MinedTxReceipt(hash, TxStatus.CHECKPOINTED, TxExecutionResult.SUCCESS, 1n, ...block);
  };

  /** Does on the L2 chain of the test what the transactions of the actions do. */
  const sendL2 = async (journal: LiveJournal, name: string, content: string): Promise<MinedTxReceipt> => {
    const { deployment } = l1;
    const saved = journal.getL2Operation(name);
    let tx = saved && (await chain.getTxEffect(saved.attempts[0].hash));
    if (!tx) {
      const [action] = name.split(':');
      const change = (app: string, amount: bigint) => balances.set(app, (balances.get(app) ?? 0n) + amount);
      if (action === 'request') {
        const run = journal.runs.find(({ id }) => name === `request:${id}`)!;
        const { log, message } = await makeRequestEffects(run.core, deployment);
        checkpointTime = (await l1.publicClient.getBlock()).timestamp;
        tx = chain.addTx([message]);
        tx.data.publicLogs.push(log);
        const terms = unpackRelayTerms(run.core);
        change(run.core.app.toString(), -computeReservation(terms));
      } else if (action === 'withdraw') {
        const { app, salt, amount } = journal.withdrawals.at(-1)!;
        const { address } = session.fixtures.apps[app].instance;
        const withdrawal = { app: address, salt, amount, recipient: journal.config.recovery };
        tx = chain.addTx([computeWithdrawalMessage(withdrawal, deployment)]);
        change(address.toString(), -amount);
      } else {
        const [, , app, amount] = content.split(' ');
        expect(consumed).not.toContain(name);
        consumed.add(name);
        tx = chain.addTx([]);
        change(app, BigInt(amount));
      }
    }
    const { txHash } = tx.data;
    await journal.saveOperation(name, {
      chain: 'l2',
      content,
      attempts: [{ hash: txHash, expiresAt: 0n, anchorBlockHash: BlockHash.ZERO }],
      included: { hash: txHash.toString(), blockNumber: BigInt(tx.l2BlockNumber), isFinal: false },
    });
    return makeReceipt(txHash, tx.l2BlockNumber);
  };

  /** Gives the app of a run more than enough, and sends its request. */
  const start = async (options: Partial<LiveRunOptions> & Pick<LiveRunOptions, 'scenario'>): Promise<LiveRun> => {
    for (const { instance } of Object.values(session.fixtures.apps)) {
      balances.set(instance.address.toString(), 1000n * AZTEC);
    }
    const run = await createRun(session, { windowS: 3600, operators: getOperators(), ...options });
    await sendRequest(session, run);
    return run;
  };

  const getOperators = () => ({
    ours: { accounts: [EthAddress.fromString(relayer.account.address)], payee: OPERATOR_PAYEE, proverId: PROVER },
  });

  /** Proves all of L2 as the prover of the operator, and tells the vault. */
  const prove = async () => {
    const { rollupCheatCodes, cheatCodes, contracts } = l1;
    await chain.proveAs(PROVER, rollupCheatCodes, new RollupContract(l1.publicClient, contracts.rollup));
    // The cheat codes emit nothing, so the rollup only has other code for this event.
    const code = await cheatCodes.getBytecode(contracts.rollup);
    const args = { checkpointNumber: BigInt(chain.length), proverId: PROVER.toString() };
    const topics = encodeEventTopics({ abi: PROOF_ABI, eventName: 'L2ProofVerified', args }) as Hex[];
    await cheatCodes.etch(contracts.rollup, logCode(topics));
    await send(contracts.rollup, '0x');
    await cheatCodes.etch(contracts.rollup, code);
    await send(contracts.vault, encodeFunctionData({ abi: RelayVaultAbi, functionName: 'recordProvenCheckpoint' }));
  };

  const findWitness = async (txHash: TxHash, message: Fr): Promise<OutboxWitness> =>
    toOutboxWitness((await chain.getL2ToL1MembershipWitness(txHash, message))!);

  const makeRecord = (run: LiveRun) => {
    const [{ hash }] = session.journal.getL2Operation(`request:${run.id}`)!.attempts;
    return createRelayRequestRecord(l1.deployment, run, hash);
  };

  const execute = async (run: LiveRun): Promise<Hex> => {
    const record = makeRecord(run);
    const payload = getRecordPayload(record)!;
    const requestWitness = hasFlag(payload.flags, RelayFlag.REQUIRE_PROVEN)
      ? await findWitness(record.txHash, computeLedgerMessageLeaf(run.requestId, l1.deployment))
      : undefined;
    const call = buildRelayCall(run.core, payload, { witnesses: [], requestWitness });
    return await send(EthAddress.fromString(l1.executor), encodeExecuteCalldata(call, OPERATOR_PAYEE));
  };

  const settle = async (run: LiveRun): Promise<Hex> => {
    const record = makeRecord(run);
    const witness = await findWitness(record.txHash, computeLedgerMessageLeaf(run.requestId, l1.deployment));
    return await send(l1.contracts.vault, encodeSettle([buildSettlementItem(record, witness)]));
  };

  const makeReport = async (run: LiveRun) => {
    const facts = await readRunFacts(session, run);
    const now = await readBalances(session, run.app, run.operators);
    return buildRunReport({ manifest: session.manifest, run, facts, balances: now });
  };

  const warp = async (seconds: number) => {
    const { timestamp } = await l1.publicClient.getBlock();
    await l1.cheatCodes.warp(Number(timestamp) + seconds);
  };

  it('follows a request until its relayer is paid', async () => {
    const latencyTip = 5n * AZTEC;
    const run = await start({ scenario: 'vanilla', latencyTip });
    const options = { scenario: 'vanilla', latencyTip, windowS: 3600, operators: getOperators() } as const;
    expect(findLastRun(session, options)).toEqual(run);
    expect(findLastRun(session, { ...options, scenario: 'sweep' })).toBeUndefined();
    expect(() => findLastRun(session, { ...options, latencyTip: 1n })).toThrow('had other options');
    expect((await makeReport(run)).outcome).toMatchObject({ execution: 'waiting', isSettled: false });
    await prove();
    const execution = await execute(run);
    const settlement = await settle(run);
    const facts = await followRun(session, run, 1);
    expect(facts.executions.map(({ hash }) => hash)).toEqual([execution]);
    expect(facts.settlement?.hash).toBe(settlement);
    // Its report can still fail, so this is no reason to pay for another one.
    expect(findLastRun(session, options)).toEqual(run);
    expect(getRun(session, run.requestId.toString())).toEqual(run);

    expect((await makeReport(run)).outcome.isCollected).toBe(false);
    const args = [PROVER.toString()] as const;
    await send(l1.contracts.vault, encodeFunctionData({ abi: RelayVaultAbi, functionName: 'collect', args }));
    const collection = (await makeReport(run)).transactions.collections;
    expect(collection).toHaveLength(1);
    // What the prover gets later is for other requests.
    const later = await start({ scenario: 'proof', latencyTip: AZTEC });
    await prove();
    await settle(later);
    await send(l1.contracts.vault, encodeFunctionData({ abi: RelayVaultAbi, functionName: 'collect', args }));
    expect((await makeReport(later)).transactions.collections).toHaveLength(1);
    expect((await makeReport(run)).transactions.collections).toEqual(collection);
  });

  it('says who got what', async () => {
    const run = await start({ scenario: 'vanilla', latencyTip: 5n * AZTEC });
    await prove();
    const execution = await execute(run);
    const settlement = await settle(run);
    await followRun(session, run, 1);
    const args = [PROVER.toString()] as const;
    await send(l1.contracts.vault, encodeFunctionData({ abi: RelayVaultAbi, functionName: 'collect', args }));
    const report = await makeReport(run);
    expect(report.problems).toEqual([]);
    expect(report.outcome).toMatchObject({
      execution: 'executed',
      executedBy: 'ours',
      provenBy: 'ours',
      latencyTip: 'earned',
      isSettled: true,
      isCollected: true,
    });
    expect(report.transactions).toMatchObject({ executions: [execution], settlement });
    const { gasPayment, netRelayTip, netLatencyTip, refund } = report.aztec;
    expect(report.balances['ours.payee'].change).toBe(gasPayment! + netRelayTip!);
    expect(report.balances['ours.proverId'].change).toBe(netLatencyTip);
    expect(report.balances.appInVault.change).toBe(refund);
    expect(report.balances.recipientTokens.change).toBeGreaterThan(0n);
  });

  it.each(LIVE_SCENARIO_NAMES)('requests what scenario %s needs, and only once', async scenario => {
    const run = await start({ scenario, latencyTip: scenario === 'proof' ? AZTEC : 0n });
    expect((await readRunFacts(session, run)).request).toBeDefined();
    await sendRequest(session, run);
    expect(chain.length).toBe(1);
    const execution = scenario === 'proof' ? 'no-call' : 'waiting';
    expect(await makeReport(run)).toMatchObject({ outcome: { execution }, problems: [] });
  });

  it('does not take an RPC that is behind for a run where nothing happened', async () => {
    const run = await start({ scenario: 'vanilla' });
    await expect(readRunFacts(session, { ...run, fromBlock: run.fromBlock + 1000n })).rejects.toThrow('is behind');
  });

  it('still knows of a request whose settlement a reorg took out', async () => {
    const run = await start({ scenario: 'vanilla' });
    await prove();
    await execute(run);
    const beforeSettlement = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
    await settle(run);
    await followRun(session, run, 1);
    await l1.cheatCodes.rpcCall('evm_revert', [beforeSettlement]);
    balances.clear();
    expect((await withdrawAll(session)).open.map(({ id }) => id)).toEqual([run.id]);
  });

  it('does not say that nothing is left if the node does not have a request that was included', async () => {
    const run = await start({ scenario: 'vanilla' });
    balances.clear();
    jest.mocked(session.node.getTxReceipt).mockImplementation(hash => Promise.resolve(new DroppedTxReceipt(hash)));
    await expect(withdrawAll(session)).rejects.toThrow(run.id);
    await expect(readRunFacts(session, run)).rejects.toThrow('unknown');
  });

  it('does not say that nothing is left if this version gives other addresses to the apps', async () => {
    await start({ scenario: 'vanilla' });
    const { address } = session.fixtures.apps.vanilla.instance;
    balances.clear();
    balances.set(address.toString(), 5n * AZTEC);
    session = { ...session, fixtures: await computeLiveFixtures({ ...session.journal.config, salt: new Fr(2) }) };
    await expect(withdrawAll(session)).rejects.toThrow(address.toString());
    await expect(createRun(session, { scenario: 'vanilla', windowS: 3600 })).rejects.toThrow('version');
  });

  it('withdraws a deposit that never got to its app, before any run', async () => {
    const amount = 3n * AZTEC;
    const { address } = session.fixtures.apps.vanilla.instance;
    const token = await getAztecToken(session);
    // The balances are the first thing in the storage of the token.
    const slot = l1.cheatCodes.keccak256(0n, BigInt(l1.client.account.address));
    await l1.cheatCodes.store(token, slot, amount);
    await approve(session, 'deposit:vanilla:0', token, l1.deployment.vault, amount);
    const data = encodeFunctionData({
      abi: RelayVaultAbi,
      functionName: 'deposit',
      args: [address.toString(), amount],
    });
    await session.l1.send('deposit:vanilla:0', { to: l1.deployment.vault, data, aztec: amount });
    await l1.cheatCodes.mine(5);

    const result = withdrawAll(session);
    await retryFastUntil(() => session.journal.withdrawals.length === 1, 'withdrawal');
    await retryFastUntil(() => balances.get(address.toString()) === 0n, 'balance');
    await prove();
    expect((await result).paid).toMatchObject([{ app: 'vanilla', amount }]);
    expect(await getTokens(l1, session.journal.config.recovery)).toBe(amount);
  });

  it('covers the full gas shortfall by default and preserves deliberate underpayment', async () => {
    const options = { scenario: 'vanilla', windowS: 3600 } as const;
    const normal = await start(options);
    const capped = await createRun(session, { ...options, maxAztecPerGas: 0n });
    const terms = unpackRelayTerms(capped.core);
    expect(terms.relayTip).toBeGreaterThan(unpackRelayTerms(normal.core).relayTip);
    const underpaid = await createRun(session, { ...options, maxAztecPerGas: 0n, relayTip: 1n });
    expect(unpackRelayTerms(underpaid.core)).toMatchObject({ maxAztecPerGas: 0n, relayTip: 1n });
  });

  it('refuses a request that its app cannot pay, or that is for another kind of app', async () => {
    const options = { scenario: 'vanilla', windowS: 3600 } as const;
    await expect(createRun(session, options)).rejects.toThrow('Deposit more');
    await expect(createRun(session, { ...options, app: 'split' })).rejects.toThrow('needs an app like vanilla');
    expect(session.journal.runs).toEqual([]);
  });

  it('only deposits for a sweep after its delay', async () => {
    const run = await start({ scenario: 'sweep', depositDelayS: 600 });
    await expect(followRun(session, run, 0.1)).rejects.toThrow('L1 has proven 0, call: pending');
    expect(session.journal.getL1Operation(`sweep:${run.id}`)).toBeUndefined();
    await warp(700);
    await expect(followRun(session, run, 0.3)).rejects.toThrow('not settled');
    await prove();
    await execute(run);
    await settle(run);
    await followRun(session, run, 1);
    expect(await makeReport(run)).toMatchObject({ outcome: { execution: 'executed' }, problems: [] });
  });

  it('says that somebody else did what the call of a request does', async () => {
    const run = await start({ scenario: 'vanilla' });
    const { action } = run;
    const args = action.type === 'sweep' && ([action.runId.toString(), action.amount] as const);
    const data = encodeFunctionData({ abi: RelayTestSweepAbi, functionName: 'sweep', args: args || undefined! });
    await send(session.fixtures.l1.sweep.address, data);
    expect(await makeReport(run)).toMatchObject({ outcome: { execution: 'done-by-somebody-else' }, problems: [] });
  });

  it('gives its AZTEC back to an app if nobody executes its request, also if it stops halfway', async () => {
    const run = await start({ scenario: 'expiry' });
    const address = run.core.app.toString();
    const left = balances.get(address)!;
    await prove();
    await expect(followRun(session, run, 0.1)).rejects.toThrow('not settled');
    expect((await readRunFacts(session, run)).settlement).toBeUndefined();

    await warp(4000);
    session.journal.close();
    session = await openSession();
    await followRun(session, run, 1);
    const report = await makeReport(run);
    expect(report).toMatchObject({ outcome: { execution: 'expired', isSettled: true }, problems: [] });
    expect(report.aztec.refund).toBe(report.aztec.reserved);
    expect(balances.get(address)).toBe(left + report.aztec.reserved);
    // Nothing more to do or to deliver.
    await followRun(session, run, 1);
    expect(balances.get(address)).toBe(left + report.aztec.reserved);
  });

  it('withdraws all that the apps have, and later what a request still held', async () => {
    const run = await start({ scenario: 'expiry' });
    const withdrawAndProve = async (count: number) => {
      const result = withdrawAll(session);
      await retryFastUntil(() => session.journal.withdrawals.length === count && getTotal() === 0n, 'withdrawals');
      await prove();
      return await result;
    };
    const getTotal = () => sumBigint([...balances.values()]);
    const left = getTotal();
    const first = await withdrawAndProve(LIVE_APP_NAMES.length);
    expect(first.open.map(({ id }) => id)).toEqual([run.id]);
    const { recovery } = session.journal.config;
    expect(await getTokens(l1, recovery)).toBe(left);

    await warp(4000);
    const second = await withdrawAndProve(LIVE_APP_NAMES.length + 1);
    expect(second.open).toEqual([]);
    expect(await getTokens(l1, recovery)).toBe(left + (await makeReport(run)).aztec.reserved);
  });
});
