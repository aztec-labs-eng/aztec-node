import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { timesAsync } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayClient, type RelayClientOptions, type RelayL1Wallet } from '@aztec-labs/relay-client';
import { getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import {
  type BuiltRelayRequest,
  MAX_OUTER_GAS_LIMIT,
  RELAY_VAULT_ABI,
  type RelayRequestRecord,
  buildProofRequest,
  buildRelayCall,
  buildVanillaRequest,
  computeMaxCost,
  computeWithdrawalMessage,
  createRelayRequestRecord,
  createRelayWithdrawalRecord,
  encodeExecuteCalldata,
  encodePushCredits,
  getSettlementMessage,
  parseRelayRequestRecord,
  serializeRelayRequestRecord,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';
import { type Hex, encodeFunctionData } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { TestAppL2 } from './test/app_l2.js';
import { type RelayL1, deployRelayTarget, getTokens, setVaultFunds, startRelayL1 } from './test/relay_l1.js';

const AZTEC = 10n ** 18n;
const PAYEE = EthAddress.fromNumber(0xfee);
const PROVER = EthAddress.fromNumber(0xbeef);

/** How an app gets back what its requests did not use, with the real contracts on L1 and a fake L2. */
describeWithAnvil('recovery of the funds of apps', () => {
  jest.setTimeout(120_000);

  const app = AztecAddress.fromNumberUnsafe(4);
  const from = AztecAddress.fromNumberUnsafe(5);
  let l1: RelayL1;
  let target: EthAddress;
  let snapshot: Hex;
  let l2: TestAppL2;
  /** The account of the app on L1. The one of {@link l1} is somebody else. */
  let account: ExtendedViemWalletClient;
  let client: RelayClient;

  beforeAll(async () => {
    l1 = await startRelayL1({ release: await getRelayRelease() });
    await setVaultFunds(l1, 1_000_000n * AZTEC);
    target = await deployRelayTarget(l1.client);
    const key = generatePrivateKey();
    account = createExtendedL1Client([l1.rpcUrl], key, foundry, 100);
    await l1.cheatCodes.setBalance(EthAddress.fromString(privateKeyToAddress(key)), 10n ** 20n);
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  afterAll(() => l1?.anvil.stop());

  beforeEach(async () => {
    l2 = new TestAppL2(l1);
    await l2.addBalance(app, 1000n * AZTEC);
    client = await createClient();
  });

  afterEach(async () => {
    await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  const createClient = (options: Partial<RelayClientOptions> = {}) => {
    const wallet = mock<Wallet>();
    const { l1ChainId, rollupVersion } = l1.deployment;
    wallet.getChainInfo.mockResolvedValue({ chainId: new Fr(l1ChainId), version: new Fr(rollupVersion) });
    return RelayClient.create({
      node: l2.node,
      l1Client: account,
      wallet,
      manifest: l1.manifest,
      senders: { sendL2: (_name, interaction) => deliver(interaction) },
      pollingIntervalMs: 5,
      ...options,
    } as RelayClientOptions);
  };

  const deliver = async (interaction: ContractFunctionInteraction) => {
    const { args } = await interaction.getFunctionCall();
    const { inTransit } = await client.getAppBalance(app);
    const credit = inTransit!.find(({ leafIndex }) => leafIndex.equals(args[2]))!;
    await l2.credit(credit.app, credit.amount, credit.messageHash);
  };

  const send = async (to: EthAddress, data: Hex) => {
    const hash = await l1.client.sendTransaction({ to: to.toString(), data });
    expect((await l1.client.waitForTransactionReceipt({ hash })).status).toBe('success');
  };

  const now = async () => (await l1.publicClient.getBlock()).timestamp;
  const warp = async (seconds: number) => l1.cheatCodes.warp(Number(await now()) + seconds);
  const getSentCount = () => account.getTransactionCount({ address: account.account.address });

  const makeContext = async () => ({
    deployment: l1.deployment,
    app,
    salt: Fr.random(),
    anchorTimestamp: await now(),
  });

  /** Builds a request for a call, which nobody can make after an hour. */
  const buildCall = async (terms: { relayTip?: bigint; latencyTip?: bigint; latencyDeadline?: bigint } = {}) => {
    const context = await makeContext();
    return buildVanillaRequest(
      context,
      { target, calldata: '0x12345678' },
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
    return requests.map(request => createRelayRequestRecord(l1.deployment, request, txHash));
  };

  const prove = () =>
    l2.chain.proveAs(PROVER, l1.rollupCheatCodes, new RollupContract(l1.publicClient, l1.contracts.rollup));

  const execute = ({ core, payload }: BuiltRelayRequest) =>
    send(
      EthAddress.fromString(l1.executor),
      encodeExecuteCalldata(buildRelayCall(core, payload!, { witnesses: [] }), PAYEE),
    );

  /** Issues some requests that nobody executes in time. */
  const issueExpired = async (count: number): Promise<RelayRequestRecord[]> => {
    const records = await issue(...(await timesAsync(count, () => buildCall())));
    await prove();
    await warp(3601);
    return records;
  };

  /** Settles requests from another account. */
  const settleAsSomebodyElse = async (...records: RelayRequestRecord[]) => {
    const other = await createClient({ l1Client: l1.client });
    expect(await other.settle(records)).toMatchObject(records.map(() => ({ status: 'settled' })));
  };

  it('brings back what the requests did not use, as the dry run says', async () => {
    const [executed, expired] = await timesAsync(2, () => buildCall());
    const context = await makeContext();
    const latencyDeadline = context.anchorTimestamp + 60n;
    const missedProof = buildProofRequest(context, { latencyTip: 5n, latencyDeadline });
    const records = await issue(executed, expired, missedProof);
    await execute(executed);
    await warp(61);
    await prove();
    await warp(3600);
    const before = await l2.getBalance(app);

    const { estimate, settlements } = await client.recoverFunds(app, { requests: records, from, dryRun: true });
    expect(settlements).toMatchObject(records.map(() => ({ status: 'ready' })));
    expect(await getSentCount()).toBe(0);
    expect(await l2.getBalance(app)).toBe(before);

    // From what was saved, as another process would.
    const requests = records.map(serializeRelayRequestRecord).map(parseRelayRequestRecord);
    const balance = await account.getBalance({ address: account.account.address });
    const recovery = await client.recoverFunds(app, { requests, from });
    expect(recovery.settlements).toMatchObject([
      { status: 'settled', credit: expect.any(BigInt) },
      { status: 'settled', credit: computeMaxCost(expired.terms).total },
      { status: 'settled', credit: 5n },
    ]);
    expect(recovery.credits).toMatchObject({ pendingInVault: 0n, waiting: [], delivered: [{}] });
    expect((await l2.getBalance(app)) - before).toBe(estimate!.recovered);
    expect(estimate!.recovered).toBeGreaterThan(computeMaxCost(expired.terms).total);
    // One transaction to settle all, and one to send the credit.
    expect(await getSentCount()).toBe(2);
    const cost = balance - (await account.getBalance({ address: account.account.address }));
    expect(cost).toBeGreaterThan(0n);
    expect(cost).toBeLessThanOrEqual(estimate!.cost);

    const again = await client.recoverFunds(app, { requests, from });
    expect(again.settlements).toMatchObject(records.map(() => ({ status: 'already-settled' })));
    expect(again.credits).toMatchObject({ delivered: [], waiting: [] });
    expect(await getSentCount()).toBe(2);
  });

  it('pays the latency tip of a request that nobody executed', async () => {
    const latencyDeadline = (await now()) + 600n;
    const request = await buildCall({ latencyTip: 5n, latencyDeadline });
    const records = await issue(request);
    await prove();
    const functionName = 'recordProvenCheckpoint';
    await send(l1.contracts.vault, encodeFunctionData({ abi: RELAY_VAULT_ABI, functionName }));
    expect(await client.settle(records)).toMatchObject([{ status: 'waiting', reason: 'not-executed' }]);
    await warp(3601);
    const credit = computeMaxCost(request.terms).total - 5n;
    expect(await client.settle(records, { dryRun: true })).toMatchObject([{ status: 'ready', credit }]);
    expect(await client.settle(records)).toMatchObject([{ status: 'settled', credit }]);
  });

  it('settles what it can, and says what the others wait for', async () => {
    const [waiting, proven, notProven] = await timesAsync(3, () => buildCall());
    const txHash = TxHash.random();
    l2.pending.add(txHash.toString());
    const pending = createRelayRequestRecord(l1.deployment, waiting, txHash);
    const [first, open] = await issue(proven, await buildCall());
    await execute(proven);
    await prove();
    const [late] = await issue(notProven);
    const results = await client.settle([pending, open, late, first, first]);
    expect(results).toMatchObject([
      { status: 'waiting', reason: 'not-included', requestId: waiting.id },
      { status: 'waiting', reason: 'not-executed' },
      { status: 'waiting', reason: 'not-proven', requestId: notProven.id },
      { status: 'settled', requestId: proven.id },
    ]);
  });

  it.each([
    ['the simulation of all', 'call'],
    ['the inclusion of its transaction', 'sendRawTransaction'],
  ] as const)('settles the others if somebody else settles one before %s', async (_when, method) => {
    const records = await issueExpired(3);
    let isDone = false;
    const original = account[method] as (args: { data?: Hex }) => Promise<unknown>;
    const [{ requestId }] = await client.settle([records[1]], { dryRun: true });
    const slow = await createClient({
      l1Client: {
        ...account,
        [method]: async (args: { data?: Hex }) => {
          // The settlement of a single request has less than 3000 characters.
          const isAlone = args.data !== undefined && args.data.length < 3000;
          if (!isDone && !isAlone) {
            isDone = true;
            await settleAsSomebodyElse(records[1]);
          }
          return await original(args);
        },
      } as RelayL1Wallet,
    });
    expect(await slow.settle(records)).toMatchObject([
      { status: 'settled' },
      { status: 'already-settled', requestId },
      { status: 'settled' },
    ]);
    expect(isDone).toBe(true);
  });

  it('says that nothing was settled if the transactions cannot be sent', async () => {
    const records = await issueExpired(2);
    const cause = new Error('Refused');
    const failing = await createClient({
      l1Client: { ...account, sendRawTransaction: () => Promise.reject(cause) } as RelayL1Wallet,
    });
    expect(await failing.settle(records)).toEqual(
      records.map(() => ({ status: 'failed', requestId: expect.anything(), cause })),
    );
    expect(await client.settle(records)).toMatchObject([{ status: 'settled' }, { status: 'settled' }]);
  });

  it('settles more requests than fit in a transaction', async () => {
    const records = (await timesAsync(6, async () => issue(...(await timesAsync(8, () => buildCall()))))).flat();
    await prove();
    await warp(3601);
    const results = await client.settle(records);
    expect(results.every(({ status }) => status === 'settled')).toBe(true);
    const hashes = new Set(results.flatMap(result => (result.status === 'settled' ? [result.transactionHash] : [])));
    expect(hashes.size).toBeGreaterThan(1);
    expect(hashes.size).toBeLessThan(5);
    for (const hash of hashes) {
      expect((await account.getTransaction({ hash })).gas).toBeLessThanOrEqual(MAX_OUTER_GAS_LIMIT);
    }
  });

  it('goes on from where it stopped, also if somebody else sends the credits', async () => {
    const requests = await issueExpired(2);
    l2.hasMessages = false;
    await settleAsSomebodyElse(requests[0]);
    await send(l1.contracts.vault, encodePushCredits(app));
    const first = await client.recoverFunds(app, { requests, from, timeoutS: 0 });
    expect(first.settlements).toMatchObject([{ status: 'already-settled' }, { status: 'settled' }]);
    expect(first.credits).toMatchObject({ delivered: [], waiting: [{ status: 'sent' }, { status: 'sent' }] });
    l2.hasMessages = true;
    const second = await client.recoverFunds(app, { requests, from });
    expect(second.credits).toMatchObject({ waiting: [], balance: 1000n * AZTEC });
    expect(second.credits.delivered).toHaveLength(2);
  });

  it('gives back the offer that nobody took of two for the same call', async () => {
    const cheap = await buildCall();
    const better = await buildCall({ relayTip: 2n * AZTEC });
    const requests = [...(await issue(cheap)), ...(await issue(better))];
    await execute(better);
    await prove();
    const first = await client.recoverFunds(app, { requests, from });
    expect(first.settlements).toMatchObject([{ status: 'waiting', reason: 'not-executed' }, { status: 'settled' }]);
    await warp(3601);
    const second = await client.recoverFunds(app, { requests, from });
    expect(second.settlements).toMatchObject([
      { status: 'settled', credit: computeMaxCost(cheap.terms).total },
      { status: 'already-settled' },
    ]);
  });

  it('can settle even if the node loses the witness after the proof check', async () => {
    const [record] = await issueExpired(1);
    const { txHash, messageHash } = getSettlementMessage(record);
    const witness = await l2.node.getL2ToL1MembershipWitness(txHash, messageHash);
    l2.node.getL2ToL1MembershipWitness.mockResolvedValueOnce(witness).mockResolvedValue(undefined);
    expect(await client.settle([record])).toMatchObject([{ status: 'settled' }]);
  });

  it('finds a request whose transaction was replaced', async () => {
    const [{ core, payloadFields, deployment }] = await issueExpired(1);
    const old = createRelayRequestRecord(deployment, { core, payloadFields }, TxHash.random());
    expect(await client.settle([old])).toMatchObject([{ status: 'settled' }]);
  });

  it('needs an L1 account only to send, and only takes requests of the app and the deployment', async () => {
    const [record] = await issueExpired(1);
    const reader = await createClient({ wallet: undefined, l1Client: l1.publicClient });
    expect(await reader.settle([record], { dryRun: true })).toMatchObject([{ status: 'ready' }]);
    await expect(reader.settle([record])).rejects.toMatchObject({ reason: 'no_l1_account' });
    await expect(client.recoverFunds(from, { requests: [record] })).rejects.toMatchObject({ reason: 'wrong_app' });
    const other = { ...record, deployment: { ...record.deployment, vault: EthAddress.random() } };
    await expect(client.settle([other])).rejects.toMatchObject({ reason: 'wrong_deployment' });
  });

  it('finalizes a withdrawal once', async () => {
    const recipient = EthAddress.random();
    const withdrawal = { app, salt: Fr.random(), amount: 3n * AZTEC, recipient };
    const { data } = l2.chain.addTx([computeWithdrawalMessage(withdrawal, l1.deployment)]);
    const record = createRelayWithdrawalRecord(l1.deployment, withdrawal, data.txHash);
    expect(await client.finalizeWithdrawal(record)).toMatchObject({ status: 'waiting', reason: 'not-proven' });
    await prove();
    expect(await client.getWithdrawalStatus(record)).toMatchObject({ status: 'ready' });
    expect(await client.finalizeWithdrawal(record)).toMatchObject({ status: 'finalized' });
    expect(await client.finalizeWithdrawal(record)).toMatchObject({ status: 'finalized' });
    expect(await getTokens(l1, recipient)).toBe(3n * AZTEC);
    expect(await getSentCount()).toBe(1);
    const other = { ...record, deployment: { ...record.deployment, vault: EthAddress.random() } };
    await expect(client.getWithdrawalStatus(other)).rejects.toMatchObject({ reason: 'wrong_deployment' });
  });
});
