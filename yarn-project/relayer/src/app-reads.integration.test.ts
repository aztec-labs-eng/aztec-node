import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  type BuiltRelayRequest,
  type ExecutionTerms,
  RELAY_VAULT_ABI,
  type RelayRequestRecord,
  buildProofRequest,
  buildRelayCall,
  buildSettlementItem,
  buildVanillaRequest,
  computeMaxCost,
  createRelayRequestRecord,
  encodeExecuteAndSettleCalldata,
  encodeExecuteCalldata,
  encodePushCredits,
  encodeSettle,
  findSentCredits,
  getRecordId,
  getSettlementMessage,
  toOutboxWitness,
} from '@aztec-labs/relay-lib';
import {
  type RelayL1Client,
  findRequestById,
  findRequestsByTxHash,
  getRequestStatus,
  readAppBalance,
} from '@aztec-labs/relay-lib/client';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';
import { type Hex, encodeFunctionData } from 'viem';

import { TestAppL2 } from './test/app_l2.js';
import { type RelayL1, deployRelayTarget, setVaultFunds, startRelayL1 } from './test/relay_l1.js';

const AZTEC = 10n ** 18n;
const PAYEE = EthAddress.fromNumber(0xfee);
const PROVER = EthAddress.fromNumber(0xabc);

