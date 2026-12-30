import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { compactArray, times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import { type EthPrivateKey, KeystoreManager } from '@aztec-labs/node-keystore';
import { RelayFlag, buildRelayCall, encodeExecuteCalldata } from '@aztec-labs/relay-lib';
import type { ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { AllowedApps } from './allowed-apps.js';
import { createRelayer } from './factory.js';
import type { TestOperator } from './test/operator.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest, splitTip } from './test/relay_network.js';
import { VAULT_GAS } from './vault-costs.js';

const AZTEC = 10n ** 18n;
const TIP = 10_000n * AZTEC;

describeWithAnvil('proofs of part of an epoch that latency tips pay for', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  let prover: EthAddress;
  let proverNode: TestProverJobs;
  let alice: TestOperator;

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  const setUp = async (options: Parameters<TestRelayNetwork['addOperator']>[1] = {}) => {
    network = await host.createNetwork();
    prover = network.addParty('prover');
    proverNode = new TestProverJobs(network.chain);
    const { baseFeePerGas } = await network.l1.publicClient.getBlock();
    proverNode.cost = { gasLimit: 3_000_000n, maxFeePerGas: baseFeePerGas!, recordsProof: true };
    alice = await addProver('alice', options);
  };

  beforeEach(() => setUp());

  afterEach(async () => {
    await host.reset();
  });

  const addProver = (name: string, options: Parameters<TestRelayNetwork['addOperator']>[1] = {}) =>
    network.addOperator(name, {
      settlement: { proverIds: [prover] },
      provingJobs: proverNode,
      partialProofs: {
        prover: proverNode,
        config: { proverId: prover, minProfitWei: 1n, provingTimeS: 600, allowedApps: AllowedApps.ALL },
      },
      ...options,
    });

  /** Adds a request that only rewards a proof, in a checkpoint of its own that is on L1. */
  const addTip = async (): Promise<TestRequest> => {
    const request = await network.addRequest('proof-only', { latencyTip: TIP });
    await network.checkpoint();
    return request;
  };

  /** Asks if the prover can sign a transaction, as it does right before that. */
  const approve = (cost: Partial<ProofSubmissionCost> = {}) => {
    const { approveCost, toCheckpoint } = proverNode.requests.at(-1)!;
    return approveCost(
      { ...proverNode.cost!, ...cost },
      { phase: 'commit', attemptId: crypto.randomUUID(), minimumNew: toCheckpoint },
    );
  };

  const getGasUsed = async (action: string): Promise<bigint> => {
    const sent = (await alice.getSent()).filter(tx => tx.action === action);
    const receipts = await Promise.all(
      sent.map(({ hash }) => network.l1.publicClient.getTransactionReceipt({ hash }).catch(() => undefined)),
    );
    return sumBigint(receipts.map(receipt => receipt?.gasUsed ?? 0n));
  };

  it('asks for a proof of two requests, collects its tips, and then drops another that stops paying', async () => {
    const requests = [await addTip(), await addTip()];
    await network.act();
    expect(proverNode.requests).toHaveLength(1);
    expect(proverNode.requests[0].toCheckpoint).toBe(2);

    proverNode.update(proverNode.requests[0].jobId, 'publishing-proof');
    await expect(approve()).resolves.toBeDefined();
    await expect(approve({ gasLimit: 10n ** 12n })).resolves.toBeUndefined();
    // The forwarder may not work any more by the time that the prover signs.
    await expect(approve({ recordsProof: false })).resolves.toBeUndefined();
    await network.proveWithForwarder(prover);
    proverNode.end(proverNode.requests[0].jobId);
    for (const request of requests) {
      await network.mineUntil(() => network.isSettled(request), 'the settlement');
    }
    await network.mineUntil(async () => (await network.getClaimable(prover)) === 0n, 'the collection');
    const { fee, net } = splitTip(TIP);
    const balances = { earned: { prover: 2n * net, protocol: 2n * fee }, credits: {}, reserved: 0n };
    await expect(network.getBalances()).resolves.toEqual(balances);

    // What the relayer paid for that is not more than what it had counted.
    await expect(alice.getActions()).resolves.toEqual(['settle', 'collect']);
    expect(await getGasUsed('settle')).toBeLessThanOrEqual(2n * VAULT_GAS.settle.marginal);
    expect(await getGasUsed('collect')).toBeLessThanOrEqual(VAULT_GAS.collect.most);
    expect(proverNode.requests).toHaveLength(1);

    await addTip();
    await network.act();
    expect(proverNode.requests.map(({ toCheckpoint }) => toCheckpoint)).toEqual([2, 3]);
    proverNode.update(proverNode.requests[1].jobId, 'publishing-proof');
    await expect(approve()).resolves.toBeDefined();
    await network.prove(network.addParty('other prover'));
    await expect(approve()).resolves.toBeUndefined();
    expect(proverNode.requests[1].isReleased).toBe(false);
    await network.act();
    expect(proverNode.requests[1].isReleased).toBe(true);
    await expect(alice.getActions()).resolves.toHaveLength(2);
  });

  it('pays no more for a proof after it signs exits that no block has', async () => {
    const count = 8;
    await alice.stop();
    const bob = await addProver('bob', { accountCount: count });
    // The sender of the simulated proof also needs a balance.
    for (const account of [network.l1.contracts.rollup, ...bob.accounts]) {
      await network.l1.cheatCodes.setBalance(account, parseEther('100'));
    }
    const terms = { latencyTip: TIP };
    await network.addBlock(
      times(count, () => network.makeRequest('execution', terms, { flags: RelayFlag.REQUIRE_PROVEN })),
    );
    await network.checkpoint();
    await network.act();
    const { gasLimit: used } = proverNode.cost!;
    // In steps smaller than the settlement of one request.
    const step = VAULT_GAS.settle.marginal / 2n;
    let [accepted, refused] = [0n, 1n << 24n];
    await expect(approve({ gasLimit: used + refused * step })).resolves.toBeUndefined();
    while (refused - accepted > 1n) {
      const middle = (accepted + refused) / 2n;
      [accepted, refused] = (await approve({ gasLimit: used + middle * step }))
        ? [middle, refused]
        : [accepted, middle];
    }
    const highest = used + accepted * step;

    await expect(bob.planExits()).resolves.toHaveLength(count);
    expect(bob.getAttempts()).toHaveLength(count);
    await expect(approve({ gasLimit: highest })).resolves.toBeDefined();
    await expect(approve({ gasLimit: highest + step })).resolves.toBeUndefined();
    await network.mine();
    // The base fee changes a little with each block.
    await expect(
      approve({ gasLimit: highest + (VAULT_GAS.settle.marginal * BigInt(count)) / 2n }),
    ).resolves.toBeUndefined();
  });

  it('starts nothing new once it only collects, and gets paid for what it had started', async () => {
    const exit = (relayTip: bigint) =>
      network.makeRequest('execution', { relayTip }, { flags: RelayFlag.REQUIRE_PROVEN });
    const executed = await network.addRequest('execution');
    await network.checkpoint();
    await network.act();
    await network.mineUntil(() => network.isExecuted(executed), 'the execution');
    const tip = await addTip();
    const [mined, missed] = await network.addBlock([exit(2000n * AZTEC), exit(1000n * AZTEC)]);
    await network.checkpoint();
    await network.act();
    expect(proverNode.requests).toHaveLength(1);
    // The sender of the simulated proof needs a balance.
    for (const account of [network.l1.contracts.rollup, ...alice.accounts]) {
      await network.l1.cheatCodes.setBalance(account, parseEther('100'));
    }
    const exits = await alice.planExits();
    expect(exits).toHaveLength(2);

    alice.onlyCollect();
    await alice.restart();
    const actions = await alice.getActions();

    // A builder still has the exit that pays most, which goes first.
    await network.proveWithForwarder(prover);
    const { serializedTransaction } = exits[0];
    await network.l1.publicClient.sendRawTransaction({ serializedTransaction });
    await network.mineOnly();
    await expect(network.isExecuted(mined)).resolves.toBe(true);
    const later = await network.addRequest('execution', { latencyTip: TIP });
    await network.checkpoint();
    for (const request of [executed, mined, tip]) {
      await network.mineUntil(() => network.isSettled(request), 'the settlement');
    }
    await network.mineUntil(async () => (await network.getClaimable(prover)) === 0n, 'the collection');
    await network.mine(10);

    await expect(network.isExecuted(missed)).resolves.toBe(false);
    await expect(network.isExecuted(later)).resolves.toBe(false);
    expect(proverNode.requests).toHaveLength(1);
    const newActions = (await alice.getActions()).slice(actions.length);
    expect(new Set(newActions)).toEqual(new Set(['settle', 'collect']));
    const { payment } = await network.getTotalShares([executed, mined]);
    expect((await network.getBalances()).earned).toMatchObject({ alice: payment, prover: splitTip(TIP).net });
  });

  it('sends the same whether or not it measures the exits that other proofs would make possible', async () => {
    const run = async (exitTelemetry?: InMemoryMetrics) => {
      await host.reset();
      await setUp({ exitTelemetry });
      const makeExit = () => network.makeRequest('execution', { relayTip: TIP }, { flags: RelayFlag.REQUIRE_PROVEN });
      const exits = await network.addBlock([makeExit(), makeExit()]);
      await network.checkpoint();
      await network.mine(2);
      const before = { asked: proverNode.requests.length, attempts: alice.getAttempts().length };

      await addTip();
      exits.push(...(await network.addBlock([makeExit()])));
      await network.checkpoint();
      await network.mine();
      proverNode.update(proverNode.requests[0].jobId, 'publishing-proof');
      const approval = await approve();
      await network.proveWithForwarder(prover);
      proverNode.end(proverNode.requests[0].jobId);
      for (const request of exits) {
        await network.mineUntil(() => network.isSettled(request), 'the settlement');
      }
      const sent = await alice.getSent();
      const { earned } = await network.getBalances();
      return {
        before,
        approval,
        asked: proverNode.requests.map(({ epochNumber, toCheckpoint }) => ({ epochNumber, toCheckpoint })),
        sent: sent.map(({ action, from, nonce }) => ({ action, from, nonce })),
        earned: { prover: earned.prover, protocol: earned.protocol },
      };
    };

    const metrics = new InMemoryMetrics();
    try {
      const measured = await run(metrics);
      expect(measured).toEqual(await run());
      expect(measured.before).toEqual({ asked: 0, attempts: 0 });
      expect(measured.sent.filter(({ action }) => action === 'execute')).toHaveLength(3);
      const collected = await metrics.collect();
      const getTotal = (name: string) =>
        collected[`aztec.relayer.proof_exit.${name}`].reduce((total, { value }) => total + Number(value), 0);
      // The last exit is in a checkpoint after the one of the tip, so it would need a proof of its own.
      expect(['found_count', 'proof_count', 'ended_count'].map(getTotal)).toEqual([3, 2, 3]);
    } finally {
      await metrics.stop();
    }
  });

  describe('with a list of addresses that the operator does not pay', () => {
    const refused = EthAddress.random();
    const screening = { maxAddresses: 20, denylist: new Set([refused.toString()]) };

    it('counts the tip of a call, and only collects it once others settle what a refused address executed', async () => {
      await alice.stop();
      const bob = await addProver('bob', { screening, isExecuting: false });
      const request = await network.addRequest('execution', { latencyTip: TIP });
      await network.checkpoint();
      await network.act();
      expect(proverNode.requests.map(({ toCheckpoint }) => toCheckpoint)).toEqual([1]);
      proverNode.update(proverNode.requests[0].jobId, 'publishing-proof');
      await expect(approve()).resolves.toBeDefined();
      await network.proveWithForwarder(prover);
      proverNode.end(proverNode.requests[0].jobId);

      const call = buildRelayCall(request.core, request.payload!, { witnesses: [] });
      const executor = EthAddress.fromString(network.l1.executor);
      await expect(network.sendFromOthers(executor, encodeExecuteCalldata(call, refused))).resolves.toBe(true);
      await network.mine(10);
      await expect(network.isSettled(request)).resolves.toBe(false);
      await expect(bob.getActions()).resolves.toEqual([]);

      await expect(network.settle(request)).resolves.toBe(true);
      const { net } = splitTip(TIP);
      await expect(network.getClaimable(prover)).resolves.toBe(net);
      await network.mineUntil(async () => (await network.getClaimable(prover)) === 0n, 'the collection');
      expect((await network.getBalances()).earned).toMatchObject({ prover: net });
      await expect(bob.getActions()).resolves.toEqual(['collect']);
    });

    it('counts the tip of a call in the relayer of a node', async () => {
      const { l1, chain, blockSource, txs } = network;
      const { publicClient, deployment, contracts } = l1;
      await alice.stop();
      const read = (functionName: 'INBOX' | 'AZTEC' | 'GOVERNANCE') =>
        publicClient.readContract({ address: contracts.vault.toString(), abi: RelayVaultAbi, functionName });
      const [inbox, feeAsset, governance] = await Promise.all((['INBOX', 'AZTEC', 'GOVERNANCE'] as const).map(read));
      const payee = EthAddress.random();
      const publisher = generatePrivateKey() as EthPrivateKey;
      const dataDirectory = await mkdtemp(join(tmpdir(), 'relayer-test-'));
      jest.spyOn(blockSource, 'getCheckpointsData').mockImplementation(async query => {
        const checkpoints = 'epoch' in query ? await chain.getCheckpointsData(query) : [];
        const numbers = checkpoints.map(({ checkpointNumber }) => checkpointNumber);
        return compactArray(await Promise.all(numbers.map(number => chain.getCheckpointData({ number }))));
      });
      const relayer = await createRelayer(
        {
          relayerMode: 'prove',
          relayerVaultAddress: contracts.vault,
          keyStoreDirectory: undefined,
          dataDirectory,
          dataStoreMapSizeKb: 10_000,
          ethereumSlotDuration: 12,
        },
        {
          mode: 'prove',
          payee,
          publishers: [EthAddress.fromString(privateKeyToAddress(publisher))],
          executionAuthorityIds: [0],
          settlement: { maxGasPrice: 10n ** 11n, maxAgeS: 0, minAmountWei: 0n, proverIds: [prover] },
          screening,
          partialProofs: { proverId: prover, minProfitWei: 1n, provingTimeS: 600, allowedApps: AllowedApps.ALL },
          inactive: [],
        },
        { address: contracts.vault, source: 'setting' },
        {
          l1ChainId: deployment.l1ChainId,
          rollupVersion: deployment.rollupVersion,
          rollupAddress: contracts.rollup,
          outboxAddress: contracts.outbox,
          inboxAddress: EthAddress.fromString(inbox),
          feeJuiceAddress: EthAddress.fromString(feeAsset),
          governanceAddress: EthAddress.fromString(governance),
        },
        {
          l1Client: publicClient,
          keyStoreManager: new KeystoreManager({ schemaVersion: 1, relayer: { payee, publisher } }),
          blockSource,
          messageSource: { getL1ToL2MessagesBetweenLeafCounts: () => Promise.resolve([]) },
          worldState: {
            getBlockHashMembershipWitnessAtArchive: () => Promise.resolve(undefined),
            getL1ToL2MessageMembershipWitness: () => Promise.resolve(undefined),
          },
          txSource: {
            getTxByHashFromPool: txHash => Promise.resolve(txs.get(txHash.toString())),
            hasTxsInPool: txHashes => Promise.resolve(txHashes.map(txHash => txs.has(txHash.toString()))),
          },
          provingJobs: proverNode,
          prover: proverNode,
          waitForInitialSync: () => Promise.resolve(),
          dateProvider: network.dateProvider,
        },
      );
      try {
        await network.addRequest('execution', { latencyTip: TIP });
        await network.checkpoint();
        relayer.start();
        await retryFastUntil(() => proverNode.requests.length > 0, 'the relayer to ask for a proof', 30);
        expect(proverNode.requests[0].toCheckpoint).toBe(1);
      } finally {
        await relayer.stop();
        await rm(dataDirectory, { recursive: true, force: true, maxRetries: 3 });
      }
    });
  });
});
