import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { ProofSubmissionCost } from '@aztec-labs/stdlib/interfaces/server';
import { jest } from '@jest/globals';

import { AllowedApps } from './allowed-apps.js';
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

  beforeEach(async () => {
    network = await host.createNetwork();
    prover = network.addParty('prover');
    proverNode = new TestProverJobs(network.chain);
    const { baseFeePerGas } = await network.l1.publicClient.getBlock();
    proverNode.cost = { gasLimit: 3_000_000n, maxFeePerGas: baseFeePerGas!, recordsProof: true };
    alice = await network.addOperator('alice', {
      settlement: { proverIds: [prover] },
      provingJobs: proverNode,
      partialProofs: {
        prover: proverNode,
        config: { proverId: prover, minProfitWei: 1n, provingTimeS: 600, allowedApps: AllowedApps.ALL },
      },
    });
  });

  afterEach(async () => {
    await host.reset();
  });

  /** Adds a request that only rewards a proof, in a checkpoint of its own that is on L1. */
  const addTip = async (): Promise<TestRequest> => {
    const request = await network.addRequest('proof-only', { latencyTip: TIP });
    await network.checkpoint();
    return request;
  };

  /** Asks if the prover can sign a transaction, as it does right before that. */
  const approve = (cost: Partial<ProofSubmissionCost> = {}) =>
    proverNode.requests.at(-1)!.approveCost({ ...proverNode.cost!, ...cost });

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
});
