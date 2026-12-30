import { EthCheatCodes, FakeBundleBuilder, describeWithAnvil, isAmsterdamTestRun } from '@aztec-labs/ethereum/test';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { RollupWithCheckpoints, TEST_SUBMISSION_WINDOW_MS, TestProofPublisher } from '@aztec-labs/prover-node/test';
import { deployProofForwarder } from '@aztec-labs/relay-deployment';
import { TEST_RELEASE } from '@aztec-labs/relay-deployment/test';
import { DEFAULT_RELAY_PRIORITY_FEE_SETTINGS, RelayFlag } from '@aztec-labs/relay-lib';
import { BlockHeader } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { type Hex, keccak256, parseEther, parseTransaction } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import type { TestOperator } from './test/operator.js';
import { addRelayToL1, deployRelayTarget } from './test/relay_l1.js';
import { TestRelayNetwork, type TestRequest } from './test/relay_network.js';

jest.setTimeout(180_000);

// The rollup takes a proof of the messages that the request is in, so nothing here writes to the Outbox but the proof.
describeWithAnvil('a proof and an exit in one bundle', () => {
  let rollup: RollupWithCheckpoints;
  let network: TestRelayNetwork;
  let operator: TestOperator;
  let builder: FakeBundleBuilder;
  let publisher: TestProofPublisher;
  let dataDirectory: string;
  let request: TestRequest;
  let accounts: EthAddress[];

  beforeEach(async () => {
    rollup = await RollupWithCheckpoints.start(0);
    const { rpcUrl, anvil } = rollup;
    const dateProvider = new ManualDateProvider(rollup.dateProvider.now());
    const cheatCodes = new EthCheatCodes([rpcUrl], dateProvider);
    const l1 = await addRelayToL1({ anvil, rpcUrl, cheatCodes }, await rollup.rollup.getRollupAddresses());
    await deployProofForwarder(l1.client, l1.manifest, TEST_RELEASE);
    // Deployment bids would otherwise make the exit unprofitable for the first proof.
    await cheatCodes.mine(DEFAULT_RELAY_PRIORITY_FEE_SETTINGS.blockCount);
    dateProvider.setTime((await cheatCodes.lastBlockTimestamp()) * 1000);
    network = new TestRelayNetwork(l1, dateProvider, await deployRelayTarget(l1.client), EpochNumber(0));
    await network.blockSource.setInitialHeader(BlockHeader.empty());
    operator = await network.addOperator('alice');

    request = await network.addRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN });
    const { chain } = network;
    await rollup.propose({ epochOutHash: chain.getRoot(), archive: chain.getArchiveRoot(1) });
    await cheatCodes.setAutomine(false, { silent: true });
    dateProvider.setTime((await cheatCodes.lastBlockTimestamp()) * 1000);
    rollup.dateProvider.setTime(dateProvider.now());
    await network.act();

    dataDirectory = await mkdtemp(join(tmpdir(), 'proof-and-exit-'));
    builder = await FakeBundleBuilder.start({ client: l1.publicClient, cheatCodes });
    // One of them is for the proofs that the prover has to send, which do not wait for an exit.
    const keys = [generatePrivateKey(), generatePrivateKey()];
    accounts = keys.map(key => EthAddress.fromString(privateKeyToAddress(key)));
    for (const account of accounts) {
      await cheatCodes.setBalance(account, parseEther('10'));
    }
    publisher = await TestProofPublisher.start({
      chain: rollup,
      builder,
      planner: operator.exitPlanner,
      keys,
      dataDirectory,
      relayVault: l1.contracts.vault,
    });
    // Anvil 1.8.5 charges Amsterdam storage prices in eth_simulateV1 but underestimates them in eth_estimateGas.
    // Give the signed proof enough gas for both the bundle simulation and the mined transaction.
    if (isAmsterdamTestRun()) {
      for (const account of publisher.accounts) {
        account.updateConfig({ gasLimitBufferPercentage: 100 });
      }
    }
  });

  afterEach(async () => {
    await publisher?.stop();
    await builder?.stop();
    await network?.stop();
    await rollup?.stop();
    await rm(dataDirectory, { recursive: true, force: true });
  });

  const submitProof = async () => {
    const { epochNumber: epoch, ...proof } = await rollup.makeProof(1, accounts[0]);
    const outcome = publisher.service.submit({
      id: 'proof',
      epoch,
      startBlock: BlockNumber(1),
      endBlock: BlockNumber(1),
      deadline: new Date(rollup.dateProvider.now() + TEST_SUBMISSION_WINDOW_MS),
      discretionary: { approveCost: () => Promise.resolve({ minimumNew: 1 }) },
      ...proof,
    });
    await retryFastUntil(() => builder.bundles.length > 0, 'a bundle', 30);
    // Not awaited here, since the test has to mine for it to resolve.
    return { outcome, bundle: builder.bundles[0] };
  };

  const getReceipt = (transaction: Hex) =>
    network.l1.publicClient.getTransactionReceipt({ hash: keccak256(transaction) });

  /** Makes the node see the proof that is on L1. */
  const syncProof = async () => {
    await expect(rollup.rollup.getProvenCheckpointNumber()).resolves.toEqual(CheckpointNumber(1));
    network.chain.provenBlock = 1;
    network.blockSource.setProvenBlockNumber(1);
    await network.act();
  };

  it('executes the request in the block of the proof', async () => {
    const { outcome, bundle } = await submitProof();
    expect(bundle.txs).toHaveLength(2);
    await expect(builder.mineHonestly(bundle)).resolves.toHaveLength(2);
    await expect(outcome).resolves.toEqual('published');

    const [proof, exit] = await Promise.all(bundle.txs.map(getReceipt));
    expect([proof.status, exit.status]).toEqual(['success', 'success']);
    expect(exit.blockNumber).toEqual(proof.blockNumber);
    await syncProof();
    await network.mine(6);
    await expect(network.getExecutions(request)).resolves.toMatchObject([{ payee: operator.payee }]);
    await expect(operator.getActions()).resolves.not.toContain('execute');
  });

  /** Lets the first bundle miss its block, and returns the next one. */
  const missFirstBundle = async () => {
    await network.mineOnly();
    await retryFastUntil(() => builder.bundles.length > 1, 'another bundle', 60);
    return builder.bundles[1];
  };

  it('offers both again for the next block if the bundle misses its own', async () => {
    const { outcome, bundle: first } = await submitProof();
    const bundle = await missFirstBundle();
    const getNonces = ({ txs }: { txs: Hex[] }) => txs.map(tx => parseTransaction(tx).nonce);
    expect(getNonces(bundle)).toEqual(getNonces(first));
    expect(BigInt(bundle.blockNumber)).toEqual(BigInt(first.blockNumber) + 1n);
    await expect(builder.mineHonestly(bundle)).resolves.toHaveLength(2);
    await expect(outcome).resolves.toEqual('published');
    await syncProof();
    await network.mine(6);
    await expect(network.getExecutions(request)).resolves.toMatchObject([{ payee: operator.payee }]);
  });

  it('only executes the exit afterwards if the block has the proof without it', async () => {
    const { outcome } = await submitProof();
    const bundle = await missFirstBundle();
    await expect(builder.mine(bundle.txs[0])).resolves.toEqual(['success']);
    await expect(outcome).resolves.toEqual('published');
    await expect(network.isExecuted(request)).resolves.toBe(false);

    await syncProof();
    const { nonce } = parseTransaction(bundle.txs[1]);
    await expect(operator.getSent()).resolves.toMatchObject([{ action: 'execute', nonce }]);
    await network.mine(6);
    await expect(network.getExecutions(request)).resolves.toHaveLength(1);
    expect(builder.bundles).toHaveLength(2);
    const pool = await network.l1.cheatCodes.getTxPoolContents();
    const isOfProver = ({ from }: { from: string }) =>
      accounts.some(account => account.equals(EthAddress.fromString(from)));
    expect(pool.filter(isOfProver)).toEqual([]);
  });
});