/** What apps read of their requests and their balance, with the real contracts on L1 and a fake L2. */
describeWithAnvil('reads of apps', () => {
  jest.setTimeout(120_000);

  const app = AztecAddress.fromNumberUnsafe(4);
  let l1: RelayL1;
  let target: EthAddress;
  let snapshot: Hex;
  let l2: TestAppL2;
  let fromBlock: bigint;

  beforeAll(async () => {
    l1 = await startRelayL1();
    await setVaultFunds(l1, 1_000_000n * AZTEC);
    target = await deployRelayTarget(l1.client);
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  afterAll(() => l1?.anvil.stop());

  beforeEach(async () => {
    l2 = new TestAppL2(l1);
    await l2.addBalance(app, 1000n * AZTEC);
    fromBlock = await l1.publicClient.getBlockNumber({ cacheTime: 0 });
  });

  afterEach(async () => {
    await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  const send = async (to: EthAddress, data: Hex): Promise<Hex> => {
    const hash = await l1.client.sendTransaction({ to: to.toString(), data });
    expect((await l1.client.waitForTransactionReceipt({ hash })).status).toBe('success');
    return hash;
  };

  const now = async () => (await l1.publicClient.getBlock()).timestamp;
  const warp = async (seconds: number) => l1.cheatCodes.warp(Number(await now()) + seconds);

  const makeContext = async () => ({
    deployment: l1.deployment,
    app,
    salt: Fr.random(),
    anchorTimestamp: await now(),
  });

  const buildCall = async (terms: Partial<ExecutionTerms> = {}, requireProven = false) => {
    const context = await makeContext();
    return buildVanillaRequest(
      context,
      { target, calldata: '0x12345678', requireProven },
      {
        targetGas: 300_000,
        maxAztecPerGas: 10n ** 12n,
        maxPriorityAztecPerGas: 10n ** 12n,
        relayTip: AZTEC,
        deadline: context.anchorTimestamp + 3600n,
        ...terms,
      },
    );
  };

  const issue = async (...requests: BuiltRelayRequest[]): Promise<RelayRequestRecord[]> => {
    const txHash = await l2.issue(requests.map(({ core }) => core));
    return requests.map(request => createRelayRequestRecord(l1.deployment, { ...request, fromBlock }, txHash));
  };

  const prove = async () => {
    await l2.chain.proveAs(PROVER, l1.rollupCheatCodes, new RollupContract(l1.publicClient, l1.contracts.rollup));
    await send(
      l1.contracts.vault,
      encodeFunctionData({ abi: RELAY_VAULT_ABI, functionName: 'recordProvenCheckpoint' }),
    );
  };

  const execute = ({ core, payload }: BuiltRelayRequest) =>
    send(
      EthAddress.fromString(l1.executor),
      encodeExecuteCalldata(buildRelayCall(core, payload!, { witnesses: [] }), PAYEE),
    );

  const settle = async (...records: RelayRequestRecord[]) => {
    const items = await Promise.all(
      records.map(async record => {
        const { txHash, messageHash } = getSettlementMessage(record);
        const witness = await l2.node.getL2ToL1MembershipWitness(txHash, messageHash);
        return buildSettlementItem(record, toOutboxWitness(witness!));
      }),
    );
    return await send(l1.contracts.vault, encodeSettle(items));
  };

  const read = (record: RelayRequestRecord, client: RelayL1Client = l1.publicClient) =>
    getRequestStatus(record, { l1: client, node: l2.node });

  it('reports an atomic payment without a stored receipt and preserves uncertainty without history', async () => {
    const request = await buildCall({}, true);
    const [record] = await issue(request);
    await prove();
    const { txHash, messageHash } = getSettlementMessage(record);
    const witness = await l2.node.getL2ToL1MembershipWitness(txHash, messageHash);
    const call = buildRelayCall(request.core, request.payload!, {
      witnesses: [],
      requestWitness: toOutboxWitness(witness!),
    });
    const hash = await send(EthAddress.fromString(l1.executor), encodeExecuteAndSettleCalldata(call, PAYEE));
    expect(await read(record)).toMatchObject({
      execution: { status: 'executed', payee: PAYEE, transactionHash: hash },
      settlement: { status: 'settled', transactionHash: hash },
    });
    expect(
      await read(record, { ...l1.publicClient, getLogs: () => Promise.reject(new Error('No history')) }),
    ).toMatchObject({
      execution: { status: 'unknown' },
      settlement: { status: 'settled' },
    });
  });

  it('follows a request that is executed and proven in time until it is settled', async () => {
    const deadline = (await now()) + 3600n;
    const request = await buildCall({ latencyTip: 5n, latencyDeadline: deadline });
    const [record] = await issue(request);
    expect(await read(record)).toMatchObject({
      requestId: request.id,
      inclusion: { status: 'included', blockNumber: 2 },
      proof: { status: 'pending' },
      execution: { status: 'pending' },
      latency: { status: 'pending' },
      settlement: { status: 'open' },
    });

    const execution = await execute(request);
    expect(await read(record)).toMatchObject({
      proof: { status: 'pending' },
      execution: { status: 'executed', payee: PAYEE, transactionHash: execution },
    });

    await prove();
    expect(await read(record)).toMatchObject({
      proof: { status: 'proven', epoch: 3 },
      latency: { status: 'earned' },
      settlement: { status: 'open' },
    });

    const settlement = await settle(record);
    const settled = await read(record);
    const withoutReceipt = await read(record, {
      ...l1.publicClient,
      readContract: (args => {
        if (args.functionName === 'getReceipt') {
          throw new Error('Receipt read failed');
        }
        return l1.publicClient.readContract(args);
      }) as RelayL1Client['readContract'],
    });
    expect(withoutReceipt.execution).toMatchObject({ status: 'executed', payee: PAYEE });
    expect(withoutReceipt.execution).not.toMatchObject({ transactionHash: settlement });
    expect(settled).toMatchObject({ latency: { status: 'earned' }, settlement: { transactionHash: settlement } });
    const { gasPayment } = settled.execution as Extract<typeof settled.execution, { status: 'executed' }>;
    const credit = computeMaxCost(request.terms).gasPayment - gasPayment;
    expect(settled.settlement).toMatchObject({ status: 'settled', credit });
    expect(await l1.publicClient.getBlock({ blockNumber: settled.l1Block!.number })).toMatchObject({
      hash: settled.l1Block!.hash,
      timestamp: settled.l1Block!.timestamp,
    });
  });

  it('tells that a request was executed before L2 had it', async () => {
    const request = await buildCall();
    const txHash = TxHash.random();
    const record = createRelayRequestRecord(l1.deployment, request, txHash);
    l2.pending.add(txHash.toString());
    await execute(request);
    expect(await read(record)).toMatchObject({
      inclusion: { status: 'pending' },
      execution: { status: 'executed' },
      settlement: { status: 'open' },
    });
  });

  it('gives back all of a request that nobody executed or proved in time', async () => {
    const latencyDeadline = (await now()) + 60n;
    const request = await buildCall({ latencyTip: 5n, latencyDeadline });
    const [record] = await issue(request);
    await warp(61);
    expect(await read(record)).toMatchObject({ execution: { status: 'pending' }, latency: { status: 'expired' } });
    await prove();
    await warp(3600);
    expect(await read(record)).toMatchObject({
      execution: { status: 'expired' },
      latency: { status: 'expired' },
      settlement: { status: 'open' },
    });
    await settle(record);
    expect(await read(record)).toMatchObject({
      execution: { status: 'expired' },
      latency: { status: 'expired' },
      settlement: { status: 'settled', credit: computeMaxCost(request.terms).total },
    });
  });

  it('has no execution to wait for in a request that only pays for a proof', async () => {
    const context = await makeContext();
    const request = buildProofRequest(context, { latencyTip: 5n, latencyDeadline: context.anchorTimestamp + 600n });
    const [record] = await issue(request);
    await prove();
    expect(await read(record)).toMatchObject({ execution: { status: 'none' }, latency: { status: 'earned' } });
    await settle(record);
    expect(await read(record)).toMatchObject({
      execution: { status: 'none' },
      latency: { status: 'earned' },
      settlement: { status: 'settled', credit: 0n },
    });
  });

  it('tells apart the requests of one transaction', async () => {
    const requests = [await buildCall(), await buildCall()];
    const records = await issue(...requests);
    expect(await findRequestsByTxHash(records[0].txHash, l1.deployment, l2.node)).toMatchObject({
      status: 'found',
      records: requests.map(({ core }) => ({ core })),
    });
    await execute(requests[1]);
    await prove();
    await settle(records[1]);
    const statuses = [await read(records[0]), await read(records[1])];
    expect(statuses.map(({ execution }) => execution.status)).toEqual(['pending', 'executed']);
    expect(statuses.map(({ settlement }) => settlement.status)).toEqual(['open', 'settled']);
  });

  it('does not take a lost transaction for a request that was not issued', async () => {
    const request = await buildCall();
    const [record] = await issue(request);
    const lost = { ...record, txHash: TxHash.random() };
    const unknown = { status: 'unknown', reason: 'transaction-not-found' };
    expect(await read(lost)).toMatchObject({
      inclusion: unknown,
      proof: unknown,
      execution: { status: 'pending' },
      settlement: unknown,
    });
    expect(await findRequestById(request.id, l1.deployment, l2.node, 'checkpointed')).toMatchObject({
      status: 'found',
      record: { core: record.core, txHash: record.txHash },
    });

    // The events of the vault have the ID, so they tell it without the transaction.
    await execute(request);
    await prove();
    await settle(record);
    expect(await read(lost)).toMatchObject({ inclusion: unknown, settlement: { status: 'settled' } });
  });

  it('tells that a transaction did not issue the request', async () => {
    const [record] = await issue(await buildCall());
    const other = createRelayRequestRecord(l1.deployment, await buildCall(), record.txHash);
    expect(await read(other)).toMatchObject({
      inclusion: { status: 'not-issued', isReverted: false, isProven: false },
      settlement: { status: 'open' },
    });
  });

  it('knows what the contracts say without the events', async () => {
    const request = await buildCall({ latencyTip: 5n, latencyDeadline: (await now()) + 600n });
    const [record] = await issue(request);
    await execute(request);
    await prove();
    await settle(record);
    const { publicClient } = l1;
    const client: RelayL1Client = {
      getBlock: publicClient.getBlock,
      getChainId: publicClient.getChainId,
      readContract: publicClient.readContract,
      getLogs: () => Promise.reject(new Error('Too many blocks')),
    };
    const { execution, latency, settlement } = await read(record, client);
    expect(execution).toMatchObject({ status: 'executed', transactionHash: undefined });
    expect(latency).toEqual({ status: 'earned' });
    expect(settlement).toEqual({ status: 'settled', credit: undefined, transactionHash: undefined });
  });

  it('knows what L1 says without the node, and the other way around fails for all', async () => {
    const request = await buildCall();
    const [record] = await issue(request);
    await execute(request);
    l2.node.getNodeInfo.mockRejectedValue(new Error('Offline'));
    const unknown = { status: 'unknown', reason: 'node-failed' };
    expect(await read(record)).toMatchObject({
      inclusion: unknown,
      proof: unknown,
      execution: { status: 'executed' },
      settlement: unknown,
    });
    const offline = mock<RelayL1Client>({ getChainId: () => Promise.reject(new Error('Offline')) });
    const status = await read(record, offline);
    expect(status.l1Block).toBeUndefined();
    expect(status.execution).toMatchObject({ status: 'unknown', reason: 'l1-failed' });
  });

  it('rejects clients of another deployment', async () => {
    const [record] = await issue(await buildCall());
    const { deployment } = record;
    await expect(read({ ...record, deployment: { ...deployment, rollupVersion: 1 } })).rejects.toMatchObject({
      reason: 'wrong_deployment',
    });
  });

  it('counts each AZTEC of an app once, wherever it is', async () => {
    const readBalance = (requests?: RelayRequestRecord[]) =>
      readAppBalance(app, l1.deployment, { l1: l1.publicClient, node: l2.node }, { fromBlock, requests });
    const [expired, open] = [await buildCall(), await buildCall({ deadline: (await now()) + 50_000n })];
    const records = await issue(expired, open);
    const cost = computeMaxCost(open.terms).total;
    const spendable = 1000n * AZTEC - 2n * cost;
    const lost = createRelayRequestRecord(l1.deployment, await buildCall(), TxHash.random());
    expect(await readBalance([...records, lost])).toMatchObject({
      spendable,
      pendingInVault: 0n,
      inTransit: [],
      reserved: { amount: 2n * cost, unknown: [getRecordId(lost)] },
    });

    await prove();
    await warp(3700);
    await settle(records[0]);
    expect(await readBalance(records)).toMatchObject({
      spendable,
      pendingInVault: cost,
      inTransit: [],
      reserved: { amount: cost, unknown: [] },
    });

    l2.hasMessages = false;
    const hash = await send(l1.contracts.vault, encodePushCredits(app));
    const sent = { amount: cost, depositor: undefined, transactionHash: hash };
    expect(await readBalance()).toMatchObject({ pendingInVault: 0n, inTransit: [{ ...sent, status: 'sent' }] });
    l2.hasMessages = true;
    expect(await readBalance()).toMatchObject({ spendable, inTransit: [{ ...sent, status: 'deliverable' }] });

    const { logs } = await l1.publicClient.getTransactionReceipt({ hash });
    const [{ messageHash }] = findSentCredits(logs, app, l1.deployment);
    await l2.credit(app, cost, messageHash);
    const balance = await readBalance();
    expect(balance).toMatchObject({ spendable: spendable + cost, pendingInVault: 0n, inTransit: [] });
    expect(balance.reserved).toBeUndefined();
  });

  it('does not say that nothing is on its way if nobody can tell', async () => {
    const { spendable, inTransit } = await readAppBalance(app, l1.deployment, { l1: l1.publicClient, node: l2.node });
    expect(spendable).toEqual(1000n * AZTEC);
    expect(inTransit).toBeUndefined();
  });
});
