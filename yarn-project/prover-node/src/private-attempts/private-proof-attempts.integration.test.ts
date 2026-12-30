import { recoverSignedTransactionAddress } from '@aztec-labs/ethereum/blob-tx';
import { getPublicClient } from '@aztec-labs/ethereum/client';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { GUARDED_PROOF_ABI, SUBMISSION_GUARD_ABI } from '@aztec-labs/ethereum/contracts';
import type { L1SignedTransaction, SigningCallback } from '@aztec-labs/ethereum/l1-tx-utils';
import type {
  ExitPlanner,
  GuardedProofPlan,
  IL1BundleStore,
  L1Builder,
  PlannedBundle,
  PlannedProof,
} from '@aztec-labs/ethereum/private-bundles';
import {
  FakeBundleBuilder,
  FakePrivateEndpoint,
  type ReceivedBundle,
  signBundleTransaction,
} from '@aztec-labs/ethereum/test';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { asyncMap } from '@aztec-labs/foundation/async-map';
import { BlockNumber, CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { times, unique } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { ManualDateProvider, Timer } from '@aztec-labs/foundation/timer';
import { createL1BundleStore } from '@aztec-labs/node-lib/factories';
import { deployProofForwarder, deploySubmissionGuard } from '@aztec-labs/relay-deployment';
import { TEST_RELEASE, deployRelayForTests } from '@aztec-labs/relay-deployment/test';
import { RELAY_VAULT_ABI } from '@aztec-labs/relay-lib';
import type {
  ProofCostApproval,
  ProofCostApprovalContext,
  ProofSubmissionCost,
} from '@aztec-labs/stdlib/interfaces/server';
import { jest } from '@jest/globals';
import { mkdtemp, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  type Hex,
  TransactionReceiptNotFoundError,
  type TransactionSerializable,
  TimeoutError as ViemTimeoutError,
  decodeFunctionData,
  encodeFunctionData,
  keccak256,
  pad,
  parseEther,
  parseGwei,
  parseTransaction,
} from 'viem';
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { SUBMIT_EPOCH_PROOF_GAS } from '../gas_constants.js';
import type { PendingProposal } from '../pending-proposals/index.js';
import type { PublishCandidate } from '../proof-publishing-service.js';
import {
  TEST_SUBMISSION_WINDOW_MS,
  TestProofPublisher,
  type TestProofPublisherOptions,
} from '../test/proof_publisher.js';
import { RollupWithCheckpoints } from '../test/rollup_with_checkpoints.js';
import { TestSpendLimit } from '../test/spend_limit.js';
import type { IPrivateProofAttemptStore } from './attempt.js';
import { PUBLIC_RESERVE_MS, type PrivateProofAttemptsDeps } from './private-proof-attempts.js';
import type { ProofRouteConfig } from './proof-offers-config.js';
import { createPrivateProofAttemptStore } from './store.js';

/** Code that returns zero, as a verifier does with a wrong proof. */
const RETURN_FALSE = '0x60206000f3';
/** Code that returns one after a loop that takes about 2,600,000 gas. */
const RETURN_TRUE_SLOWLY = '0x620186a05b6001900380600457600160005260206000f3';
/**
 * Code of an executor with only one request. A call with an address executes it for that payee, and any longer one reads
 * its receipt, with a payment of 1 ETH.
 */
const SINGLE_REQUEST_EXECUTOR =
  '0x36602010601a57600035600055670de0b6b3a7640000600155005b60005460005260015460205260406000f3';
const CHECKPOINTS = 3;
const SLOT_SECONDS = 12;

jest.setTimeout(180_000);

/** Answer of a builder that does not take a bundle. */
const refuse: FakeBundleBuilder['answer'] = ({ id }) => ({
  status: 400,
  body: { jsonrpc: '2.0', id, error: { code: -32602 } },
});

/** The exit of a relayer that never fails to plan one, unless a test says so. */
class TestPlanner implements ExitPlanner {
  public readonly planned: { proof: PlannedProof; bundle: PlannedBundle }[] = [];
  public hasExit = true;
  /** More exits that go after the first one, each from an account of its own. */
  public readonly others: { account: PrivateKeyAccount; to?: Hex; data?: Hex }[] = [];
  public overrides: { to?: Hex; data?: Hex; nonce?: number; maxPriorityFeePerGas?: bigint } = {};
  public before: (signal: AbortSignal) => Promise<void> | void = () => {};
  public account: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
  /** Until when its exits can be offered. */
  public validUntilMs: number | undefined;
  /** The contracts that make a proof depend on its exits, if a test has them. */
  public guarded: { guard: EthAddress; executor: EthAddress } | undefined;
  /** Whether the plans still hold when they are about to be sent. */
  public isConfirmed = true;
  /** The plans that were made, and how many of them are over. */
  public guardedCount = 0;
  public disposedCount = 0;

  public async planGuardedProof(
    proof: PlannedProof & { nonce: number },
    bundle: PlannedBundle,
    signal: AbortSignal,
  ): Promise<GuardedProofPlan | undefined> {
    const { guard, executor } = this.guarded!;
    const payee = EthAddress.random();
    this.overrides = { ...this.overrides, to: executor.toString(), data: pad(payee.toString()) };
    const exits = await this.planExits(proof, bundle, signal);
    if (exits.length === 0) {
      return undefined;
    }
    const [args, minimumNew] = decodeFunctionData({ abi: GUARDED_PROOF_ABI, data: proof.data }).args;
    const plan = {
      targetBlock: bundle.target.number,
      parentHash: bundle.target.parent.hash,
      publisher: proof.sender.toString(),
      payee: payee.toString(),
      proofCallHash: keccak256(proof.data),
      provenBefore: args.end - minimumNew,
      tipDeadline: 0,
      needed: 1n,
      exits: [{ requestId: pad('0x01'), minGasPayment: 1n, weight: 1n }],
    };
    const to = guard.toString();
    this.guardedCount++;
    return {
      proof: {
        to,
        data: encodeFunctionData({ abi: SUBMISSION_GUARD_ABI, functionName: 'submitProof', args: [plan, args] }),
        gasLimit: proof.gasLimit + 200_000n,
      },
      exits,
      check: {
        to,
        data: encodeFunctionData({ abi: SUBMISSION_GUARD_ABI, functionName: 'assertTips', args: [plan] }),
        gasLimit: 200_000n,
      },
      confirm: () => Promise.resolve(this.isConfirmed),
      [Symbol.dispose]: () => void this.disposedCount++,
    };
  }

  public async planExits(proof: PlannedProof, bundle: PlannedBundle, signal: AbortSignal) {
    this.planned.push({ proof, bundle });
    await this.before(signal);
    if (!this.hasExit) {
      return [];
    }
    const { maxFeePerGas } = proof;
    const exit = { data: '0x' as const, nonce: 0, maxFeePerGas, maxPriorityFeePerGas: 0n, ...this.overrides };
    const signed = [
      await signBundleTransaction(this.account, exit),
      ...(await asyncMap(this.others, ({ account, ...call }) => signBundleTransaction(account, { ...exit, ...call }))),
    ];
    const { validUntilMs } = this;
    return signed.map(({ serializedTransaction }) => ({ serializedTransaction, isRecorded: () => true, validUntilMs }));
  }
}

// Uses the real service, publishers, journals and transport, over a real rollup, with stores on disk. Only the builder and
// the planner are fake. Nothing is mined unless a test does it.
describe('private attempts of proofs', () => {
  let chain: RollupWithCheckpoints;
  let client: ViemPublicClient;
  let builder: FakeBundleBuilder;
  let planner: TestPlanner;
  let snapshot: Hex;
  let prover: EthAddress;
  let keys: Hex[];
  let dataDirectory: string;
  let node: TestProofPublisher | undefined;
  let deadline: Date;
  /** What the archiver says that L1 has proven, if it is behind. */
  let syncedCheckpoint: CheckpointNumber | undefined;
  /** Runs once the archiver has read what L1 has proven, and before the node gets it. */
  let onSyncedRead: (() => Promise<void> | void) | undefined;
  /** The relay vault that the node is configured with, if any. */
  let relayVault: EthAddress | undefined;
  /** The costs that a node asked to approve for discretionary proofs. */
  let costs: ProofSubmissionCost[];
  const approveAll = (cost: ProofSubmissionCost) =>
    Promise.resolve(costs.push(cost) > 0 ? { minimumNew: 1 } : undefined);
  /** Settings of the builders, if it is not only one with everything. */
  let builders: L1Builder[] | undefined;
  /** Whether the node has a relayer that prepares exits. */
  let hasPlanner: boolean;
  /** Where the proofs without exits go. */
  let route: Partial<ProofRouteConfig>;
  /** How many L1 blocks can go by before a full proof goes to the public pool. */
  let publicAfterBlocks: number;
  /** What the accounts told the observer of their transactions. */
  let observed: L1SignedTransaction[];

  const startNode = async (
    overrides?: Partial<PrivateProofAttemptsDeps>,
    moreOptions?: Partial<TestProofPublisherOptions>,
  ) => {
    const getSyncedProvenCheckpoint = async () => {
      const proven = syncedCheckpoint ?? (await getProven());
      await onSyncedRead?.();
      return proven;
    };
    const options = {
      chain,
      builder,
      builders,
      planner: hasPlanner ? planner : undefined,
      route: { proverNodeFullProofPublicAfterBlocks: publicAfterBlocks, ...route },
      keys,
      dataDirectory,
      relayVault,
      overrides,
      getSyncedProvenCheckpoint,
      l1TxObserver: { onSigned: (tx: L1SignedTransaction) => void observed.push(tx) },
      ...moreOptions,
    };
    return (node = await TestProofPublisher.start(options));
  };

  const restartNode = async (
    overrides?: Partial<PrivateProofAttemptsDeps>,
    options?: Partial<TestProofPublisherOptions>,
  ) => {
    await node!.stop();
    return await startNode(overrides, options);
  };

  const makeCandidate = async (
    length = CHECKPOINTS,
    overrides: Partial<PublishCandidate> = {},
  ): Promise<PublishCandidate> => {
    const { epochNumber: epoch, ...proof } = await chain.makeProof(length, prover);
    return {
      id: `proof-of-${length}`,
      epoch,
      startBlock: BlockNumber(1),
      endBlock: BlockNumber(length),
      deadline,
      ...proof,
      kind: overrides.discretionary ? 'partial' : 'full',
      ...overrides,
    };
  };

  const submit = async (length?: number, overrides?: Partial<PublishCandidate>) => {
    const candidate = await makeCandidate(length, overrides);
    // Not awaited here, since a test has to mine for it to resolve.
    return { outcome: node!.service.submit(candidate), candidate };
  };

  /** Makes a proof that says to be of another epoch. The rollup only has one, and takes a proof of it per prover. */
  const makeOfEpoch = async (epoch: number, overrides: Partial<PublishCandidate> = {}) => {
    prover = EthAddress.random();
    const id = `epoch-${epoch}`;
    return await makeCandidate(CHECKPOINTS, { id, epoch: EpochNumber(epoch), kind: 'full', ...overrides });
  };

  const submitOfEpoch = async (epoch: number, overrides?: Partial<PublishCandidate>) => {
    const candidate = await makeOfEpoch(epoch, overrides);
    return { outcome: node!.service.submit(candidate), candidate };
  };

  const waitForBundle = async (): Promise<ReceivedBundle> => {
    await retryFastUntil(() => builder.bundles.length > 0, 'a bundle', 30);
    return builder.bundles[0];
  };

  const getPool = async (address: EthAddress) =>
    (await chain.cheatCodes.getTxPoolContents()).filter(({ from }) => EthAddress.fromString(from).equals(address));

  /** Waits for the ordinary transaction, which is in the public pool. Less than what the slots of an attempt last. */
  const waitForOrdinary = async (account = node!.accounts[0]) => {
    const address = account.getSenderAddress();
    await retryFastUntil(async () => (await getPool(address)).length > 0, 'the ordinary transaction', 20);
    const [transaction] = await getPool(address);
    return transaction;
  };

  const mine = () => chain.cheatCodes.evmMine();
  const getProven = () => chain.rollup.getProvenCheckpointNumber();
  const getNonce = (address: EthAddress) =>
    chain.client.getTransactionCount({ address: address.toString(), blockTag: 'latest' });
  const getStatus = (transaction: Hex) =>
    chain.client.getTransactionReceipt({ hash: keccak256(transaction) }).then(
      ({ status }) => status,
      () => undefined,
    );
  const waitForNoPending = () => retryFastUntil(() => node!.attempts.getPending().length === 0, 'the nonce to be used');

  /**
   * Waits until a full proof waits for the next L1 block, and mines it. Not for a proof that goes the ordinary way at
   * once: this block can have its transaction already.
   */
  const passBlock = async (epoch = 0) => {
    const progress: Map<string, unknown> = Reflect.get(node!.attempts, 'progress');
    await retryFastUntil(() => progress.has(`epoch:${epoch}:full`), 'the proof to wait for a block', 20);
    await mine();
  };

  const waitForBundles = (count: number) =>
    retryFastUntil(() => builder.bundles.length >= count, `${count} bundles`, 30);

  const getNonces = () => builder.bundles.map(({ txs }) => parseTransaction(txs[0]).nonce);

  /** Makes the next exits come from another account, as a relayer does while one is in a bundle that can still land. */
  const changeExitAccount = async () => {
    planner.account = privateKeyToAccount(generatePrivateKey());
    await chain.cheatCodes.setBalance(EthAddress.fromString(planner.account.address), parseEther('10'));
  };

  /** Checks that the ordinary transaction can only be mined instead of the one in the bundle. */
  const expectReplacement = async () => {
    const [{ proof }] = planner.planned;
    const ordinary = await waitForOrdinary(getPlannedAccount());
    expect(Number(ordinary.nonce)).toEqual(0);
    expect(BigInt(ordinary.maxFeePerGas!)).toBeGreaterThan(proof.maxFeePerGas);
    expect(BigInt(ordinary.maxPriorityFeePerGas!)).toBeGreaterThan(proof.maxPriorityFeePerGas);
    return ordinary;
  };

  /** Returns the account of the first attempt. */
  const getPlannedAccount = () =>
    node!.accounts.find(account => account.getSenderAddress().equals(planner.planned[0].proof.sender))!;

  /** Checks that no account sends anything after some more L1 blocks. */
  const expectNothingSent = async () => {
    for (let i = 0; i < 3; i++) {
      await sleep(500);
      const pools = await Promise.all(node!.accounts.map(account => getPool(account.getSenderAddress())));
      expect(pools.flat()).toEqual([]);
      await mine();
    }
  };

  beforeAll(async () => {
    chain = await RollupWithCheckpoints.start(CHECKPOINTS);
    client = getPublicClient({ l1RpcUrls: [chain.rpcUrl], l1ChainId: foundry.id });
  });

  afterAll(async () => {
    await chain?.stop();
  });

  beforeEach(async () => {
    const { cheatCodes, dateProvider } = chain;
    snapshot = await cheatCodes.rpcCall('evm_snapshot', []);
    await cheatCodes.setAutomine(false, { silent: true });
    dataDirectory = await mkdtemp(join(tmpdir(), 'private-attempts-'));
    builder = await FakeBundleBuilder.start({ client, cheatCodes });
    planner = new TestPlanner();
    prover = EthAddress.random();
    syncedCheckpoint = undefined;
    onSyncedRead = undefined;
    relayVault = undefined;
    costs = [];
    builders = undefined;
    hasPlanner = true;
    route = {};
    publicAfterBlocks = 1;
    observed = [];
    keys = [generatePrivateKey()];
    await cheatCodes.setBalance(EthAddress.fromString(planner.account.address), parseEther('10'));
    dateProvider.setTime(Number((await client.getBlock()).timestamp) * 1000);
    deadline = new Date(dateProvider.now() + TEST_SUBMISSION_WINDOW_MS);
    await fund();
  });

  afterEach(async () => {
    await node?.stop();
    node = undefined;
    await builder.stop();
    await rm(dataDirectory, { recursive: true });
    await chain.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
    await chain.cheatCodes.setAutomine(true, { silent: true });
    await chain.cheatCodes.rpcCall('evm_revert', [snapshot]);
  });

  const fund = async () => {
    for (const key of keys) {
      const address = EthAddress.fromString(privateKeyToAccount(key).address);
      await chain.cheatCodes.setBalance(address, parseEther('10'));
    }
  };

  /**
   * Deploys the contracts that record proofs, which the nodes that start after it use, and the guard for those that need
   * their exits if a test wants it. Each contract takes an L1 block.
   */
  const deployForwarder = async ({ withGuard = false } = {}): Promise<EthAddress> => {
    await chain.cheatCodes.setAutomine(true, { silent: true });
    const relay = await deployRelayForTests(chain.client, { rollup: chain.rollupAddress });
    const manifest = await deployProofForwarder(chain.client, relay, TEST_RELEASE);
    const { proofForwarder } = manifest;
    if (withGuard) {
      const { submissionGuard } = await deploySubmissionGuard(chain.client, manifest, TEST_RELEASE);
      planner.guarded = { guard: submissionGuard!, executor: manifest.executors[0].address };
    }
    await chain.cheatCodes.setAutomine(false, { silent: true });
    chain.dateProvider.setTime(Number((await client.getBlock()).timestamp) * 1000);
    deadline = new Date(chain.dateProvider.now() + TEST_SUBMISSION_WINDOW_MS);
    relayVault = manifest.vault;
    return proofForwarder!;
  };

  /** Ends the epoch on L1, so that a proof of its checkpoints counts as one of the whole epoch. */
  const endEpoch = async () => {
    const end = await chain.rollup.getTimestampForSlot(SlotNumber(DefaultL1ContractsConfig.aztecEpochDuration));
    await chain.cheatCodes.warp(Number(end), { silent: true });
    deadline = new Date(chain.dateProvider.now() + TEST_SUBMISSION_WINDOW_MS);
  };

  describe('when the block has the proof', () => {
    beforeEach(() => startNode());

    it('publishes the proof and the exit in one block, and sends nothing else', async () => {
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      await expect(builder.mineHonestly(bundle)).resolves.toHaveLength(2);
      await expect(outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      const [proof, exit] = await Promise.all(
        bundle.txs.map(tx => chain.client.getTransactionReceipt({ hash: keccak256(tx) })),
      );
      expect(exit.blockHash).toEqual(proof.blockHash);
      expect(exit.transactionIndex).toBeGreaterThan(proof.transactionIndex);
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      expect(node!.attempts.getPending()).toEqual([]);
      expect(builder.bundles).toHaveLength(1);
    });

    it('publishes the proof alone if the exit fails', async () => {
      planner.overrides = { to: chain.rollup.address, data: '0x12345678' };
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      await expect(builder.mineHonestly(bundle)).resolves.toEqual([keccak256(bundle.txs[0])]);
      await expect(outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
    });

    it('publishes the proof once with the exits that work, if one of three does not any more', async () => {
      const accounts = times(2, () => privateKeyToAccount(generatePrivateKey()));
      for (const { address } of accounts) {
        await chain.cheatCodes.setBalance(EthAddress.fromString(address), parseEther('10'));
      }
      planner.others.push(
        { account: accounts[0], to: chain.rollup.address, data: '0x12345678' },
        { account: accounts[1] },
      );
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      expect(bundle.txs).toHaveLength(4);
      const [proof, first, , last] = bundle.txs.map(tx => keccak256(tx));
      await expect(builder.mineHonestly(bundle)).resolves.toEqual([proof, first, last]);
      await expect(outcome).resolves.toEqual('published');
      expect(node!.attempts.getPending()).toEqual([]);
      await expectNothingSent();
      expect(builder.bundles).toHaveLength(1);
      await expect(getNonce(node!.accounts[0].getSenderAddress())).resolves.toEqual(1);
    });

    it('publishes the proof if the exit is mined before it', async () => {
      planner.overrides = { maxPriorityFeePerGas: 10n ** 9n };
      const { outcome } = await submit();
      const [proof, exit] = (await waitForBundle()).txs;
      await builder.mine(exit);
      await builder.mine(proof);
      await expect(outcome).resolves.not.toEqual('failed');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      await expect(getNonce(node!.accounts[0].getSenderAddress())).resolves.toEqual(1);
    });

    it.each([
      ['answers late', () => sleep(2000).then(() => undefined)],
      ['never answers', () => undefined],
      ['answers something else', () => ({ status: 500, body: 'Not now' })],
    ])('publishes it if the endpoint %s', async (_, answer) => {
      builder.answer = answer;
      const { outcome } = await submit();
      await builder.mineHonestly(await waitForBundle());
      await expect(outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
    });
  });

  it('does not send the proof again if its receipt cannot be read once it is mined', async () => {
    await endEpoch();
    // The first read is the one that finds out that it is mined.
    const read = new Set<Hex>();
    const getTransactionReceipt: ViemPublicClient['getTransactionReceipt'] = async args => {
      const receipt = await client.getTransactionReceipt(args);
      if (read.has(args.hash)) {
        throw new Error('No connection');
      }
      read.add(args.hash);
      return receipt;
    };
    await startNode({ client: { ...client, getTransactionReceipt } });
    const { outcome } = await submit();
    await builder.mineHonestly(await waitForBundle());
    await expect(outcome).resolves.not.toEqual('failed');
    await expect(getProven()).resolves.toEqual(CHECKPOINTS);
    await expect(getNonce(node!.accounts[0].getSenderAddress())).resolves.toEqual(1);
    await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
  });

  describe('with several builders', () => {
    let others: FakeBundleBuilder[];

    beforeEach(async () => {
      others = [await FakeBundleBuilder.start(), await FakeBundleBuilder.start()];
      const [b, c] = others;
      builders = [builder.getSettings({ id: 'A' }), b.getSettings({ id: 'B' }), c.getSettings({ id: 'C' })];
    });

    afterEach(() => Promise.all(others.map(other => other.stop())));

    it('publishes the proof from any of them, though the others refuse it or do not answer', async () => {
      const [refusing, silent] = others;
      refusing.answer = refuse;
      silent.answer = () => undefined;
      await startNode();
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      await builder.mineHonestly(bundle);
      await expect(outcome).resolves.toEqual('published');
      expect([...refusing.bundles, ...silent.bundles]).toEqual([bundle, bundle]);
      expect(planner.planned).toMatchObject([{ bundle: { endpointIds: ['A', 'B', 'C'] } }]);
    });

    it('notices the block with the proof without waiting for the answers', async () => {
      [builder, ...others].forEach(each => (each.answer = () => undefined));
      await startNode();
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      const timer = new Timer();
      await builder.mineHonestly(bundle);
      await expect(outcome).resolves.toEqual('published');
      // The requests last 3 seconds.
      expect(timer.ms()).toBeLessThan(2500);
    });

    it('follows the proof after a restart with other builders, and offers it to none', async () => {
      await endEpoch();
      await startNode();
      await submit();
      const bundle = await waitForBundle();
      builders = [others[0].getSettings({ id: 'D' })];
      const before = others[0].bundles.length;
      await restartNode();
      expect(node!.attempts.getPending()).toHaveLength(1);
      const { outcome } = await submit();
      await mine();
      await expectReplacement();
      // Or the ordinary one would keep the private one out of the pool of anvil.
      await chain.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      await expect(builder.mine(bundle.txs[0])).resolves.toEqual(['success']);
      await expect(outcome).resolves.toEqual('already-submitted');
      await waitForNoPending();
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      await expect(getNonce(node!.accounts[0].getSenderAddress())).resolves.toEqual(1);
      expect(others[0].bundles).toHaveLength(before);
    });

    it('sends the proof the ordinary way, and prepares no exits, if none can have both', async () => {
      builders = [builder.getSettings({ uses: ['proof', 'exit'] })];
      await startNode();
      const { outcome } = await submit();
      await waitForOrdinary();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(planner.planned).toEqual([]);
      expect(builder.requests).toEqual([]);
    });
  });

  describe('of proofs without exits', () => {
    let endpoint: FakePrivateEndpoint;

    beforeEach(async () => {
      hasPlanner = false;
      endpoint = await FakePrivateEndpoint.start(async tx => {
        await builder.mine(tx);
      });
    });

    afterEach(() => endpoint.stop());

    const routes: ['protect' | 'builders', string][] = [
      ['protect', 'the private RPC'],
      ['builders', 'the builders'],
    ];

    const useRoute = (type: 'protect' | 'builders') => {
      const proverNodePrivateRpcUrl = type === 'protect' ? new SecretValue(endpoint.url) : undefined;
      route = { proverNodeProofRoute: type, proverNodePrivateRpcUrl };
    };

    const countRequests = () => endpoint.requests.length + builder.requests.length;

    /** Waits for the proof, which has to be the only transaction in what is sent. */
    const waitForProof = async (): Promise<Hex> => {
      await retryFastUntil(() => countRequests() > 0, 'the proof', 30);
      expect(countRequests()).toEqual(1);
      const transactions = [...endpoint.transactions, ...builder.bundles.flatMap(({ txs }) => txs)];
      expect(transactions).toHaveLength(1);
      return transactions[0];
    };

    it.each(routes)('publishes one through %s of a prover without a relayer', async type => {
      useRoute(type);
      endpoint.behavior = 'drops';
      await startNode();
      const { outcome } = await submit();
      const proof = await waitForProof();
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      const target = (await client.getBlockNumber({ cacheTime: 0 })) + 1n;
      const [offer] = type === 'protect' ? endpoint.requests[0].params : builder.bundles;
      expect(BigInt('maxBlockNumber' in offer ? offer.maxBlockNumber : offer.blockNumber)).toEqual(target);
      await expect(builder.mine(proof)).resolves.toEqual(['success']);
      await expect(outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      await expect(getNonce(node!.accounts[0].getSenderAddress())).resolves.toEqual(1);
      expect(countRequests()).toEqual(1);
    });

    it.each(routes)('replaces a mandatory one after a miss of %s', async type => {
      useRoute(type);
      endpoint.behavior = 'drops';
      await startNode();
      const { outcome } = await submit();
      await waitForProof();
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      await mine();
      expect(Number((await waitForOrdinary()).nonce)).toEqual(0);
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(countRequests()).toEqual(1);
    });

    it('offers nothing after a restart with the public route, and replaces what it offered before', async () => {
      useRoute('protect');
      endpoint.behavior = 'drops';
      await startNode();
      await submit();
      await waitForProof();
      route = {};
      await restartNode();
      expect(node!.attempts.getPending()).toHaveLength(1);
      const { outcome } = await submit();
      expect(Number((await waitForOrdinary()).nonce)).toEqual(0);
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(countRequests()).toEqual(1);
    });

    it('waits for the block of an offer from before a restart with another route', async () => {
      useRoute('protect');
      endpoint.behavior = 'drops';
      await startNode();
      await submit();
      await waitForProof();
      useRoute('builders');
      await restartNode();
      const { outcome } = await submit();
      await sleep(1000);
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      await mine();
      expect(Number((await waitForOrdinary()).nonce)).toEqual(0);
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(countRequests()).toEqual(1);
    });

    it('sends one the ordinary way if there is not enough of the window left', async () => {
      useRoute('protect');
      await startNode();
      const { outcome } = await submit(CHECKPOINTS, {
        deadline: new Date(chain.dateProvider.now() + 100_000),
      });
      await waitForOrdinary();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(countRequests()).toEqual(0);
    });

    it('goes only to the private RPC if the relayer has no exit for it', async () => {
      useRoute('protect');
      hasPlanner = true;
      planner.hasExit = false;
      await startNode();
      const { outcome } = await submit();
      await expect(outcome).resolves.toEqual('published');
      expect(planner.planned).toHaveLength(1);
      expect(endpoint.requests).toHaveLength(1);
      expect(builder.requests).toEqual([]);
    });

    it('goes only to the builders if the relayer has an exit for it', async () => {
      useRoute('protect');
      hasPlanner = true;
      await startNode();
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      expect(bundle.txs).toHaveLength(2);
      await builder.mineHonestly(bundle);
      await expect(outcome).resolves.toEqual('published');
      expect(endpoint.requests).toEqual([]);
    });
  });

  describe('with an observer of the transactions', () => {
    let endpoint: FakePrivateEndpoint;

    beforeEach(async () => {
      endpoint = await FakePrivateEndpoint.start(async tx => {
        await builder.mine(tx);
      });
      endpoint.behavior = 'drops';
      route = { proverNodeProofRoute: 'protect', proverNodePrivateRpcUrl: new SecretValue(endpoint.url) };
      await startNode();
    });

    afterEach(() => endpoint.stop());

    it.each([
      { hasExit: true, channel: 'bundle' },
      { hasExit: false, channel: 'private' },
    ])('says what a proof is for and that it goes in a $channel channel', async ({ hasExit, channel }) => {
      planner.hasExit = hasExit;
      const { outcome } = await submit();
      await retryFastUntil(() => endpoint.requests.length + builder.bundles.length > 0, 'the proof', 30);
      const [transaction] = [...endpoint.transactions, ...builder.bundles.flatMap(({ txs }) => txs)];
      const sender = node!.accounts[0].getSenderAddress();
      const first = { sender, nonce: 0, hash: keccak256(transaction), channel, purpose: 'mandatory_proof' };
      expect(observed).toEqual([first]);

      await mine();
      const { hash } = await waitForOrdinary();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(observed).toEqual([first, { ...first, hash, channel: 'public' }]);
    });
  });

  describe('when there is no attempt', () => {
    const expectOrdinary = async (waitsForBlock = false) => {
      const { outcome } = await submit();
      if (waitsForBlock) {
        await passBlock();
      }
      await waitForOrdinary();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      expect(builder.requests).toEqual([]);
    };

    it('sends a partial proof without an exit, and still offers a longer one that has one', async () => {
      await startNode();
      planner.hasExit = false;
      const first = await submit(1, { kind: 'partial' });
      await waitForOrdinary();
      await mine();
      await expect(first.outcome).resolves.toEqual('published');
      expect(builder.requests).toEqual([]);

      planner.hasExit = true;
      const second = await submit(CHECKPOINTS, { kind: 'partial' });
      await builder.mineHonestly(await waitForBundle());
      await expect(second.outcome).resolves.toEqual('published');
    });

    it('sends the proof if nobody prepares exits', async () => {
      node = await TestProofPublisher.start({ chain, builder, keys, dataDirectory });
      await expectOrdinary();
    });

    it('sends the proof if the planner fails', async () => {
      planner.before = () => Promise.reject(new Error('No exits today'));
      await startNode();
      await expectOrdinary();
    });

    it('sends the proof if no exit is ready', async () => {
      planner.before = () => new Promise(() => {});
      await startNode();
      await expectOrdinary();
    });

    it('sends the proof if there is not enough of the window left', async () => {
      deadline = new Date(chain.dateProvider.now() + 100_000);
      await startNode();
      await expectOrdinary();
      expect(planner.planned).toEqual([]);
    });

    it.each([
      ['with the usual gas', 5_000_000n, 20],
      // Enough for the account to be chosen, and not for the transaction once its gas is known.
      ['with much more gas than usual', 8_000_000n, 900],
    ])(
      'offers nothing if the account could not pay for the ordinary transaction afterwards, %s',
      async (_, affordableGas, gasLimitBufferPercentage) => {
        await startNode();
        const [account] = node!.accounts;
        account.updateConfig({ gasLimitBufferPercentage });
        const { maxFeePerGas } = await account.getFeesPerGas();
        await chain.cheatCodes.setBalance(account.getSenderAddress(), affordableGas * maxFeePerGas);
        await expectOrdinary(true);
        expect(planner.planned).toEqual([]);
      },
    );

    it('sends the proof again with the next nonce and more gas if it runs out of gas in a block', async () => {
      node = await TestProofPublisher.start({ chain, builder, keys, dataDirectory });
      const { outcome } = await submit();
      const first = await waitForOrdinary();
      await chain.cheatCodes.etch(await chain.getVerifier(), RETURN_TRUE_SLOWLY);
      await mine();
      await expect(getNonce(node.accounts[0].getSenderAddress())).resolves.toEqual(1);
      await expect(getProven()).resolves.toEqual(0);

      const second = await waitForOrdinary();
      expect(Number(second.nonce)).toEqual(Number(first.nonce) + 1);
      expect(BigInt(second.gas!)).toBeGreaterThan(BigInt(first.gas!));
      expect(second.input).toEqual(first.input);
      await mine();
      await expect(outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
    });

    it('does not start if a store cannot be read, and closes the other', async () => {
      const store = await createPrivateProofAttemptStore({ dataDirectory, dataStoreMapSizeKb: 10_000 });
      const close = jest.spyOn(store, 'close');
      const starting = startNode({
        openAttemptStore: () => Promise.resolve(store),
        openBundleStore: () => Promise.reject(new Error('Wrong version')),
      });
      await expect(starting).rejects.toThrow('Wrong version');
      expect(close).toHaveBeenCalled();
    });

    it('sends the proof from any account if the bundle cannot be recorded, also after a restart', async () => {
      const openBundleStore = async (): Promise<IL1BundleStore> => {
        const store = await createL1BundleStore({ dataDirectory, dataStoreMapSizeKb: 10_000 });
        store.saveBundles = () => Promise.reject(new Error('Disk full'));
        return store;
      };
      await startNode({ openBundleStore });
      const { outcome } = await submit(1);
      await retryFastUntil(() => planner.planned.length > 0, 'the exit to be asked for');
      await passBlock();
      await waitForOrdinary();
      expect(planner.planned).toHaveLength(1);

      await restartNode();
      await expect(outcome).resolves.not.toEqual('published');
      expect(node!.attempts.getPending()).toEqual([]);
      await chain.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      await expectOrdinary();
      expect(planner.planned).toHaveLength(1);
    });

    it('sends the proof if the attempt cannot be recorded', async () => {
      const openAttemptStore = async (): Promise<IPrivateProofAttemptStore> => {
        const store = await createPrivateProofAttemptStore({ dataDirectory, dataStoreMapSizeKb: 10_000 });
        store.save = () => Promise.reject(new Error('Disk full'));
        return store;
      };
      await startNode({ openAttemptStore });
      await expectOrdinary(true);
    });
  });

  describe('after a miss', () => {
    beforeEach(() => startNode());

    it('waits for the target block even if the endpoint refuses the bundle', async () => {
      builder.answer = refuse;
      const { outcome } = await submit();
      const [proof] = (await waitForBundle()).txs;
      await sleep(1000);
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      await mine();
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      await expect(builder.mine(proof)).resolves.toEqual([undefined]);
      await waitForNoPending();
    });

    it('replaces it once the target block passes, and only then', async () => {
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      await mine();
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      await expect(builder.mine(...bundle.txs)).resolves.toEqual([undefined, 'success']);
      await expect(getNonce(node!.accounts[0].getSenderAddress())).resolves.toEqual(1);
    });

    it('sends nothing to the pool when the endpoint does not answer in time, until the target block passes', async () => {
      builder.answer = () => undefined;
      const { outcome } = await submit();
      await waitForBundle();
      // Longer than any wait for the endpoint, and shorter than the slot of the target block.
      await sleep(4500);
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      await mine();
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(builder.bundles).toHaveLength(1);
    });

    it('neither replaces it nor offers it again while the slots have no block, since it is still for the next one', async () => {
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      const targetMs = Number(planner.planned[0].bundle.target.timestamp) * 1000;
      for (let i = 1; i <= 3; i++) {
        chain.dateProvider.setTime(targetMs + i * SLOT_SECONDS * 1000 + 5000);
        await sleep(500);
      }
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      expect(builder.bundles).toHaveLength(1);
      await builder.mineHonestly(bundle);
      await expect(outcome).resolves.toEqual('published');
    });

    it('does not send the proof twice if the private transaction is mined instead of the ordinary one', async () => {
      await endEpoch();
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      await mine();
      await expectReplacement();
      await chain.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      await expect(builder.mine(...bundle.txs)).resolves.toEqual(['success', 'success']);
      await expect(outcome).resolves.toEqual('already-submitted');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      await expect(getNonce(node!.accounts[0].getSenderAddress())).resolves.toEqual(1);
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
    });

    it('sends the proof if only the exit is mined', async () => {
      const { outcome } = await submit();
      const [, exit] = (await waitForBundle()).txs;
      await expect(builder.mine(exit)).resolves.toEqual(['success']);
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
    });

    it('sends the proof again with the next nonce if the private transaction reverts', async () => {
      const verifier = await chain.getVerifier();
      const { outcome } = await submit();
      const [proof] = (await waitForBundle()).txs;
      const code = await chain.client.getCode({ address: verifier.toString() });
      await chain.cheatCodes.etch(verifier, RETURN_FALSE);
      const mined = builder.mine(proof);
      await expect(mined).resolves.toEqual(['reverted']);
      await chain.cheatCodes.etch(verifier, code!);
      // The gas estimate of the first try could have seen the wrong verifier.
      const ordinary = await waitForOrdinary();
      expect(Number(ordinary.nonce)).toEqual(1);
      await mine();
      await expect(outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
    });

    it('sends a longer proof as soon as there is one', async () => {
      const shorter = await submit(1);
      await waitForBundle();
      const longer = await submit(CHECKPOINTS);
      await expect(shorter.outcome).resolves.toEqual('superseded');
      await mine();
      await expectReplacement();
      await mine();
      await expect(longer.outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      expect(builder.bundles).toHaveLength(1);
    });

    it('sends nothing if another prover has proven the same meanwhile', async () => {
      const { outcome } = await submit(1, { kind: 'partial' });
      await waitForBundle();
      const data = await chain.encodeProofOfOthers(CHECKPOINTS);
      await chain.client.sendTransaction({ to: chain.rollup.address, data, gas: 5_000_000n });
      await mine();
      await expect(outcome).resolves.toEqual('superseded');
      await expectNothingSent();
      expect(node!.attempts.getPending()).toHaveLength(1);
    });

    it('drops a proof that was withdrawn during the attempt', async () => {
      const { outcome, candidate } = await submit();
      await waitForBundle();
      node!.service.withdraw(candidate.id);
      await mine();
      await expect(outcome).resolves.toEqual('withdrawn');
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      expect(node!.attempts.getPending()).toHaveLength(1);

      const again = await submit(CHECKPOINTS, { id: 'again' });
      await expectReplacement();
      await mine();
      await expect(again.outcome).resolves.toEqual('published');
      expect(builder.bundles).toHaveLength(1);
    });

    it('uses any account if the one of the attempt cannot pay and the window is about to close', async () => {
      await node!.stop();
      keys.push(generatePrivateKey());
      await fund();
      await startNode();
      const { outcome } = await submit();
      await waitForBundle();
      const { sender } = planner.planned[0].proof;
      const other = node!.accounts.find(account => !account.getSenderAddress().equals(sender))!;
      await chain.cheatCodes.setBalance(sender, 0n);
      chain.dateProvider.setTime(deadline.getTime() - 60_000);
      await mine();
      await waitForOrdinary(other);
      await mine();
      await expect(outcome).resolves.toEqual('published');
    });
  });

  describe('after several misses of a proof that has to be sent', () => {
    const expectEmptyPools = async () => {
      const pools = await Promise.all(node!.accounts.map(account => getPool(account.getSenderAddress())));
      expect(pools.flat()).toEqual([]);
    };

    /** Waits for the offer of each of the next blocks, and mines it without the proof. */
    const missBlocks = async (count: number, first = builder.bundles.length + 1) => {
      for (let i = first; i < first + count; i++) {
        await waitForBundles(i);
        await expectEmptyPools();
        await mine();
      }
    };

    beforeEach(() => {
      publicAfterBlocks = 4;
      route = { proverNodeProofRoute: 'builders' };
    });

    it.each([
      ['with an exit', true, 'public'],
      ['alone', false, 'builders'],
    ] as const)('sends a full one alone to the pool after the blocks that are set, %s', async (_, hasExit, type) => {
      route = { proverNodeProofRoute: type };
      planner.hasExit = hasExit;
      await startNode();
      const { outcome } = await submit();
      await missBlocks(4, 1);
      await expectReplacement();
      const ordinary = await waitForOrdinary();
      const signed = planner.planned.map(({ proof }) => proof.maxFeePerGas);
      expect(signed.every(fee => fee < BigInt(ordinary.maxFeePerGas!))).toBe(true);
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(getNonces()).toEqual([0, 0, 0, 0]);
      expect(builder.bundles.map(({ blockNumber }) => BigInt(blockNumber))).toEqual(
        times(4, i => BigInt(builder.bundles[0].blockNumber) + BigInt(i)),
      );
    });

    it('publishes a full one in a later block, with its exit', async () => {
      await startNode();
      const { outcome } = await submit();
      await missBlocks(3, 1);
      await waitForBundles(4);
      await expect(builder.mineHonestly(builder.bundles[3])).resolves.toHaveLength(2);
      await expect(outcome).resolves.toEqual('published');
      await waitForNoPending();
      await expectNothingSent();
      expect(builder.bundles).toHaveLength(4);
    });

    it('does not count slots without a block for a full one', async () => {
      publicAfterBlocks = 2;
      await startNode();
      await submit();
      await waitForBundle();
      const targetMs = Number(planner.planned[0].bundle.target.timestamp) * 1000;
      for (let i = 0; i < 4; i++) {
        chain.dateProvider.setTime(targetMs + i * SLOT_SECONDS * 1000 + 5000);
        await sleep(300);
      }
      await missBlocks(1, 1);
      await waitForBundles(2);
      await expectEmptyPools();
      await mine();
      await waitForOrdinary();
    });

    it('counts the blocks in which the endpoint does not work for a full one, and goes on after a restart', async () => {
      builder.answer = () => undefined;
      await startNode();
      await submit();
      await missBlocks(2, 1);
      await restartNode();
      const { outcome } = await submit();
      await waitForBundles(3);
      await mine();
      await waitForBundles(4);
      await expectEmptyPools();
      await mine();
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(builder.bundles).toHaveLength(4);
    });

    it('counts the blocks for which it could make no offer, also after a restart', async () => {
      await startNode();
      const [account] = node!.accounts;
      const address = account.getSenderAddress();
      // Enough for the proof, and not for the transaction that would replace it.
      await chain.cheatCodes.setBalance(address, 5_000_000n * (await account.getFeesPerGas()).maxFeePerGas);
      const progress = () => Reflect.get(node!.attempts, 'progress').size > 0;
      await submit();
      await retryFastUntil(progress, 'the first block to be saved');
      await mine();
      await mine();
      await restartNode();
      const { outcome } = await submit();
      await sleep(500);
      await expectEmptyPools();
      await mine();
      await sleep(500);
      await expectEmptyPools();
      await mine();
      await waitForOrdinary();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(builder.requests).toEqual([]);
    });

    it('goes on in public with a full one that already went there, also after a restart', async () => {
      publicAfterBlocks = 1;
      await startNode();
      await submit();
      await missBlocks(1, 1);
      await expectReplacement();
      await chain.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      publicAfterBlocks = 100;
      await restartNode();
      const { outcome } = await submit();
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(builder.bundles).toHaveLength(1);
    });

    it('sends a full one to the pool when its deadline is close, and not before', async () => {
      const reserveMs = 120_000;
      await startNode();
      const { outcome } = await submit();
      await waitForBundle();
      chain.dateProvider.setTime(deadline.getTime() - reserveMs - 60_000);
      await missBlocks(1, 1);
      await waitForBundles(2);
      await expectEmptyPools();
      chain.dateProvider.setTime(deadline.getTime() - reserveMs + 1000);
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
    });

    it('never sends a partial one to the pool, whatever the blocks and the time that are left', async () => {
      publicAfterBlocks = 1;
      await startNode();
      deadline = new Date(chain.dateProvider.now() + 60_000);
      const { outcome } = await submit(CHECKPOINTS, { kind: 'partial' });
      await missBlocks(3, 1);
      await waitForBundles(4);
      await expectEmptyPools();
      await builder.mineHonestly(builder.bundles[3]);
      await expect(outcome).resolves.toEqual('published');
      expect(getNonces()).toEqual([0, 0, 0, 0]);
    });

    it('offers a partial one that its account can pay for, though not for more than that', async () => {
      await startNode();
      const [account] = node!.accounts;
      const { maxFeePerGas } = await account.getFeesPerGas();
      await chain.cheatCodes.setBalance(account.getSenderAddress(), 5_000_000n * maxFeePerGas);
      const { outcome } = await submit(CHECKPOINTS, { kind: 'partial' });
      await builder.mineHonestly(await waitForBundle());
      await expect(outcome).resolves.toEqual('published');
    });

    it('counts the blocks of a full one apart from those of a partial one of the same length', async () => {
      publicAfterBlocks = 2;
      await startNode();
      const partial = await submit(CHECKPOINTS, { id: 'partial', kind: 'partial' });
      await missBlocks(3, 1);
      await waitForBundles(4);
      node!.service.withdraw(partial.candidate.id);
      const { outcome } = await submit();
      await sleep(500);
      await mine();
      await missBlocks(2, 5);
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
    });

    it('still offers a full one after another prover proves the epoch, and no partial one', async () => {
      await startNode();
      await submit();
      await waitForBundle();
      const data = await chain.encodeProofOfOthers(CHECKPOINTS);
      await chain.client.sendTransaction({ to: chain.rollup.address, data, gas: 5_000_000n });
      await mine();
      node!.service.onChainProven(BlockNumber(CHECKPOINTS));
      await waitForBundles(2);
      await mine();
      await waitForBundles(3);
    });

    it('makes no second offer for a height after a reorg of the block before it', async () => {
      await startNode();
      await mine();
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      const height = await client.getBlockNumber({ cacheTime: 0 });
      await chain.cheatCodes.reorgWithReplacement(1);
      await expect(client.getBlockNumber({ cacheTime: 0 })).resolves.toEqual(height);
      await sleep(1000);
      expect(builder.bundles).toHaveLength(1);
      await builder.mineHonestly(bundle);
      await expect(outcome).resolves.toEqual('published');
    });

    it('stops after three transactions that L1 charged for in vain, counting those from before a restart', async () => {
      const verifier = await chain.getVerifier();
      const code = await chain.client.getCode({ address: verifier.toString() });
      publicAfterBlocks = 100;
      await startNode();
      const revert = async (count: number) => {
        await waitForBundles(count);
        await chain.cheatCodes.etch(verifier, RETURN_FALSE);
        await expect(builder.mine(builder.bundles[count - 1].txs[0])).resolves.toEqual(['reverted']);
        await chain.cheatCodes.etch(verifier, code!);
      };
      planner.hasExit = false;
      await submit();
      await revert(1);
      await revert(2);
      await waitForBundles(3);
      await restartNode();
      const { outcome } = await submit();
      await revert(3);
      await expect(outcome).resolves.toEqual('failed');
      expect(getNonces()).toEqual([0, 1, 2]);
      await expectEmptyPools();
      const again = await submit();
      await expect(again.outcome).resolves.toEqual('failed');
    });

    it('counts those that reverted in the pool together with the private ones', async () => {
      const verifier = await chain.getVerifier();
      const code = await chain.client.getCode({ address: verifier.toString() });
      const mineWithWrongVerifier = async (mineProof: () => Promise<unknown>) => {
        await chain.cheatCodes.etch(verifier, RETURN_FALSE);
        await mineProof();
        await chain.cheatCodes.etch(verifier, code!);
      };
      publicAfterBlocks = 2;
      planner.hasExit = false;
      await startNode();
      const { outcome } = await submit();
      for (const count of [1, 2]) {
        await waitForBundles(count);
        await mineWithWrongVerifier(() => builder.mine(builder.bundles[count - 1].txs[0]));
      }
      const ordinary = await waitForOrdinary();
      expect(Number(ordinary.nonce)).toEqual(2);
      await mineWithWrongVerifier(mine);
      await expect(outcome).resolves.toEqual('failed');
      await expectNothingSent();
      await expect(getNonce(node!.accounts[0].getSenderAddress())).resolves.toEqual(3);
      expect(builder.bundles).toHaveLength(2);
    });

    it('sends one from before that had its only attempt to the pool', async () => {
      await startNode({
        openAttemptStore: async () => {
          const store = await createPrivateProofAttemptStore({ dataDirectory, dataStoreMapSizeKb: 10_000 });
          const save = store.save.bind(store);
          store.save = ({ proofId: _, ...attempt }) => save(attempt);
          store.saveProgress = () => Promise.resolve();
          return store;
        },
      });
      await submit();
      await waitForBundle();
      await restartNode();
      const { outcome } = await submit();
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(builder.bundles).toHaveLength(1);
    });

    it('reads as much of L1 for each new block after many misses as after one', async () => {
      const counts = new Map<string, number>();
      const counted = new Proxy(client, {
        get: (target, property) => {
          const value = Reflect.get(target, property);
          return typeof value !== 'function'
            ? value
            : (...args: unknown[]) => {
                counts.set(String(property), (counts.get(String(property)) ?? 0) + 1);
                return value.apply(target, args);
              };
        },
      });
      publicAfterBlocks = 100;
      // Only reads L1 when it has to.
      await startNode({ client: counted });
      await submit();
      let offered = 1;
      const countReads = async (misses: number) => {
        await missBlocks(misses, offered);
        offered += misses;
        await waitForBundles(offered);
        counts.clear();
        await missBlocks(1, offered);
        await waitForBundles(++offered);
        return ['getTransactionReceipt', 'getTransactionCount'].map(name => counts.get(name) ?? 0);
      };
      const after2 = await countReads(1);
      const after12 = await countReads(10);
      after12.forEach((count, i) => expect(count).toBeLessThanOrEqual(Math.max(after2[i], 5)));
    });
  });

  it('tries a proof of another epoch again if the private transaction took its nonce', async () => {
    await startNode();
    const unwanted = await submit();
    const [proof] = (await waitForBundle()).txs;
    node!.service.withdraw(unwanted.candidate.id);
    const next = await submitOfEpoch(1);
    await expect(unwanted.outcome).resolves.toEqual('withdrawn');
    await passBlock(1);
    await waitForOrdinary();
    await chain.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
    await expect(builder.mine(proof)).resolves.toEqual(['success']);
    const again = await waitForOrdinary();
    expect(Number(again.nonce)).toEqual(1);
    await mine();
    await expect(next.outcome).resolves.toEqual('published');
  });

  describe('when the account of an abandoned attempt cannot be used at once', () => {
    beforeEach(async () => {
      keys.push(generatePrivateKey(), generatePrivateKey());
      await fund();
      await startNode();
    });

    /** Offers a proof privately, and lets the window of its epoch close without its ordinary transaction. */
    const missWindow = async (cancelTxOnTimeout: boolean) => {
      deadline = new Date(chain.dateProvider.now() + TEST_SUBMISSION_WINDOW_MS / 3);
      const { outcome } = await submit();
      await waitForBundle();
      getPlannedAccount().updateConfig({ cancelTxOnTimeout });
      await mine();
      await expectReplacement();
      await chain.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      await chain.cheatCodes.warp(Math.ceil(deadline.getTime() / 1000), { silent: true });
      await expect(outcome).resolves.toEqual('failed');
      deadline = new Date(chain.dateProvider.now() + TEST_SUBMISSION_WINDOW_MS);
    };

    it('uses it once its transaction timed out, and then makes attempts again', async () => {
      await missWindow(false);
      expect(getPlannedAccount().isMonitoring).toBe(false);
      const next = await submitOfEpoch(1);
      await waitForBundles(2);
      expect(getNonces()).toEqual([0, 0]);
      expect(planner.planned[1].proof.sender).toEqual(planner.planned[0].proof.sender);
      await mine();
      await expectReplacement();
      await mine();
      await expect(next.outcome).resolves.toEqual('published');
      await waitForNoPending();

      await submitOfEpoch(2);
      await waitForBundles(3);
    });

    it('uses another one while the cancellation of its transaction is on its way', async () => {
      await missWindow(true);
      const cancellation = await waitForOrdinary(getPlannedAccount());
      expect(cancellation.input).toEqual('0x');
      const next = await submitOfEpoch(1);
      await waitForBundles(2);
      expect(planner.planned[1].proof.sender).not.toEqual(planner.planned[0].proof.sender);
      await expect(getPool(getPlannedAccount().getSenderAddress())).resolves.toEqual([cancellation]);
      await builder.mineHonestly(builder.bundles[1]);
      await expect(next.outcome).resolves.toEqual('published');
    });

    it('sends its proof again once its transaction timed out and left the pool, if only idle accounts are used', async () => {
      await restartNode({}, { allowsInvalidStates: false });
      const { outcome } = await submit();
      await waitForBundle();
      getPlannedAccount().updateConfig({ txTimeoutMs: 24_000, stallTimeMs: 1_000_000, cancelTxOnTimeout: false });
      await mine();
      const { hash } = await expectReplacement();
      await chain.cheatCodes.rpcCall('anvil_dropTransaction', [hash]);
      await chain.cheatCodes.warp(Number((await client.getBlock()).timestamp) + 24, { silent: true });
      const again = await waitForOrdinary(getPlannedAccount());
      expect(Number(again.nonce)).toEqual(0);
      await mine();
      await expect(outcome).resolves.toEqual('published');
    });

    const getPools = async () =>
      (await Promise.all(node!.accounts.map(account => getPool(account.getSenderAddress())))).flat();

    describe('and its transactions time out', () => {
      const setTimeouts = () =>
        node!.accounts.forEach(account =>
          account.updateConfig({ txTimeoutMs: 24_000, stallTimeMs: 1_000_000, cancelTxOnTimeout: true }),
        );
      const isProof = ({ input }: { input: Hex }) => input !== '0x';

      /** Waits for a proof in the pool of any account, and lets it time out without being mined. */
      const timeOut = async () => {
        await retryFastUntil(async () => (await getPools()).some(isProof), 'the proof', 30);
        const gasLimit = await chain.cheatCodes.getBlockGasLimit();
        // So that the proof does not fit in the next block.
        await chain.cheatCodes.setBlockGasLimit(100_000n);
        await chain.cheatCodes.warp(Number((await client.getBlock()).timestamp) + 24, { silent: true });
        await chain.cheatCodes.setBlockGasLimit(gasLimit);
      };

      const mineCancellation = async () => {
        const isCancelled = async () => {
          const pool = await getPools();
          return pool.length === 1 && !isProof(pool[0]);
        };
        await retryFastUntil(isCancelled, 'the cancellation', 20);
        await mine();
      };

      it('sends it again each time, also once the private transaction cannot be mined any more', async () => {
        const { outcome } = await submit();
        await waitForBundle();
        setTimeouts();
        await mine();
        for (let i = 0; i < 2; i++) {
          await timeOut();
          await mineCancellation();
          await waitForNoPending();
        }
        await retryFastUntil(async () => (await getPools()).some(isProof), 'the proof again', 20);
        await mine();
        await expect(outcome).resolves.toEqual('published');
      });

      it('sends it again from the only account if L1 mines a cancellation without answering to it', async () => {
        keys = keys.slice(0, 1);
        await restartNode({}, { allowsInvalidStates: false });
        const { outcome } = await submit();
        await waitForBundle();
        setTimeouts();
        await mine();
        await expectReplacement();
        const l1Client = getPlannedAccount().client;
        const send = l1Client.sendRawTransaction;
        jest.spyOn(l1Client, 'sendRawTransaction').mockImplementationOnce(async args => {
          await send(args);
          await mine();
          throw new ViemTimeoutError({ body: {}, url: 'http://l1-node' });
        });
        await timeOut();
        await waitForNoPending();
        const again = await waitForOrdinary(getPlannedAccount());
        expect(Number(again.nonce)).toEqual(1);
        await mine();
        await expect(outcome).resolves.toEqual('published');
      });
    });

    describe('and the L1 RPC does not answer to the next proof', () => {
      /** Makes the RPC of every account fail in some way after it does something with a transaction. */
      const failSends = (handle: (send: () => Promise<Hex>) => Promise<unknown>) => {
        for (const { client } of node!.accounts) {
          const send = client.sendRawTransaction;
          jest.spyOn(client, 'sendRawTransaction').mockImplementation(async args => {
            await handle(() => send(args));
            throw new ViemTimeoutError({ body: {}, url: 'http://l1-node' });
          });
        }
      };

      beforeEach(async () => {
        const { outcome, candidate } = await submitOfEpoch(1);
        await waitForBundle();
        node!.service.withdraw(candidate.id);
        await mine();
        await expect(outcome).resolves.toEqual('withdrawn');
        planner.hasExit = false;
      });

      it('sends it only once if the RPC got it', async () => {
        failSends(send => send().catch(() => {}));
        const next = await submitOfEpoch(2);
        await retryFastUntil(async () => (await getPools()).length > 0, 'the proof');
        // More than all the retries of a transaction.
        await sleep(4000);
        await expect(getPools()).resolves.toHaveLength(1);
        await mine();
        await expect(next.outcome).resolves.toEqual('published');
        await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      });

      it.each([
        ['is mined', true],
        ['leaves the pool', false],
      ])('sends it again after a timeout, but only once the first one %s', async (_, cancelTxOnTimeout) => {
        // The fees leave room for all the blocks until it is stalled, so they are over the limit if that is much
        // longer.
        node!.accounts.forEach(account =>
          account.updateConfig({ txTimeoutMs: 24_000, stallTimeMs: 100_000, cancelTxOnTimeout }),
        );
        const next = await submitOfEpoch(2);
        await retryFastUntil(async () => (await getPools()).length > 0, 'the proof');
        const [proof] = await getPools();
        const gasLimit = await chain.cheatCodes.getBlockGasLimit();
        // So that the proof does not fit in the next block.
        await chain.cheatCodes.setBlockGasLimit(100_000n);
        await chain.cheatCodes.warp(Number((await client.getBlock()).timestamp) + 24, { silent: true });
        await chain.cheatCodes.setBlockGasLimit(gasLimit);
        // More than what it waits before it looks again.
        await sleep(3000);
        const pending = await getPools();
        expect(pending).toMatchObject([{ from: proof.from, nonce: proof.nonce }]);
        expect(pending[0].hash === proof.hash).toBe(!cancelTxOnTimeout);

        if (cancelTxOnTimeout) {
          await mine();
        } else {
          await chain.cheatCodes.rpcCall('anvil_dropTransaction', [proof.hash]);
        }
        await retryFastUntil(async () => (await getPools()).some(({ input }) => input !== '0x'), 'the proof again', 20);
        await mine();
        await expect(next.outcome).resolves.toEqual('published');
        await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      });

      it('sends it again with the same nonce if the RPC did not get it', async () => {
        failSends(() => Promise.resolve());
        node!.accounts.forEach(account => account.updateConfig({ stallTimeMs: 12_000 }));
        const next = await submitOfEpoch(2);
        await sleep(4000);
        await expect(getPools()).resolves.toEqual([]);
        jest.restoreAllMocks();
        await mine();
        await chain.cheatCodes.warp(Number((await client.getBlock()).timestamp) + 24, { silent: true });
        await retryFastUntil(async () => (await getPools()).length > 0, 'the proof', 20);
        await expect(getPools()).resolves.toMatchObject([{ nonce: '0x0' }]);
        await mine();
        await expect(next.outcome).resolves.toEqual('published');
      });
    });

    it('uses the one of the next abandoned attempt if the first one cannot pay', async () => {
      for (const epoch of [1, 2]) {
        const { outcome, candidate } = await submitOfEpoch(epoch);
        await retryFastUntil(() => builder.bundles.length === epoch, 'a bundle', 30);
        node!.service.withdraw(candidate.id);
        await mine();
        await expect(outcome).resolves.toEqual('withdrawn');
      }
      const data = await chain.encodeProofOfOthers(CHECKPOINTS);
      await chain.client.sendTransaction({ to: chain.rollup.address, data, gas: 5_000_000n });
      await mine();
      const [first, second] = planner.planned.map(({ proof }) => proof.sender);
      await chain.cheatCodes.setBalance(first, 0n);

      const next = await submitOfEpoch(3);
      await waitForBundles(3);
      expect(planner.planned[2].proof.sender).toEqual(second);
      expect(getNonces()).toEqual([0, 0, 0]);
      await builder.mineHonestly(builder.bundles[2]);
      await expect(next.outcome).resolves.toEqual('published');
      await retryFastUntil(() => node!.attempts.getPending().length === 1, 'the nonce to be used');
      expect(node!.attempts.getPending()[0].sender).toEqual(first);
    });
  });

  describe('when there is another proof that has to be sent', () => {
    /** Checks that the ordinary transaction has the proof of a prover. */
    const expectOrdinaryOf = async ({ publicInputs }: PublishCandidate) => {
      const ordinary = await waitForOrdinary();
      const proverId = EthAddress.fromField(publicInputs.constants.proverId);
      expect(ordinary.input).toContain(proverId.toString().slice(2));
      return ordinary;
    };
    /**
     * Waits for a proof that is the only one left. If the node has already seen how the attempt before it ended, the proof
     * has an attempt of its own, and otherwise it goes the ordinary way at once.
     */
    const expectNextOf = async (candidate: PublishCandidate) => {
      const address = node!.accounts[0].getSenderAddress();
      const isSent = async () => builder.bundles.length > 1 || (await getPool(address)).length > 0;
      await retryFastUntil(isSent, 'the other proof', 20);
      if (builder.bundles.length > 1) {
        expect(planner.planned.map(({ proof }) => proof.epoch)).toContain(candidate.epoch);
      } else {
        await expectOrdinaryOf(candidate);
      }
    };
    const setTimeLeft = (ms: number) => (deadline = new Date(chain.dateProvider.now() + ms));

    beforeEach(async () => {
      builder.answer = () => undefined;
      await startNode();
    });

    it('sends one whose window is about to close from the account that waits for the block of another', async () => {
      const first = await submitOfEpoch(1);
      await waitForBundle();
      setTimeLeft(60_000);
      const urgent = await submitOfEpoch(2);
      const ordinary = await expectOrdinaryOf(urgent.candidate);
      const [{ proof }] = planner.planned;
      expect(Number(ordinary.nonce)).toEqual(0);
      expect(BigInt(ordinary.maxFeePerGas!)).toBeGreaterThan(proof.maxFeePerGas);
      expect(node!.attempts.getPending()).toHaveLength(1);
      await mine();
      await expect(urgent.outcome).resolves.toEqual('published');

      await expectOrdinaryOf(first.candidate);
      await mine();
      await expect(first.outcome).resolves.toEqual('published');
      expect(builder.bundles).toHaveLength(1);
    });

    it('sends the one whose window closes first to the pool, with its own nonce, and then the other', async () => {
      const first = await submitOfEpoch(1);
      await waitForBundle();
      setTimeLeft(TEST_SUBMISSION_WINDOW_MS * 2);
      const later = await submitOfEpoch(2);
      await passBlock(2);
      await expectOrdinaryOf(first.candidate);
      await expectReplacement();
      // The later one has an attempt too if the node sees the block before it chooses again.
      builder.answer = refuse;
      await mine();
      await expect(first.outcome).resolves.toEqual('published');
      await expectNextOf(later.candidate);
      node!.service.withdraw(later.candidate.id);
    });

    it('offers each of them for the same block, from an account of its own', async () => {
      await node!.stop();
      keys.push(generatePrivateKey());
      await fund();
      await startNode();
      await submitOfEpoch(1);
      await waitForBundle();
      await changeExitAccount();
      await submitOfEpoch(2);
      await waitForBundles(2);
      const [first, second] = builder.bundles;
      expect(second.blockNumber).toEqual(first.blockNumber);
      expect(unique(planner.planned.map(({ proof }) => proof.sender))).toHaveLength(2);
    });
  });

  describe('after a restart', () => {
    it('waits for the block of what it offered before, and counts it', async () => {
      await startNode();
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      await restartNode();
      await expect(outcome).resolves.toEqual('withdrawn');
      expect(node!.attempts.getPending()).toHaveLength(1);

      const again = await submit();
      await sleep(1000);
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      await mine();
      await expectReplacement();
      await mine();
      await expect(again.outcome).resolves.toEqual('published');
      await expect(builder.mine(bundle.txs[0])).resolves.toEqual([undefined]);
      expect(builder.bundles).toHaveLength(1);
    });

    it('replaces it close to the deadline even if L1 could not be read when the node started', async () => {
      await startNode();
      await submit();
      await waitForBundle();
      let isDown = true;
      const flaky = new Proxy(client, {
        get: (target, property) =>
          property === 'getBlock' && isDown ? () => Promise.reject(new Error('Down')) : Reflect.get(target, property),
      });
      await restartNode({ client: flaky });
      expect(node!.attempts.getPending()).toHaveLength(1);
      const { outcome } = await submit(CHECKPOINTS, { deadline: new Date(chain.dateProvider.now() + 100_000) });
      await expectReplacement();
      isDown = false;
      await mine();
      await expect(outcome).resolves.toEqual('published');
    });

    it('finds the proof that was mined while it was stopped', async () => {
      await startNode();
      await submit();
      const bundle = await waitForBundle();
      await node!.stop();
      await builder.mineHonestly(bundle);
      await startNode();
      expect(node!.attempts.getPending()).toEqual([]);
      const { outcome } = await submit(CHECKPOINTS, { kind: 'partial' });
      await expect(outcome).resolves.toEqual('superseded');
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
    });

    it('uses the nonce of a proof that nobody needs for the next one of another epoch', async () => {
      keys.push(generatePrivateKey());
      await fund();
      await startNode();
      await submit();
      await waitForBundle();
      await node!.stop();
      const data = await chain.encodeProofOfOthers(CHECKPOINTS);
      await chain.client.sendTransaction({ to: chain.rollup.address, data, gas: 5_000_000n });
      await mine();
      await startNode();
      await mine();
      await expectNothingSent();

      const next = await submitOfEpoch(1);
      await waitForBundles(2);
      expect(getNonces()).toEqual([0, 0]);
      expect(planner.planned[1].proof.sender).toEqual(planner.planned[0].proof.sender);
      await builder.mineHonestly(builder.bundles[1]);
      await expect(next.outcome).resolves.toEqual('published');
      await waitForNoPending();
    });
  });

  describe('without the option', () => {
    const startWithoutOption = async () => {
      node = await TestProofPublisher.start({ chain, builder, planner, makesAttempts: false, keys, dataDirectory });
    };

    it('creates no journals, and sends the proof', async () => {
      await startWithoutOption();
      const { outcome } = await submit();
      await waitForOrdinary();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(node!.privateAttempts).toBeUndefined();
      await expect(readdir(dataDirectory)).resolves.toEqual([]);
    });

    it('replaces the private transaction from before, and offers nothing', async () => {
      await startNode();
      await submit();
      const [proof] = (await waitForBundle()).txs;
      await node!.stop();
      keys.push(generatePrivateKey());
      await fund();
      await startWithoutOption();

      const again = await submit();
      await expectReplacement();
      await mine();
      await expect(again.outcome).resolves.toEqual('published');
      await expect(builder.mine(proof)).resolves.toEqual([undefined]);
      await waitForNoPending();
      const next = await submitOfEpoch(1);
      await waitForOrdinary(node!.accounts.find(account => account !== getPlannedAccount())!);
      await mine();
      await expect(next.outcome).resolves.toEqual('published');
      expect(builder.bundles).toHaveLength(1);
      expect(planner.planned).toHaveLength(1);
    });

    it('finds the proof that was mined while it was stopped', async () => {
      await startNode();
      await submit();
      const bundle = await waitForBundle();
      await node!.stop();
      await builder.mineHonestly(bundle);
      await startWithoutOption();
      expect(node!.attempts.wasTakenBack(planner.planned[0].bundle.id)).toEqual(false);
      expect(node!.attempts.getPending()).toEqual([]);
    });
  });

  describe('after an L1 reorg', () => {
    const publish = async () => {
      const { outcome } = await submit();
      const bundle = await waitForBundle();
      await builder.mineHonestly(bundle);
      await expect(outcome).resolves.toEqual('published');
      return bundle;
    };
    const reorgProof = async () => {
      await chain.cheatCodes.reorgWithReplacement(1);
      await chain.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      await mine();
      await expect(getProven()).resolves.toEqual(0);
    };

    /** Checks that a proof goes again with the same nonce, to the pool only if it is the one of a full epoch. */
    const expectSentAgain = async (kind: 'full' | 'partial') => {
      if (kind === 'full') {
        await expectReplacement();
        await mine();
        return;
      }
      await waitForBundles(2);
      expect(getNonces()).toEqual([0, 0]);
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      await builder.mineHonestly(builder.bundles[1]);
    };

    it('sends the proof again with the same nonce', async () => {
      await startNode();
      const [proof] = (await publish()).txs;
      await reorgProof();
      await expectReplacement();
      await mine();
      await retryFastUntil(async () => (await getProven()) === CHECKPOINTS, 'the proof to be on L1 again');
      await expect(builder.mine(proof)).resolves.toEqual([undefined]);
      expect(builder.bundles).toHaveLength(1);
    });

    /** Checks that each reorg that takes back the proof makes the node send it again. */
    const expectSentAfterReorgs = async () => {
      const [account] = node!.accounts;
      for (let i = 0; i < 2; i++) {
        await reorgProof();
        await waitForOrdinary();
        await mine();
        await retryFastUntil(async () => (await getProven()) === CHECKPOINTS, 'the proof to be on L1 again');
        await retryFastUntil(() => !account.isMonitoring, 'the end of the transaction');
      }
      await expectNothingSent();
    };

    it('sends the proof again after each one, also if the ordinary transaction had it', async () => {
      await startNode();
      await publish();
      await expectSentAfterReorgs();
    });

    it('sends the proof again if the private attempt was of a shorter one', async () => {
      await startNode();
      const shorter = await submit(1);
      await waitForBundle();
      const { outcome } = await submit();
      await expect(shorter.outcome).resolves.toEqual('superseded');
      await mine();
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      await expectSentAfterReorgs();
    });

    it('sends the proof again if the reorg happens while the node looks for one', async () => {
      // The node only sees the reorg when it looks at the proof, and not a moment later by itself.
      await startNode({ pollIntervalMs: 60_000 });
      const shorter = await submit(1);
      await waitForBundle();
      const { outcome } = await submit();
      await expect(shorter.outcome).resolves.toEqual('superseded');
      await mine();
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      // The service looks again for other proofs right after it publishes one.
      await sleep(500);
      onSyncedRead = async () => {
        onSyncedRead = undefined;
        await reorgProof();
      };
      node!.service.onChainProven(BlockNumber(CHECKPOINTS));
      await waitForOrdinary();
      await mine();
      await retryFastUntil(async () => (await getProven()) === CHECKPOINTS, 'the proof to be on L1 again');
    });

    it('sends the proof again if it took the nonce of a private one of another epoch', async () => {
      await startNode();
      const unwanted = await submit(1);
      await waitForBundle();
      node!.service.withdraw(unwanted.candidate.id);
      const { outcome } = await submitOfEpoch(1);
      await expect(unwanted.outcome).resolves.toEqual('withdrawn');
      await passBlock(1);
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      await expectSentAfterReorgs();
    });

    it('offers a partial proof again even if the archiver sees the reorg later', async () => {
      await startNode();
      const { outcome } = await submit(CHECKPOINTS, { kind: 'partial' });
      await builder.mineHonestly(await waitForBundle());
      await expect(outcome).resolves.toEqual('published');
      const { id } = planner.planned[0].bundle;
      syncedCheckpoint = CheckpointNumber(CHECKPOINTS);
      await reorgProof();
      await retryFastUntil(() => node!.attempts.wasTakenBack(id) === true, 'the reorg');
      await mine();
      await sleep(1000);
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);

      syncedCheckpoint = undefined;
      await mine();
      await expectSentAgain('partial');
      await retryFastUntil(async () => (await getProven()) === CHECKPOINTS, 'the proof to be on L1 again');
    });

    it('sends nothing if the reorg only moves the proof to another block', async () => {
      await startNode();
      const { txs } = await publish();
      await chain.cheatCodes.reorgWithReplacement(1, [txs]);
      await mine();
      await retryFastUntil(async () => (await getStatus(txs[0])) === 'success', 'the proof to be in the new block');
      await sleep(1000);
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      expect(node!.attempts.getPending()).toEqual([]);
    });

    it.each([
      ['full', 'already-submitted'],
      ['partial', 'superseded'],
    ] as const)('sends a %s proof again if its receipt could not be read when it was mined', async (kind, expected) => {
      await endEpoch();
      let isUnreadable = false;
      const getTransactionReceipt: ViemPublicClient['getTransactionReceipt'] = async args => {
        if (isUnreadable) {
          throw new Error('No connection');
        }
        const receipt = await client.getTransactionReceipt(args);
        // The first read is the one that finds out that it is mined.
        isUnreadable = true;
        return receipt;
      };
      await startNode({ client: { ...client, getTransactionReceipt } });
      const { outcome } = await submit(CHECKPOINTS, { kind });
      await builder.mineHonestly(await waitForBundle());
      await expect(outcome).resolves.toEqual(expected);
      isUnreadable = false;
      await reorgProof();
      await expectSentAgain(kind);
      await retryFastUntil(async () => (await getProven()) === CHECKPOINTS, 'the proof to be on L1 again');
    });

    it.each([
      ['full', 'already-submitted'],
      ['partial', 'superseded'],
    ] as const)('sends a %s proof again if L1 did not show its receipt before', async (kind, expected) => {
      await endEpoch();
      let isMissing = true;
      const getTransactionReceipt: ViemPublicClient['getTransactionReceipt'] = args =>
        isMissing ? Promise.reject(new TransactionReceiptNotFoundError(args)) : client.getTransactionReceipt(args);
      await startNode({ client: { ...client, getTransactionReceipt } });
      const { outcome } = await submit(CHECKPOINTS, { kind });
      await builder.mineHonestly(await waitForBundle());
      await expect(outcome).resolves.toEqual(expected);
      // While L1 has the proof, it is not sent again. The reorg cannot go back more, since anvil finalizes blocks soon.
      await mine();
      await sleep(1000);
      await expect(getPool(node!.accounts[0].getSenderAddress())).resolves.toEqual([]);
      await chain.cheatCodes.reorgWithReplacement(2);
      await chain.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      isMissing = false;
      await mine();
      await expect(getProven()).resolves.toEqual(0);
      await expectSentAgain(kind);
      await retryFastUntil(async () => (await getProven()) === CHECKPOINTS, 'the proof to be on L1 again');
    });

    it('sends the proof again if its first transaction was found on L1 after a restart', async () => {
      await endEpoch();
      await startNode();
      await submit();
      const bundle = await waitForBundle();
      await node!.stop();
      await builder.mineHonestly(bundle);
      await startNode();
      const { outcome } = await submit(CHECKPOINTS, { kind: 'full' });
      await expect(outcome).resolves.toEqual('already-submitted');
      await reorgProof();
      await expectReplacement();
      await mine();
      await retryFastUntil(async () => (await getProven()) === CHECKPOINTS, 'the proof to be on L1 again');
    });

    it('replaces the private transaction if the reorg is found after a restart', async () => {
      await startNode();
      await publish();
      await node!.stop();
      await reorgProof();
      await startNode();
      expect(node!.attempts.getPending()).toHaveLength(1);
      const { outcome } = await submit();
      await expectReplacement();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(builder.bundles).toHaveLength(1);
    });

    it('forgets the attempt only once its nonces are final and the window is over', async () => {
      await startNode();
      await publish();
      const readAttempts = async () => {
        await node!.stop();
        const store = await createPrivateProofAttemptStore({ dataDirectory, dataStoreMapSizeKb: 10_000 });
        const stored = await store.load();
        await store.close();
        await startNode();
        return stored;
      };
      await chain.cheatCodes.mine(100);
      await retryFastUntil(() => node!.attempts.wasTakenBack(planner.planned[0].bundle.id) === undefined, 'finality');
      await expect(readAttempts()).resolves.toHaveLength(1);
      chain.dateProvider.setTime(deadline.getTime() + 1000);
      await mine();
      await retryFastUntil(async () => (await readAttempts()).length === 0, 'the attempt to be deleted', 30);
    });
  });

  describe('through the forwarder of the relay vault', () => {
    let forwarder: EthAddress;

    beforeEach(async () => {
      forwarder = await deployForwarder();
    });

    /** Leaves the prover without a forwarder, as an L1 reorg does. */
    const removeForwarder = () => chain.cheatCodes.etch(forwarder, '0x');

    const isRecorded = async () => {
      const [checkpoint] = await chain.client.readContract({
        address: relayVault!.toString(),
        abi: RELAY_VAULT_ABI,
        functionName: 'getProofObservation',
        args: [0n, 0n],
      });
      return checkpoint === 1n;
    };

    it('records the proof in the transaction of the bundle', async () => {
      await startNode();
      const { outcome } = await submit();
      await builder.mineHonestly(await waitForBundle());
      await expect(outcome).resolves.toEqual('published');
      expect(planner.planned[0].proof.to).toEqual(forwarder.toString());
      await expect(isRecorded()).resolves.toBe(true);
    });

    it('replaces it with one straight to the rollup if the forwarder cannot be used after a miss', async () => {
      await startNode();
      const { outcome } = await submit();
      await waitForBundle();
      await removeForwarder();
      await mine();
      const { to } = await expectReplacement();
      expect(EthAddress.fromString(to!)).toEqual(chain.rollupAddress);
      await mine();
      await expect(outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
    });

    it('sends the proof to the rollup if the forwarder was gone when the bundle was mined', async () => {
      await startNode();
      const { outcome } = await submit();
      const [transaction] = (await waitForBundle()).txs;
      await removeForwarder();
      await expect(builder.mine(transaction)).resolves.toEqual(['success']);
      const { to, nonce } = await waitForOrdinary();
      expect(EthAddress.fromString(to!)).toEqual(chain.rollupAddress);
      expect(Number(nonce)).toEqual(1);
      await mine();
      await expect(outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
    });

    it('sends the proof to the rollup if a reorg moves the first one to a block without the forwarder', async () => {
      await startNode();
      const { outcome } = await submit();
      const [transaction] = (await waitForBundle()).txs;
      await expect(builder.mine(transaction)).resolves.toEqual(['success']);
      await expect(outcome).resolves.toEqual('published');

      await chain.cheatCodes.reorg(1);
      await chain.cheatCodes.rpcCall('anvil_dropAllTransactions', []);
      await removeForwarder();
      await expect(builder.mine(transaction)).resolves.toEqual(['success']);
      await expect(getProven()).resolves.toEqual(0);
      await mine();
      const { to, nonce } = await waitForOrdinary();
      expect(EthAddress.fromString(to!)).toEqual(chain.rollupAddress);
      expect(Number(nonce)).toEqual(1);
      await mine();
      await retryFastUntil(async () => (await getProven()) === CHECKPOINTS, 'the proof to be on L1 again');
    });

    describe('for a discretionary proof', () => {
      let signed: TransactionSerializable[];
      let isApproved: boolean;

      beforeEach(async () => {
        signed = [];
        isApproved = true;
        keys.push(generatePrivateKey());
        await fund();
        await startNode();
        for (const account of node!.accounts) {
          const sign: SigningCallback = Reflect.get(account, 'signer');
          Reflect.set(account, 'signer', (transaction: TransactionSerializable, address: EthAddress) => {
            signed.push(transaction);
            return sign(transaction, address);
          });
        }
      });

      const getSignedTargets = () => signed.map(({ to }) => EthAddress.fromString(to!));

      const submitDiscretionary = () =>
        submit(1, {
          id: 'discretionary',
          discretionary: { approveCost: async cost => (isApproved ? await approveAll(cost) : undefined) },
        });

      it('publishes it', async () => {
        const { outcome } = await submitDiscretionary();
        await builder.mineHonestly(await waitForBundle());
        await expect(outcome).resolves.toEqual('published');
        await expect(isRecorded()).resolves.toBe(true);
      });

      it('signs nothing if the forwarder cannot be used any more, and still publishes a mandatory one', async () => {
        await removeForwarder();
        await submitDiscretionary();
        await expectNothingSent();
        expect(costs).toEqual([]);
        expect(planner.planned).toEqual([]);
        expect(builder.requests).toEqual([]);
        expect(signed).toEqual([]);

        prover = EthAddress.random();
        const { outcome } = await submit();
        await builder.mineHonestly(await waitForBundle());
        await expect(outcome).resolves.toEqual('published');
        expect(planner.planned[0].proof.to).toEqual(chain.rollup.address);
        await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      });

      it.each<[string, (id: string) => void]>([
        ['its cost is not approved', () => (isApproved = false)],
        ['nobody wants it', id => node!.service.withdraw(id)],
      ])('signs nothing if %s any more once the exit is ready', async (_, change) => {
        planner.before = () => change('discretionary');
        await submitDiscretionary();
        await retryFastUntil(() => planner.planned.length > 0, 'the exit to be asked for');
        await expectNothingSent();
        expect(builder.requests).toHaveLength(0);
        expect(signed).toEqual([]);
      });

      it('does not replace the private transaction with one that does not record it', async () => {
        await submitDiscretionary();
        const [transaction] = (await waitForBundle()).txs;
        await removeForwarder();
        await mine();
        await expectNothingSent();
        await expect(getStatus(transaction)).resolves.toBeUndefined();
        expect(getSignedTargets()).toEqual([forwarder]);
        expect(builder.bundles).toHaveLength(1);
      });

      it('is not sent again if the forwarder was gone when the bundle was mined', async () => {
        await submitDiscretionary();
        const [transaction] = (await waitForBundle()).txs;
        await removeForwarder();
        await expect(builder.mine(transaction)).resolves.toEqual(['success']);
        await expectNothingSent();
        expect(getSignedTargets()).toEqual([forwarder]);
      });
    });
  });

  describe('of proofs that need their exits', () => {
    let approval: ProofCostApproval | undefined;

    beforeEach(async () => {
      approval = { needsExits: true };
      builders = [builder.getSettings({ uses: ['proof', 'joint', 'guarded'] })];
      await deployForwarder({ withGuard: true });
      await chain.cheatCodes.etch(planner.guarded!.executor, SINGLE_REQUEST_EXECUTOR);
      keys.push(generatePrivateKey());
      await fund();
      await startNode();
    });

    const submitGuarded = (length = 1) =>
      submit(length, {
        id: `guarded-${length}`,
        discretionary: { approveCost: async cost => ((await approveAll(cost)) ? approval : undefined) },
      });

    const toHashes = ({ txs }: ReceivedBundle) => txs.map(tx => keccak256(tx));
    const isPlanOver = () =>
      retryFastUntil(() => planner.disposedCount === planner.guardedCount, 'the end of the plan');

    /** Checks that a proof that needs its exits is prepared for some blocks, and that no builder gets it. */
    const expectNoOffer = async (length = 2) => {
      const { bundles } = builder;
      const count = bundles.length;
      costs = [];
      const { candidate } = await submitGuarded(length);
      for (let i = 0; i < 2; i++) {
        const seen = costs.length;
        await retryFastUntil(() => costs.length > seen, 'the cost to be checked');
        await sleep(300);
        await mine();
      }
      expect(bundles).toHaveLength(count);
      const pools = await Promise.all(node!.accounts.map(account => getPool(account.getSenderAddress())));
      expect(pools.flat()).toEqual([]);
      node!.service.withdraw(candidate.id);
    };

    it('publishes one with its exit and the check after them, in one block', async () => {
      const { outcome } = await submitGuarded();
      const bundle = await waitForBundle();
      const [proof, exit, check] = bundle.txs.map(tx => parseTransaction(tx));
      expect(bundle.txs).toHaveLength(3);
      expect(bundle.droppingTxHashes).toEqual([toHashes(bundle)[1]]);
      expect([proof.nonce, exit.nonce, check.nonce]).toEqual([0, 0, 1]);
      await isPlanOver();
      expect(node!.attempts.getPartialSpend()).toEqual(
        [proof, check].map(({ nonce, gas, maxFeePerGas }) => ({
          sender: planner.planned[0].proof.sender,
          nonce,
          maxSpend: gas! * maxFeePerGas!,
        })),
      );
      await expect(builder.mineHonestly(bundle)).resolves.toEqual(toHashes(bundle));
      await expect(outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(1);
      await expectNothingSent();
      expect(observed.map(({ hash, channel }) => ({ hash, channel }))).toEqual(
        [0, 2].map(i => ({ hash: toHashes(bundle)[i], channel: 'bundle' })),
      );
    });

    it('costs nothing if its exit does not work, and is offered again for the next block', async () => {
      planner.overrides = { nonce: 5 };
      await submitGuarded();
      const bundle = await waitForBundle();
      await expect(builder.mineHonestly(bundle)).resolves.toEqual([]);
      await waitForBundles(2);
      expect(getNonces()).toEqual([0, 0]);
      await expect(getProven()).resolves.toEqual(0);
    });

    it.each<[string, () => Promise<unknown> | void]>([
      ['there is no plan for it', () => void (planner.hasExit = false)],
      ['the plan does not hold any more', () => void (planner.isConfirmed = false)],
      ['its exit cannot wait until the block', () => void (planner.validUntilMs = 1)],
      [
        'nobody in the node prepares exits, and the others go the ordinary way',
        async () => {
          hasPlanner = false;
          await restartNode();
        },
      ],
      [
        'the builder is not for them',
        async () => {
          builders = [builder.getSettings({ uses: ['proof', 'joint', 'proposal'] })];
          await restartNode();
        },
      ],
    ])('sends it nowhere if %s, not even alone', async (_, change) => {
      await change();
      await expectNoOffer(1);
      await isPlanOver();
    });

    it('sends it nowhere if it starts to pay alone meanwhile, and then goes without a plan', async () => {
      planner.before = () => void (approval = { minimumNew: 1 });
      await submitGuarded();
      await waitForBundle();
      planner.before = () => {};
      expect(planner.guardedCount).toBe(1);
      expect(planner.disposedCount).toBe(1);
      expect(builder.bundles[0].txs).toHaveLength(2);
    });

    it('sends it nowhere if the account cannot pay for the check too', async () => {
      const makePlan = planner.planGuardedProof.bind(planner);
      planner.planGuardedProof = async (...args) => {
        const plan = await makePlan(...args);
        return plan && { ...plan, check: { ...plan.check, gasLimit: 10n ** 12n } };
      };
      await expectNoOffer(1);
      await isPlanOver();
      expect(planner.guardedCount).toBeGreaterThan(0);
    });

    it('discards both guarded signatures when the committed plan is no longer approved', async () => {
      const released: string[] = [];
      await submit(1, {
        id: 'guarded-revalidation',
        discretionary: {
          approveCost: (_cost, context) =>
            Promise.resolve(context.phase === 'revalidate' ? undefined : { needsExits: true }),
          onNotSent: id => released.push(id),
        },
      });
      await retryFastUntil(() => released.length > 0, 'the guarded approval to be released');
      expect(builder.requests).toEqual([]);
      expect(node!.attempts.getPending()).toEqual([]);
      expect(getPlannedAccount().getPrivateTransaction()).toBeUndefined();
    });

    /** Runs something after each time that the bundles are on disk, before they go. */
    const restartWithHook = (afterSave: () => Promise<void> | void) =>
      restartNode({
        openBundleStore: async () => {
          const store = await createL1BundleStore({ dataDirectory, dataStoreMapSizeKb: 10_000 });
          const save = store.saveBundles.bind(store);
          store.saveBundles = async bundles => {
            await save(bundles);
            await afterSave();
          };
          return store;
        },
      });

    /** Checks that a proof that needs its exits can use both nonces of the account of the last one. */
    const expectNoncesFree = async () => {
      const count = builder.bundles.length;
      const account = getPlannedAccount();
      expect(node!.attempts.getPending()).toEqual([]);
      expect(node!.attempts.getPartialSpend()).toEqual([]);
      expect(account.getPrivateTransaction()).toBeUndefined();
      await changeExitAccount();
      await submitGuarded(2);
      await waitForBundles(count + 1);
      const [proof, , check] = builder.bundles[count].txs.map(tx => parseTransaction(tx));
      expect([proof.nonce, check.nonce]).toEqual([0, 1]);
      expect(planner.planned.at(-1)!.proof.sender).toEqual(account.getSenderAddress());
    };

    it.each([
      ['at once', () => Promise.resolve()],
      ['after a restart', () => restartNode()],
    ])('frees both nonces %s if the last check discards a bundle that is signed and on disk', async (_, then) => {
      let isSaved = false;
      await restartWithHook(() => {
        if (!isSaved) {
          isSaved = true;
          planner.isConfirmed = false;
        }
      });
      const { candidate } = await submitGuarded();
      await retryFastUntil(() => isSaved, 'the bundle to be on disk');
      await isPlanOver();
      expect(builder.requests).toEqual([]);
      node!.service.withdraw(candidate.id);
      planner.isConfirmed = true;
      await then();
      await expectNoncesFree();
    });

    it('frees both nonces after a crash before the bundle is on disk', async () => {
      await restartNode({
        openBundleStore: async () => {
          const store = await createL1BundleStore({ dataDirectory, dataStoreMapSizeKb: 10_000 });
          store.saveBundles = () => Promise.reject(new Error('Crash'));
          return store;
        },
      });
      await submitGuarded();
      await retryFastUntil(() => planner.guardedCount > 0, 'the plan');
      await isPlanOver();
      await restartNode();
      await expectNoncesFree();
    });

    it('takes a bundle as sent after a crash once it is on disk, since nobody knows', async () => {
      await restartWithHook(() => Promise.reject(new Error('Crash')));
      await submitGuarded();
      await retryFastUntil(() => planner.guardedCount > 0, 'the plan');
      await isPlanOver();
      await restartNode();
      expect(builder.requests).toEqual([]);
      expect(node!.attempts.getPending()).toMatchObject([{ nonce: 0 }]);
      expect(node!.attempts.getPartialSpend()).toMatchObject([{ nonce: 0 }, { nonce: 1 }]);
      expect(getPlannedAccount().getPrivateTransaction()).toMatchObject({ nonce: 0 });
    });

    describe('if L1 has something else than the whole bundle', () => {
      it('offers no other after an L1 reorg that leaves the proof without the rest', async () => {
        const { outcome } = await submitGuarded();
        const bundle = await waitForBundle();
        await builder.mineHonestly(bundle);
        await expect(outcome).resolves.toEqual('published');
        await waitForNoPending();
        expect(node!.attempts.canNeedExits()).toBe(true);
        await chain.cheatCodes.reorgWithReplacement(1, [[bundle.txs[0]]]);
        await retryFastUntil(() => !node!.attempts.canNeedExits(), 'the split to be seen');
        await changeExitAccount();
        await expectNoOffer();
      });

      type Case = [string, (bundle: ReceivedBundle) => Promise<unknown>];
      const cases: Case[] = [
        ['the proof alone', ({ txs: [proof] }) => builder.mine(proof)],
        ['the proof and the exit without the check', ({ txs: [proof, exit] }) => builder.mine(proof, exit)],
        ['the proof and a check that fails', ({ txs: [proof, , check] }) => builder.mine(proof, check)],
        [
          'the proof in a later block, where it fails',
          async ({ txs: [proof] }) => {
            await mine();
            await builder.mine(proof);
          },
        ],
        ['only the exit', ({ txs: [, exit] }) => builder.mine(exit)],
      ];

      it.each(cases)(
        'offers no other after %s, also after a restart and a reorg, until it is cleared',
        async (_, mineSome) => {
          await submitGuarded();
          const bundle = await waitForBundle();
          const before = await chain.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
          node!.service.withdraw('guarded-1');
          await mineSome(bundle);
          await retryFastUntil(() => !node!.attempts.canNeedExits(), 'the split to be seen');
          await changeExitAccount();
          await expectNoOffer();

          await chain.cheatCodes.rpcCall('evm_revert', [before]);
          await chain.cheatCodes.setAutomine(false, { silent: true });
          for (let i = 0; i < 8; i++) {
            await mine();
          }
          await restartNode();
          await changeExitAccount();
          await expectNoOffer();

          expect(node!.attempts.canNeedExits()).toBe(false);

          await restartNode({ clearsSplits: true });
          await restartNode();
          expect(node!.attempts.canNeedExits()).toBe(true);
          const count = builder.bundles.length;
          await submitGuarded(2);
          await waitForBundles(count + 1);
          await expect(builder.mineHonestly(builder.bundles[count])).resolves.toHaveLength(3);
        },
      );

      it('goes on with the proofs that have to be sent, and with those that pay alone', async () => {
        await submitGuarded();
        await builder.mine((await waitForBundle()).txs[0]);
        await retryFastUntil(() => !node!.attempts.canNeedExits(), 'the split to be seen');
        await changeExitAccount();
        approval = { minimumNew: 1 };
        planner.overrides = {};
        const { outcome } = await submitGuarded(2);
        await waitForBundles(2);
        await builder.mineHonestly(builder.bundles[1]);
        await expect(outcome).resolves.toEqual('published');
        await changeExitAccount();
        const mandatory = await submit();
        await waitForBundles(3);
        await builder.mineHonestly(builder.bundles[2]);
        await expect(mandatory.outcome).resolves.toEqual('published');
      });
    });

    it('does not count the exits that the builder left out, nor a miss of the whole bundle', async () => {
      await submitGuarded();
      await waitForBundle();
      await mine();
      await waitForBundles(2);
      await mine();
      await waitForBundles(3);
      await builder.mineHonestly(builder.bundles[2]);
      await waitForNoPending();
      await expect(getProven()).resolves.toEqual(1);
      await sleep(300);
      expect(node!.attempts.canNeedExits()).toBe(true);
    });

    it('leaves the nonce of a check that a mandatory proof left behind to the next proof', async () => {
      await submitGuarded();
      await waitForBundle();
      const account = getPlannedAccount();
      planner.hasExit = false;
      await mine();
      const { outcome } = await submit();
      const ordinary = await waitForOrdinary(account);
      expect(Number(ordinary.nonce)).toBe(0);
      await mine();
      await expect(outcome).resolves.toEqual('published');
      await waitForNoPending();
      expect(node!.attempts.getStrandedAccounts()).toEqual([account.getSenderAddress()]);
      expect(account.getPrivateTransaction()).toMatchObject({ nonce: 1 });
      expect(node!.attempts.getPartialSpend()).toMatchObject([{ nonce: 0 }, { nonce: 1 }]);
      await expectNothingSent();

      await restartNode();
      expect(node!.attempts.getStrandedAccounts()).toEqual([account.getSenderAddress()]);
      prover = EthAddress.random();
      await submit();
      const next = await waitForOrdinary(
        node!.accounts.find(a => a.getSenderAddress().equals(account.getSenderAddress())),
      );
      expect(Number(next.nonce)).toBe(1);
      expect(BigInt(next.maxFeePerGas!)).toBeGreaterThan(planner.planned[0].proof.maxFeePerGas);
    });
  });

  describe('with a limit for what partial proofs can cost', () => {
    let spendLimit: TestSpendLimit;
    let isEpochComplete: () => Promise<boolean>;
    /** The nonces that the accounts signed with, in order. */
    let signedNonces: number[];

    beforeEach(async () => {
      spendLimit = new TestSpendLimit();
      isEpochComplete = () => Promise.resolve(false);
      signedNonces = [];
      keys.push(generatePrivateKey());
      await fund();
    });

    const startLimited = async () => {
      if (!relayVault) {
        await deployForwarder();
      }
      await startNode(undefined, { spendLimit, isEpochComplete: () => isEpochComplete() });
      for (const account of node!.accounts) {
        const sign: SigningCallback = Reflect.get(account, 'signer');
        Reflect.set(account, 'signer', (transaction: TransactionSerializable, address: EthAddress) => {
          signedNonces.push(transaction.nonce!);
          return sign(transaction, address);
        });
      }
    };

    /** Makes a proof by hand, unless something else is given. */
    const submitPartial = (length = 1, overrides: Partial<PublishCandidate> = {}) =>
      submit(length, { id: `partial-${length}`, kind: 'partial', ...overrides });
    const discretionary = { approveCost: approveAll };

    /** Waits for a transaction in the public pool, of any of the accounts. */
    const waitForPool = async () => {
      const getAll = async () => (await asyncMap(node!.accounts, a => getPool(a.getSenderAddress()))).flat();
      await retryFastUntil(async () => (await getAll()).length > 0, 'the ordinary transaction', 20);
      return (await getAll())[0];
    };

    const expectNothingSigned = async () => {
      await expectNothingSent();
      expect(signedNonces).toEqual([]);
      expect(spendLimit.asked.length).toBeGreaterThan(0);
      expect(spendLimit.recorded.size).toBe(0);
      expect(builder.requests).toEqual([]);
    };

    /** Checks that what a transaction in the public pool can cost was recorded. */
    const expectRecorded = ({ from, nonce, gas, maxFeePerGas }: Awaited<ReturnType<typeof waitForPool>>) =>
      expect(spendLimit.get({ sender: EthAddress.fromString(from), nonce: Number(nonce) })).toEqual(
        BigInt(gas) * BigInt(maxFeePerGas!),
      );

    it.each([
      ['made by hand', {}],
      ['that the relayer asked for', { discretionary }],
    ])('sends one %s to the pool only once it fits, and records it before', async (_, overrides) => {
      hasPlanner = false;
      spendLimit.limit = 1n;
      await startLimited();
      const { outcome } = await submitPartial(1, overrides);
      await expectNothingSigned();

      const signedBefore: number[] = [];
      spendLimit.beforeCommit = () => void signedBefore.push(signedNonces.length);
      spendLimit.limit = 10n ** 30n;
      await mine();
      expectRecorded(await waitForPool());
      expect(signedBefore).toEqual([0]);
      expect(spendLimit.heldCount).toBe(0);
      await mine();
      await expect(outcome).resolves.toEqual('published');
    });

    it.each([
      ['made by hand', {}],
      ['that the relayer asked for', { discretionary }],
    ])('does not sign one %s for the pool if it cannot be recorded, and does later', async (_, overrides) => {
      hasPlanner = false;
      spendLimit.beforeCommit = () => Promise.reject(new Error('disk full'));
      await startLimited();
      const { outcome } = await submitPartial(1, overrides);
      await expectNothingSigned();
      expect(spendLimit.heldCount).toBe(0);
      spendLimit.beforeCommit = () => {};
      await mine();
      expectRecorded(await waitForPool());
      await mine();
      await expect(outcome).resolves.toEqual('published');
    });

    it.each([
      ['made by hand', {}],
      ['that the relayer asked for', { discretionary }],
    ])('offers one %s in private only once it fits, and records it before', async (_, overrides) => {
      spendLimit.limit = 1n;
      await startLimited();
      const { outcome } = await submitPartial(1, overrides);
      await expectNothingSigned();

      const requestsBefore: number[] = [];
      spendLimit.beforeCommit = () => void requestsBefore.push(builder.requests.length);
      spendLimit.limit = 10n ** 30n;
      const bundle = await waitForBundle();
      const { nonce, gas, maxFeePerGas } = parseTransaction(bundle.txs[0]);
      const { sender } = planner.planned.at(-1)!.proof;
      expect(spendLimit.get({ sender, nonce: nonce! })).toEqual(gas! * maxFeePerGas!);
      expect(requestsBefore).toEqual([0]);
      expect(spendLimit.heldCount).toBe(0);
      await builder.mineHonestly(bundle);
      await expect(outcome).resolves.toEqual('published');
    });

    it('offers no proof that cannot be recorded, and offers it later with the same nonce', async () => {
      spendLimit.beforeCommit = () => Promise.reject(new Error('disk full'));
      await startLimited();
      const { outcome } = await submitPartial(1, { discretionary });
      await retryFastUntil(() => signedNonces.length > 0, 'the proof to be signed');
      await expectNothingSent();
      expect(builder.requests).toEqual([]);
      expect(node!.attempts.getPending()).toEqual([]);
      expect(spendLimit.heldCount).toBe(0);
      spendLimit.beforeCommit = () => {};
      await mine();
      await builder.mineHonestly(await waitForBundle());
      expect(getNonces()).toEqual([0]);
      await expect(outcome).resolves.toEqual('published');
    });

    it('does not limit the ordinary proof of an epoch, which goes while a partial one waits', async () => {
      hasPlanner = false;
      spendLimit.limit = 1n;
      await startLimited();
      const partial = await submitPartial(1);
      await expectNothingSigned();
      const full = await submit();
      await waitForPool();
      await mine();
      await expect(full.outcome).resolves.toEqual('published');
      await expect(partial.outcome).resolves.toEqual('superseded');
      expect(spendLimit.recorded.size).toBe(0);
    });

    it('does not limit one made by hand that has all of an epoch that is over', async () => {
      hasPlanner = false;
      spendLimit.limit = 1n;
      isEpochComplete = () => Promise.resolve(true);
      await startLimited();
      const { outcome } = await submitPartial(CHECKPOINTS);
      await waitForPool();
      await mine();
      await expect(outcome).resolves.toEqual('published');
      expect(spendLimit.asked).toEqual([]);
    });

    it.each<[string, number, () => Promise<boolean>]>([
      ['the epoch is not over', CHECKPOINTS, () => Promise.resolve(false)],
      ['it does not have the last checkpoint', CHECKPOINTS - 1, () => Promise.resolve(true)],
      ['the node cannot tell', CHECKPOINTS, () => Promise.reject(new Error('The archiver is down'))],
    ])('limits one made by hand if %s', async (_, length, isComplete) => {
      hasPlanner = false;
      spendLimit.limit = 1n;
      isEpochComplete = isComplete;
      await startLimited();
      await submitPartial(length);
      await expectNothingSigned();
    });

    it('knows after a restart what its private partial proofs can cost, and not the full ones', async () => {
      await startLimited();
      await submitPartial(1);
      await waitForBundle();
      const { sender } = planner.planned[0].proof;
      await changeExitAccount();
      await submitOfEpoch(1);
      await waitForBundles(2);
      expect(planner.planned[1].proof.sender).not.toEqual(sender);
      await restartNode();
      const spent = node!.attempts.getPartialSpend();
      expect(spent).toEqual([{ sender, nonce: 0, maxSpend: spendLimit.get({ sender, nonce: 0 }) }]);
    });

    describe('for those that need their exits', () => {
      beforeEach(async () => {
        builders = [builder.getSettings({ uses: ['proof', 'joint', 'guarded'] })];
        await deployForwarder({ withGuard: true });
        await chain.cheatCodes.etch(planner.guarded!.executor, SINGLE_REQUEST_EXECUTOR);
      });

      const guarded = {
        approveCost: async (cost: ProofSubmissionCost): Promise<ProofCostApproval | undefined> =>
          (await approveAll(cost)) && { needsExits: true },
      };

      it.each([
        ['part of an epoch', 1, false],
        ['all of an epoch that is over', CHECKPOINTS, true],
      ])('records the proof of %s and its check, each with its nonce', async (_, length, isComplete) => {
        isEpochComplete = () => Promise.resolve(isComplete);
        await startLimited();
        const { outcome } = await submitPartial(length, { discretionary: guarded });
        const bundle = await waitForBundle();
        const [proof, , check] = bundle.txs.map(tx => parseTransaction(tx));
        const { sender } = planner.planned[0].proof;
        for (const { nonce, gas, maxFeePerGas } of [proof, check]) {
          expect(spendLimit.get({ sender, nonce: nonce! })).toEqual(gas! * maxFeePerGas!);
        }
        expect(spendLimit.recorded.size).toBe(2);
        await builder.mineHonestly(bundle);
        await expect(outcome).resolves.toEqual('published');
      });

      it('signs none if the proof fits and its check does not', async () => {
        await startLimited();
        spendLimit.holdProofs = spends => {
          spendLimit.asked.push(spends);
          return Promise.resolve({ problem: 'It does not fit' });
        };
        await submitPartial(1, { discretionary: guarded });
        await expectNothingSigned();
        expect(spendLimit.asked[0]).toHaveLength(2);
      });
    });
  });

  describe('of discretionary proofs', () => {
    let isApproved: boolean;
    let minimumNew: number;

    beforeEach(async () => {
      isApproved = true;
      minimumNew = 1;
      await deployForwarder();
      keys.push(generatePrivateKey());
      await fund();
      await startNode();
    });

    const submitDiscretionary = (length = 1, id = 'discretionary') =>
      submit(length, {
        id,
        discretionary: {
          approveCost: async cost => ((await approveAll(cost)) && isApproved ? { minimumNew } : undefined),
        },
      });

    it('publishes one with an exit, once its own cost is approved', async () => {
      const { outcome } = await submitDiscretionary();
      await builder.mineHonestly(await waitForBundle());
      await expect(outcome).resolves.toEqual('published');
      const [{ proof }] = planner.planned;
      expect(costs.at(-1)).toEqual({ gasLimit: proof.gasLimit, maxFeePerGas: proof.maxFeePerGas, recordsProof: true });
    });

    it('signs nothing if its cost is not approved', async () => {
      isApproved = false;
      await submitDiscretionary();
      await retryFastUntil(() => costs.length > 0, 'the cost to be checked');
      await mine();
      expect(planner.planned).toEqual([]);
      expect(builder.requests).toEqual([]);
    });

    it('withholds dispatch and reports onNotSent for the attempt if terms change after signing', async () => {
      const phases: ProofCostApprovalContext[] = [];
      const notSent: string[] = [];
      await submit(1, {
        id: 'discretionary',
        discretionary: {
          approveCost: async (cost, context) => {
            phases.push(context);
            if (context.phase === 'revalidate') {
              return undefined;
            }
            return (await approveAll(cost)) ? { minimumNew: 1 } : undefined;
          },
          onNotSent: id => notSent.push(id),
        },
      });
      await retryFastUntil(() => notSent.length === 1, 'onNotSent after failed revalidation');
      const commit = phases.find(p => p.phase === 'commit');
      const revalidate = phases.find(p => p.phase === 'revalidate');
      expect(commit).toMatchObject({ attemptId: notSent[0] });
      expect(revalidate).toMatchObject({ attemptId: notSent[0] });
      expect(builder.requests).toEqual([]);
      expect(node!.attempts.getPending()).toEqual([]);
    });

    it('offers one that fails if it adds less than what was approved, and keeps that minimum on disk', async () => {
      minimumNew = 2;
      const { outcome } = await submitDiscretionary(CHECKPOINTS);
      const [transaction] = (await waitForBundle()).txs;
      await restartNode();
      expect(node!.attempts.getPending()).toMatchObject([{ minimumNew: 2, isDiscretionary: true }]);
      await expect(outcome).resolves.toBeDefined();
      const others = await chain.encodeProofOfOthers(2);
      const fees = { maxPriorityFeePerGas: 10n ** 11n, maxFeePerGas: 10n ** 12n };
      await chain.client.sendTransaction({ to: chain.rollup.address, data: others, gas: 3_000_000n, ...fees });
      await mine();
      await expect(builder.mine(transaction)).resolves.toEqual(['reverted']);
      await expect(getProven()).resolves.toEqual(2);
    });

    describe('after a miss', () => {
      const waitForEndOfOffer = () =>
        retryFastUntil(() => !Reflect.get(node!.attempts, 'isOffering'), 'the end of the offer');

      const getSenders = () => planner.planned.map(({ proof }) => proof.sender.toString());

      const expectEmptyPools = async () => {
        const pools = await Promise.all(node!.accounts.map(account => getPool(account.getSenderAddress())));
        expect(pools.flat()).toEqual([]);
      };

      /** Offers a proof that no block has, and waits for its next offer. */
      const miss = async (length?: number) => {
        const submitted = await submitDiscretionary(length);
        const bundle = await waitForBundle();
        await mine();
        await waitForBundles(2);
        return { ...submitted, transaction: bundle.txs[0] };
      };

      const setProvenByOthers = async (length: number) => {
        const data = await chain.encodeProofOfOthers(length);
        const fees = { maxPriorityFeePerGas: 10n ** 11n, maxFeePerGas: 10n ** 12n };
        await chain.client.sendTransaction({ to: chain.rollup.address, data, gas: 3_000_000n, ...fees });
        await mine();
        node!.service.onChainProven(BlockNumber(length));
      };

      it.each([
        ['with an exit', true],
        ['alone', false],
      ])('is offered again %s for each new block, with the same nonce, until one has it', async (_, hasExit) => {
        route = { proverNodeProofRoute: 'builders' };
        planner.hasExit = hasExit;
        await restartNode();
        const { outcome } = await submitDiscretionary();
        for (let i = 1; i <= 5; i++) {
          await waitForBundles(i);
          await expectEmptyPools();
          const next = (await client.getBlockNumber({ cacheTime: 0 })) + 1n;
          expect(BigInt(builder.bundles[i - 1].blockNumber)).toEqual(next);
          await mine();
        }
        await waitForBundles(6);
        await builder.mineHonestly(builder.bundles[5]);
        await expect(outcome).resolves.toEqual('published');
        expect(getNonces()).toEqual([0, 0, 0, 0, 0, 0]);
        expect(unique(getSenders())).toHaveLength(1);
        await waitForNoPending();
        await expectNothingSent();
        expect(builder.bundles).toHaveLength(6);
      });

      it('is offered again at the fees of each block, also if they are lower', async () => {
        for (const [i, baseFeeGwei] of [100n, 1n, 50n].entries()) {
          await chain.cheatCodes.setNextBlockBaseFeePerGas(baseFeeGwei * 10n ** 9n);
          await mine();
          if (i === 0) {
            await submitDiscretionary();
          }
          await waitForBundles(i + 1);
        }
        const [first, second, third] = planner.planned.map(({ proof }) => proof.maxFeePerGas);
        expect(second).toBeLessThan(first);
        expect(third).toBeGreaterThan(second);
        expect(costs.map(({ maxFeePerGas }) => maxFeePerGas)).toEqual(expect.arrayContaining([first, second, third]));
        // The account still has to outbid all of them.
        expect(getPlannedAccount().getPrivateTransaction()!.feesPerGas.maxFeePerGas).toEqual(first);
      });

      it.each([
        ['refuses it', refuse],
        ['does not answer', () => undefined],
      ])('is not offered again before L1 has another block, though the builder %s', async (_, answer) => {
        builder.answer = answer;
        await submitDiscretionary();
        await waitForBundle();
        const targetMs = Number(planner.planned[0].bundle.target.timestamp) * 1000;
        for (let i = 0; i < 3; i++) {
          chain.dateProvider.setTime(targetMs + i * SLOT_SECONDS * 1000 + 5000);
          await sleep(500);
        }
        expect(builder.bundles).toHaveLength(1);
        await expectEmptyPools();
        await mine();
        await waitForBundles(2);
      });

      it('waits while its cost is not approved, and is offered for the next block after it is', async () => {
        await submitDiscretionary();
        await waitForBundle();
        isApproved = false;
        for (let i = 0; i < 2; i++) {
          costs = [];
          await mine();
          await retryFastUntil(() => costs.length > 0, 'the cost to be checked');
        }
        await sleep(500);
        expect(builder.bundles).toHaveLength(1);
        isApproved = true;
        await mine();
        await waitForBundles(2);
        expect(getNonces()).toEqual([0, 0]);
      });

      it('is offered again after a restart, with the same nonce, once the block of the last offer is over', async () => {
        await submitDiscretionary();
        await waitForBundle();
        await restartNode();
        await submitDiscretionary();
        await sleep(1000);
        expect(builder.bundles).toHaveLength(1);
        await mine();
        await waitForBundles(2);
        expect(getNonces()).toEqual([0, 0]);
        expect(unique(getSenders())).toHaveLength(1);
      });

      it.each([
        ['through builders', 'builders'],
        ['with an exit', 'public'],
      ] as const)('is not sent to the pool %s, even if no endpoint answers until its deadline', async (_, type) => {
        route = { proverNodeProofRoute: type };
        await restartNode();
        builder.answer = () => undefined;
        const { outcome } = await submit(1, {
          id: 'discretionary',
          deadline: new Date(chain.dateProvider.now() + 100_000),
          discretionary: { approveCost: approveAll },
        });
        for (let i = 1; i <= 3; i++) {
          await waitForBundles(i);
          await expectEmptyPools();
          await mine();
        }
        await waitForBundles(4);
        // The next block after this one is too late.
        chain.dateProvider.setTime(deadline.getTime());
        chain.dateProvider.setTime(chain.dateProvider.now() - TEST_SUBMISSION_WINDOW_MS + 200_000);
        await mine();
        node!.service.onChainProven(BlockNumber(0));
        await expect(outcome).resolves.toEqual('expired');
        await expectEmptyPools();
        expect(builder.bundles).toHaveLength(4);
      });

      it('stays private while the mandatory ones go to the pool, which replace it there', async () => {
        route = { proverNodeProofRoute: 'public', proverNodeFastProofRoute: 'builders' };
        hasPlanner = false;
        await restartNode();
        await submitDiscretionary();
        await waitForBundle();
        await expectEmptyPools();
        await mine();
        await waitForBundles(2);
        const { outcome } = await submit(CHECKPOINTS);
        const [{ sender }] = node!.attempts.getPending();
        await mine();
        const account = node!.accounts.find(account => account.getSenderAddress().equals(sender));
        const ordinary = await waitForOrdinary(account);
        expect(Number(ordinary.nonce)).toEqual(0);
        await mine();
        await expect(outcome).resolves.toEqual('published');
        expect(getNonces()).toEqual([0, 0]);
      });

      it('goes to the pool while the mandatory ones stay private', async () => {
        route = { proverNodeProofRoute: 'builders', proverNodeFastProofRoute: 'public' };
        hasPlanner = false;
        await restartNode();
        const { outcome } = await submitDiscretionary();
        const isInPool = async () => {
          const pools = await Promise.all(node!.accounts.map(account => getPool(account.getSenderAddress())));
          return pools.flat().length > 0;
        };
        await retryFastUntil(isInPool, 'the discretionary proof');
        expect(builder.bundles).toEqual([]);
        await mine();
        await expect(outcome).resolves.toEqual('published');
        await submit(CHECKPOINTS);
        await waitForBundle();
        await expectEmptyPools();
      });

      it('goes the ordinary way if there is no exit for it any more, and those without exits do', async () => {
        const { outcome } = await miss();
        planner.hasExit = false;
        await mine();
        const ordinary = await waitForOrdinary(getPlannedAccount());
        expect(Number(ordinary.nonce)).toEqual(0);
        expect(costs.at(-1)!.maxFeePerGas).toBeGreaterThan(planner.planned[0].proof.maxFeePerGas);
        await mine();
        await expect(outcome).resolves.toEqual('published');
      });

      it('is not paid for twice, also after a restart', async () => {
        const verifier = await chain.getVerifier();
        const code = await chain.client.getCode({ address: verifier.toString() });
        const { txs } = await submitDiscretionary().then(waitForBundle);
        await chain.cheatCodes.etch(verifier, RETURN_FALSE);
        await expect(builder.mine(txs[0])).resolves.toEqual(['reverted']);
        await chain.cheatCodes.etch(verifier, code!);
        await waitForNoPending();
        await expectNothingSent();
        await restartNode();
        await submitDiscretionary();
        await expectNothingSent();
        expect(builder.bundles).toHaveLength(1);
      });

      it('is offered again if the proof of another epoch used its nonce in the pool, and landed', async () => {
        planner.hasExit = true;
        await submitDiscretionary(CHECKPOINTS);
        await waitForBundle();
        const other = node!.accounts.find(account => account !== getPlannedAccount())!;
        await chain.cheatCodes.setBalance(other.getSenderAddress(), 0n);
        // Does not prove what the other one adds.
        prover = EthAddress.random();
        const { outcome } = await submit(1, {
          id: 'urgent',
          epoch: EpochNumber(1),
          deadline: new Date(chain.dateProvider.now() + 100_000),
        });
        await expectReplacement();
        await mine();
        await expect(outcome).resolves.toEqual('published');
        await chain.cheatCodes.setBalance(other.getSenderAddress(), parseEther('10'));
        await mine();
        await waitForBundles(2);
      });

      it('is not offered again if a transaction that nobody knows used its nonce', async () => {
        await miss();
        const [{ nonce }] = node!.attempts.getPending();
        await getPlannedAccount().sendTransaction({ to: EthAddress.random().toString(), data: '0x' });
        await mine();
        await waitForNoPending();
        expect(nonce).toEqual(0);
        await expectNothingSent();
        await restartNode();
        await submitDiscretionary();
        await expectNothingSent();
        expect(getNonces()).toEqual([0, 0]);
      });

      it('can still be mined late', async () => {
        const { outcome, transaction } = await miss();
        await expect(builder.mine(transaction)).resolves.toEqual(['success']);
        await waitForNoPending();
        await expect(getProven()).resolves.toEqual(1);
        await expect(outcome).resolves.toEqual('published');
        await expectNothingSent();
      });

      it('ends once somebody else proves the same, and then its transaction only costs a check', async () => {
        const { outcome, transaction } = await miss();
        await setProvenByOthers(1);
        await expect(outcome).resolves.toEqual('superseded');
        await expect(builder.mine(transaction)).resolves.toEqual(['reverted']);
        const { gasUsed } = await chain.client.getTransactionReceipt({ hash: keccak256(transaction) });
        expect(gasUsed).toBeLessThan(150_000n);
        await waitForNoPending();
      });

      it('leaves its account to the next mandatory proof, which goes first after the block of its offer', async () => {
        const { outcome } = await miss();
        planner.hasExit = false;
        const mandatory = await submit();
        await sleep(1000);
        await expectEmptyPools();
        await mine();
        await expectReplacement();
        await mine();
        await expect(mandatory.outcome).resolves.toEqual('published');
        await expect(outcome).resolves.toEqual('superseded');
        await waitForNoPending();
        expect(observed).toMatchObject([
          { nonce: 0, channel: 'bundle', purpose: 'discretionary_proof' },
          { nonce: 0, channel: 'bundle', purpose: 'discretionary_proof' },
          { nonce: 0, channel: 'public', purpose: 'mandatory_proof' },
        ]);
      });

      describe('if there is a longer one', () => {
        it('offers that one with the same account and nonce, also after a restart', async () => {
          const { outcome } = await miss();
          const longer = await submitDiscretionary(2, 'longer');
          await mine();
          await waitForBundles(3);
          await restartNode();
          await expect(outcome).resolves.toEqual('withdrawn');
          await expect(longer.outcome).resolves.toBeDefined();
          const longest = await submitDiscretionary(CHECKPOINTS, 'longest');
          await mine();
          await waitForBundles(4);
          await builder.mineHonestly(builder.bundles[3]);
          await expect(longest.outcome).resolves.toEqual('published');
          expect(planner.planned.map(({ proof }) => proof.toCheckpoint)).toEqual([1, 1, 2, CHECKPOINTS]);
          expect(getNonces()).toEqual([0, 0, 0, 0]);
          expect(unique(getSenders())).toHaveLength(1);
          await waitForNoPending();
          await expectNothingSent();
        });

        it('offers the shorter one again if the cost of the longer one is not approved any more', async () => {
          await submitDiscretionary(2, 'longer');
          await waitForBundle();
          minimumNew = 2;
          await submitDiscretionary(1, 'shorter');
          await mine();
          await waitForBundles(2);
          node!.service.withdraw('longer');
          minimumNew = 1;
          await mine();
          await waitForBundles(3);
          expect(planner.planned.map(({ proof }) => proof.toCheckpoint)).toEqual([2, 2, 1]);
          expect(getNonces()).toEqual([0, 0, 0]);
        });

        it('has a cost for that one once the block is over, and still keeps an account for the mandatory ones', async () => {
          await submitDiscretionary();
          await waitForBundle();
          await expect(node!.estimateDiscretionaryCost()).resolves.toBeUndefined();
          isApproved = false;
          await mine();
          await retryFastUntil(() => node!.attempts.getReplaceableAccounts().length > 0, 'the block to be seen');
          await waitForEndOfOffer();
          await retryFastUntil(async () => !!(await node!.estimateDiscretionaryCost()), 'the cost');
          const other = node!.accounts.find(account => account !== getPlannedAccount())!;
          await chain.cheatCodes.setBalance(other.getSenderAddress(), 0n);
          await expect(node!.estimateDiscretionaryCost()).resolves.toBeUndefined();
        });

        it('follows both after a crash before that one is sent, and L1 only mines one of them', async () => {
          await submitDiscretionary();
          const [transaction] = (await waitForBundle()).txs;
          const openBundleStore = async (): Promise<IL1BundleStore> => {
            const store = await createL1BundleStore({ dataDirectory, dataStoreMapSizeKb: 10_000 });
            const save = store.saveBundles.bind(store);
            store.saveBundles = async (...args) => {
              await save(...args);
              if (planner.planned.length === 2) {
                throw new Error('Crash');
              }
            };
            return store;
          };
          await restartNode({ openBundleStore });
          await submitDiscretionary(2, 'longer');
          await mine();
          await retryFastUntil(() => planner.planned.length === 2, 'the exit to be asked for');
          await waitForEndOfOffer();
          await restartNode();
          expect(builder.bundles).toHaveLength(1);
          expect(node!.attempts.getPending().map(({ nonce }) => nonce)).toEqual([0, 0]);
          expect(unique(getSenders())).toHaveLength(1);
          await expect(builder.mine(transaction)).resolves.toEqual(['success']);
          await waitForNoPending();
          await expect(getProven()).resolves.toEqual(1);
          await expectNothingSent();
        });

        it('leaves the shorter one to the relayer if an L1 reorg puts it in the place of the longer one', async () => {
          const { transaction } = await miss();
          const longer = await submitDiscretionary(2, 'longer');
          await mine();
          await waitForBundles(3);
          await builder.mineHonestly(builder.bundles[2]);
          await expect(longer.outcome).resolves.toEqual('published');
          await waitForNoPending();
          await chain.cheatCodes.reorgWithReplacement(1, [[transaction]]);
          await expect(getStatus(transaction)).resolves.toEqual('success');
          await expect(getProven()).resolves.toEqual(1);
          await expectNothingSent();
          expect(node!.attempts.getPending()).toEqual([]);
          expect(builder.bundles).toHaveLength(3);
        });

        it('signs nothing for the nonce of the first one if that lands while it is prepared', async () => {
          await submitDiscretionary();
          const [transaction] = (await waitForBundle()).txs;
          const { promise, resolve } = promiseWithResolvers<void>();
          planner.before = () => promise;
          const longer = await submitDiscretionary(2, 'longer');
          await mine();
          await retryFastUntil(() => planner.planned.length === 2, 'the exit to be asked for');
          await expect(builder.mine(transaction)).resolves.toEqual(['success']);
          resolve();
          await waitForBundles(2);
          await builder.mineHonestly(builder.bundles[1]);
          await expect(longer.outcome).resolves.toEqual('published');
          expect(getNonces()).toEqual([0, 1]);
        });

        it.each([
          ['first', [100n, 1n]],
          ['last', [1n, 100n]],
        ])('can still replace all of them with a mandatory one if the %s one has higher fees', async (_, baseFees) => {
          const setBaseFee = async (baseFeeGwei: bigint) => {
            await chain.cheatCodes.setNextBlockBaseFeePerGas(baseFeeGwei * 10n ** 9n);
            await mine();
          };
          await setBaseFee(baseFees[0]);
          await submitDiscretionary();
          await waitForBundle();
          await submitDiscretionary(2, 'longer');
          await setBaseFee(baseFees[1]);
          await waitForBundles(2);
          planner.hasExit = false;
          const mandatory = await submit();
          await mine();
          const ordinary = await expectReplacement();
          const highest = Math.max(...planner.planned.slice(0, 2).map(({ proof }) => Number(proof.maxFeePerGas)));
          expect(Number(ordinary.maxFeePerGas)).toBeGreaterThanOrEqual(highest * 1.1);
          await mine();
          await expect(mandatory.outcome).resolves.toEqual('published');
          await waitForNoPending();
        });
      });

      it('sends nothing if somebody else proves the same while it is prepared', async () => {
        const { promise, resolve } = promiseWithResolvers<void>();
        planner.before = () => promise;
        const { outcome } = await submitDiscretionary();
        await retryFastUntil(() => planner.planned.length > 0, 'the exit to be asked for');
        await setProvenByOthers(1);
        resolve();
        await expect(outcome).resolves.toEqual('superseded');
        await expectNothingSent();
      });
    });

    describe('behind the pending proposal of its last checkpoint', () => {
      const LENGTH = CHECKPOINTS + 1;
      const PRICE_MODIFIER = -50n;
      let proposal: PendingProposal;
      let forget: () => void;
      let isPending: boolean;

      const restart = () => restartNode();

      const submitWithProposal = () =>
        submit(LENGTH, {
          id: 'with-proposal',
          discretionary: { approveCost: approveAll },
          pendingProposal: { proposal, isPending: () => Promise.resolve(isPending) },
        });

      beforeEach(async () => {
        isPending = true;
        route = { proverNodeProofRoute: 'builders' };
        ({ proposal, forget } = await chain.signProposal({ feeAssetPriceModifier: PRICE_MODIFIER }));
        await restart();
      });

      afterEach(() => forget());

      it.each([
        ['alone', false],
        ['with an exit', true],
      ])('is published %s in the block of the proposal, which goes first as it was signed', async (_, hasExit) => {
        planner.hasExit = hasExit;
        const { outcome } = await submitWithProposal();
        const bundle = await waitForBundle();
        expect(bundle.txs).toHaveLength(hasExit ? 3 : 2);
        expect(bundle.txs[0]).toEqual(proposal.serializedTransaction);
        const { sender, call } = proposal;
        const planned = { sender, ...call, feeAssetPriceModifier: PRICE_MODIFIER };
        expect(planner.planned).toMatchObject([{ bundle: { proposal: planned } }]);
        // Whoever approves the cost has to know the price that the proposal leaves.
        expect(costs.length).toBeGreaterThan(0);
        expect(unique(costs.map(({ feeAssetPriceModifier }) => feeAssetPriceModifier))).toEqual([PRICE_MODIFIER]);
        await expect(builder.mineHonestly(bundle)).resolves.toHaveLength(bundle.txs.length);
        await expect(outcome).resolves.toEqual('published');
        await expect(getProven()).resolves.toEqual(LENGTH);
        // The proposal is of another node, and its proof never goes alone.
        expect(observed).toMatchObject([
          { hash: keccak256(bundle.txs[1]), channel: 'bundle', purpose: 'discretionary_proof' },
        ]);
      });

      it('is published without an exit that fails', async () => {
        planner.overrides = { to: chain.rollup.address, data: '0x12345678' };
        const { outcome } = await submitWithProposal();
        const bundle = await waitForBundle();
        expect(bundle.txs).toHaveLength(3);
        await expect(builder.mineHonestly(bundle)).resolves.toHaveLength(2);
        await expect(outcome).resolves.toEqual('published');
        await expect(getProven()).resolves.toEqual(LENGTH);
      });

      it('counts as published if it is withdrawn right after its block', async () => {
        const last = await client.getBlock();
        let isBehind = true;
        const slow = new Proxy(client, {
          get: (target, property) =>
            property === 'getBlock' && isBehind ? () => Promise.resolve(last) : Reflect.get(target, property),
        });
        await restartNode({ client: slow, pollIntervalMs: 60_000 });
        const { outcome, candidate } = await submitWithProposal();
        await builder.mineHonestly(await waitForBundle());
        isBehind = false;
        node!.service.withdraw(candidate.id);
        await expect(outcome).resolves.toEqual('published');
      });

      it('is offered again for each block while the proposal is pending, and never sent to the pool', async () => {
        await submitWithProposal();
        for (let i = 1; i <= 3; i++) {
          await waitForBundles(i);
          expect(builder.bundles[i - 1].txs[0]).toEqual(proposal.serializedTransaction);
          const pools = await Promise.all(node!.accounts.map(account => getPool(account.getSenderAddress())));
          expect(pools.flat()).toEqual([]);
          await mine();
        }
        await waitForBundles(4);
        isPending = false;
        await mine();
        await expectNothingSent();
        expect(builder.bundles).toHaveLength(4);
        expect(unique(builder.bundles.map(({ txs }) => parseTransaction(txs[1]).nonce))).toEqual([0]);
      });

      it('has another offer with the same nonce once L1 has the checkpoint, also after a restart', async () => {
        const { candidate } = await submitWithProposal();
        const first = await waitForBundle();
        await builder.mine(proposal.serializedTransaction);
        node!.service.withdraw(candidate.id);
        await restart();
        const count = builder.bundles.length;
        costs = [];
        const { outcome } = await submitDiscretionary(LENGTH);
        await waitForBundles(count + 1);
        expect(unique(costs.map(({ feeAssetPriceModifier }) => feeAssetPriceModifier))).toEqual([undefined]);
        const second = builder.bundles[count];
        const [before, after] = [first.txs[1], second.txs[0]];
        expect(parseTransaction(after).nonce).toEqual(parseTransaction(before).nonce);
        await expect(recoverSignedTransactionAddress(after)).resolves.toEqual(
          await recoverSignedTransactionAddress(before),
        );
        await builder.mineHonestly(second);
        await expect(outcome).resolves.toEqual('published');
        await expect(getStatus(before)).resolves.toBeUndefined();
      });

      it('gives way to a shorter proof if L1 never gets the proposal', async () => {
        await submitWithProposal();
        const [, missed] = (await waitForBundle()).txs;
        await submitDiscretionary(CHECKPOINTS, 'shorter');
        await sleep(1500);
        // The builder can still put the first bundle in its block.
        expect(builder.bundles).toHaveLength(1);
        await mine();
        await retryFastUntil(() => builder.bundles.length > 1, 'the shorter proof', 30);
        const [transaction] = builder.bundles[1].txs;
        expect(parseTransaction(transaction).nonce).toEqual(parseTransaction(missed).nonce);
        await expect(recoverSignedTransactionAddress(transaction)).resolves.toEqual(
          await recoverSignedTransactionAddress(missed),
        );
      });

      it('is not signed if the proposal is not pending any more', async () => {
        isPending = false;
        await submitWithProposal();
        await retryFastUntil(() => costs.length > 1, 'the cost to be checked');
        await expectNothingSent();
        expect(builder.requests).toEqual([]);
        expect(node!.attempts.getPending()).toEqual([]);
      });

      it('is not signed if L1 has the proposal already', async () => {
        await builder.mine(proposal.serializedTransaction);
        await submitWithProposal();
        await expectNothingSent();
        expect(builder.requests).toEqual([]);
      });

      it('is not signed if no builder takes proposals', async () => {
        builders = [builder.getSettings({ uses: ['proof', 'joint'] })];
        await restart();
        await submitWithProposal();
        await expectNothingSent();
        expect(costs).toEqual([]);
        expect(builder.requests).toEqual([]);
      });

      it('only holds back a mandatory proof until the block of its offer', async () => {
        await submitWithProposal();
        await waitForBundle();
        prover = EthAddress.random();
        const { outcome } = await submit();
        await sleep(500);
        expect(builder.bundles).toHaveLength(1);
        await passBlock();
        await waitForBundles(2);
        expect(planner.planned[1].proof.toCheckpoint).toEqual(CHECKPOINTS);
        await mine();
        await expectReplacement();
        await mine();
        await expect(outcome).resolves.toEqual('published');
        await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      });
    });

    describe('with the clock of L1', () => {
      /** Leaves some time until the slot of the next L1 block. */
      const setTimeLeft = async (ms: number) => {
        const { timestamp } = await client.getBlock();
        chain.dateProvider.setTime((Number(timestamp) + SLOT_SECONDS) * 1000 - ms);
      };

      const getNextBlock = async () => (await client.getBlockNumber({ cacheTime: 0 })) + 1n;

      beforeEach(async () => {
        route = { proverNodeProofRoute: 'builders' };
        await restartNode();
      });

      describe.each<[string, () => Promise<{ outcome: Promise<unknown> }>]>([
        ['one of a full epoch', () => submit()],
        ['a partial one that the prover has to send', () => submit(CHECKPOINTS, { kind: 'partial' })],
        ['one that only tips pay for', () => submitDiscretionary()],
      ])('with %s', (_, submitProof) => {
        it('is for the next L1 block even if its slot is close, and waits for an exit until shortly before', async () => {
          planner.before = () => new Promise(() => {});
          await setTimeLeft(3500);
          await submitProof();
          const bundle = await waitForBundle();
          expect(bundle.txs).toHaveLength(1);
          expect(BigInt(bundle.blockNumber)).toEqual(await getNextBlock());
          const [{ bundle: planned }] = planner.planned;
          const timeLeftMs = Number(planned.target.timestamp) * 1000 - chain.dateProvider.now();
          expect(timeLeftMs).toBeGreaterThan(0);
          expect(timeLeftMs).toBeLessThan(2100);
        });

        it('does not wait for an exit if there is only time to send the proof', async () => {
          const { promise, resolve } = promiseWithResolvers<void>();
          planner.before = () => promise;
          await setTimeLeft(1900);
          await submitProof();
          const bundle = await waitForBundle();
          resolve();
          expect(bundle.txs).toHaveLength(1);
          expect(BigInt(bundle.blockNumber)).toEqual(await getNextBlock());
        });

        it('takes the exits that are signed when the wait ends, if others are not', async () => {
          planner.before = signal => new Promise(resolve => signal.addEventListener('abort', () => resolve()));
          await setTimeLeft(2500);
          await submitProof();
          expect((await waitForBundle()).txs).toHaveLength(2);
        });
      });

      it('leaves out an exit that got too old', async () => {
        planner.validUntilMs = chain.dateProvider.now() - 1;
        await setTimeLeft(11_000);
        await submit();
        expect((await waitForBundle()).txs).toHaveLength(1);
      });

      it('does not wait for exits in the time that a full proof has to go to the public pool', async () => {
        planner.before = () => new Promise(() => {});
        await setTimeLeft(11_000);
        const timer = new Timer();
        await submit(CHECKPOINTS, { deadline: new Date(chain.dateProvider.now() + PUBLIC_RESERVE_MS + 1500) });
        expect((await waitForBundle()).txs).toHaveLength(1);
        expect(timer.ms()).toBeLessThan(3500);
      });

      it('stops waiting for exits once a mandatory proof of another epoch can go too', async () => {
        planner.before = signal => new Promise(resolve => signal.addEventListener('abort', () => resolve()));
        await setTimeLeft(11_000);
        const first = await makeCandidate();
        const other = await makeOfEpoch(1);
        void node!.service.submit(first);
        await retryFastUntil(() => planner.planned.length === 1, 'the plan of the first one');
        const timer = new Timer();
        void node!.service.submit(other);
        expect((await waitForBundle()).txs).toHaveLength(2);
        expect(timer.ms()).toBeLessThan(2500);
      });

      it('does not wait for exits if the wait is set to 0', async () => {
        route = { ...route, proverNodeMaxExitPlanningMs: 0 };
        await restartNode();
        planner.before = () => new Promise(() => {});
        await setTimeLeft(11_000);
        const timer = new Timer();
        await submit();
        expect((await waitForBundle()).txs).toHaveLength(1);
        expect(timer.ms()).toBeLessThan(2500);
      });

      it('does not wait for exits if mandatory proofs of two epochs can go', async () => {
        planner.before = signal => new Promise(resolve => signal.addEventListener('abort', () => resolve()));
        await setTimeLeft(11_000);
        const candidates = [await makeCandidate(), await makeOfEpoch(1)];
        const timer = new Timer();
        candidates.forEach(candidate => void node!.service.submit(candidate));
        await waitForBundle();
        expect(timer.ms()).toBeLessThan(2500);
      });

      it('sends it at once if an exit is ready early', async () => {
        await setTimeLeft(11_000);
        const timer = new Timer();
        await submitDiscretionary();
        const bundle = await waitForBundle();
        expect(bundle.txs).toHaveLength(2);
        expect(timer.ms()).toBeLessThan(4000);
      });

      it.each<[string, () => Promise<unknown>, () => Promise<{ outcome: Promise<unknown> }>]>([
        ['there is another block', () => mine(), () => submitDiscretionary()],
        [
          'a reorg replaces the last block',
          () => chain.cheatCodes.reorgWithReplacement(1),
          () => submitDiscretionary(),
        ],
        ['there is another block, for a mandatory one,', () => mine(), () => submit(CHECKPOINTS, { kind: 'partial' })],
      ])('prepares it again if %s meanwhile', async (_, change, submitProof) => {
        planner.before = async () => {
          planner.before = () => {};
          await change();
          await setTimeLeft(11_000);
        };
        // So that a reorg does not take back the contracts.
        await mine();
        const { outcome } = await submitProof();
        const bundle = await waitForBundle();
        const { number, hash } = await client.getBlock();
        expect(BigInt(bundle.blockNumber)).toEqual(number + 1n);
        expect(planner.planned).toHaveLength(2);
        expect(planner.planned[1].bundle.target.parent).toEqual({ number, hash });
        await builder.mineHonestly(bundle);
        await expect(outcome).resolves.toEqual('published');
      });
    });

    describe('when time passes or something changes while it is prepared', () => {
      /** Only moves when a test says so. */
      let clock: ManualDateProvider;
      /** Runs once, after the bundle is on disk and before the node checks it for the last time. */
      let onRecorded: (() => Promise<unknown>) | undefined;
      /** Runs once, after the last check of the node and before the transport does its own. */
      let onOffer: (() => Promise<unknown>) | undefined;
      /** Whether the node can delete the attempt. */
      let canDelete: boolean;
      let restart: () => Promise<unknown>;

      const storeConfig = () => ({ dataDirectory, dataStoreMapSizeKb: 10_000 });

      const openBundleStore = async (): Promise<IL1BundleStore> => {
        const store = await createL1BundleStore(storeConfig());
        const save = store.saveBundles.bind(store);
        store.saveBundles = async bundles => {
          await save(bundles);
          const run = onRecorded;
          onRecorded = undefined;
          await run?.();
        };
        return store;
      };

      const openAttemptStore = async (): Promise<IPrivateProofAttemptStore> => {
        const store = await createPrivateProofAttemptStore(storeConfig());
        const remove = store.delete.bind(store);
        store.delete = ids => (canDelete ? remove(ids) : Promise.reject(new Error('Disk full')));
        return store;
      };

      const setTimeLeft = async (ms: number) => {
        const { timestamp } = await client.getBlock();
        clock.setTime((Number(timestamp) + SLOT_SECONDS) * 1000 - ms);
      };

      const getNextBlock = async () => (await client.getBlockNumber({ cacheTime: 0 })) + 1n;

      beforeEach(async () => {
        canDelete = true;
        clock = new ManualDateProvider(chain.dateProvider.now());
        route = { proverNodeProofRoute: 'builders' };
        const beforeOffer = () => {
          const run = onOffer;
          onOffer = undefined;
          return run?.();
        };
        restart = () => restartNode({ openBundleStore, openAttemptStore }, { beforeOffer, dateProvider: clock });
        await restart();
        // So that a reorg does not take back the contracts.
        await mine();
        await setTimeLeft(11_000);
      });

      it.each<[string, number, boolean, () => ReturnType<typeof submit>]>([
        ['a discretionary proof with its exit', 700, true, () => submitDiscretionary()],
        ['a discretionary proof alone', 200, false, () => submitDiscretionary()],
        ['a mandatory proof with its exit', 200, true, () => submit()],
        ['a mandatory proof alone', 1, false, () => submit()],
      ])('sends %s with %i ms left before the next block', async (_, timeLeftMs, hasExit, send) => {
        planner.hasExit = hasExit;
        await setTimeLeft(timeLeftMs);
        const { outcome } = await send();
        const bundle = await waitForBundle();
        expect(bundle.txs).toHaveLength(hasExit ? 2 : 1);
        expect(BigInt(bundle.blockNumber)).toEqual(await getNextBlock());
        await builder.mineHonestly(bundle);
        await expect(outcome).resolves.toEqual('published');
      });

      /** Moves the clock once at some point of an attempt. */
      const stages: [string, (move: () => void) => void][] = [
        ['before it is signed', move => (planner.before = move)],
        ['once it is recorded', move => (onRecorded = () => Promise.resolve(move()))],
        ['right before it is sent', move => (onOffer = () => Promise.resolve(move()))],
      ];

      it.each(stages)('still sends it if there is almost no time left %s', async (_, at) => {
        at(() => clock.advanceTimeMs(10_900));
        await submitDiscretionary();
        const bundle = await waitForBundle();
        expect(bundle.txs).toHaveLength(2);
        expect(BigInt(bundle.blockNumber)).toEqual(await getNextBlock());
        expect(planner.planned).toHaveLength(1);
      });

      it('waits for an exit until the lead that is set, however short', async () => {
        route = { ...route, proverNodeDispatchLeadMs: 100 };
        await restart();
        planner.before = () => new Promise(() => {});
        await setTimeLeft(700);
        const timer = new Timer();
        await submitDiscretionary();
        const bundle = await waitForBundle();
        expect(timer.ms()).toBeGreaterThan(590);
        expect(bundle.txs).toHaveLength(1);
        expect(BigInt(bundle.blockNumber)).toEqual(await getNextBlock());
      });

      it('waits for the next block if the slot of this one has started', async () => {
        await setTimeLeft(0);
        await submitDiscretionary();
        await sleep(1000);
        expect(planner.planned).toEqual([]);
        await mine();
        await setTimeLeft(11_000);
        const bundle = await waitForBundle();
        expect(BigInt(bundle.blockNumber)).toEqual(await getNextBlock());
      });

      it.each<[string, () => Promise<unknown>]>([
        ['another block', () => mine()],
        ['a reorg of the same height', () => chain.cheatCodes.reorgWithReplacement(1)],
      ])('prepares it again after %s, with new fees and a new approval', async (_, change) => {
        onRecorded = async () => {
          await chain.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('30'));
          await change();
          await setTimeLeft(11_000);
        };
        const { outcome } = await submitDiscretionary();
        const bundle = await waitForBundle();
        const { number, hash } = await client.getBlock();
        expect(BigInt(bundle.blockNumber)).toEqual(number + 1n);
        const [first, second] = planner.planned;
        expect(second.bundle.target.parent).toEqual({ number, hash });
        expect(second.proof.maxFeePerGas).toBeGreaterThan(first.proof.maxFeePerGas);
        expect(costs.at(-1)!.maxFeePerGas).toEqual(second.proof.maxFeePerGas);
        await builder.mineHonestly(bundle);
        await expect(outcome).resolves.toEqual('published');
        expect(builder.bundles).toHaveLength(1);
        // Nobody ever had the first one.
        expect(observed.map(({ hash }) => hash)).toEqual([keccak256(bundle.txs[0])]);
      });

      it('goes on replacing a shorter proof that missed its block if a longer one is not sent', async () => {
        await submitDiscretionary();
        const [missed] = (await waitForBundle()).txs;
        const waitForEndOfAttempt = () =>
          retryFastUntil(() => !Reflect.get(node!.attempts, 'isOffering'), 'the end of the offer');
        const recorded = promiseWithResolvers<void>();
        onRecorded = () => Promise.resolve((isApproved = false)).then(() => recorded.resolve());
        await submitDiscretionary(2, 'longer');
        await mine();
        await recorded.promise;
        await waitForEndOfAttempt();
        expect(node!.attempts.getPending()).toMatchObject([{ hash: keccak256(missed) }]);

        planner.hasExit = false;
        const mandatory = await submit();
        await passBlock();
        await expectReplacement();
        await mine();
        await expect(mandatory.outcome).resolves.toEqual('published');
        await waitForNoPending();
      });

      it.each(stages)('waits for the next block if the slot of this one starts %s', async (_, at) => {
        const started = promiseWithResolvers<void>();
        at(() => {
          planner.before = () => {};
          clock.advanceTimeMs(11_000);
          started.resolve();
        });
        await submitDiscretionary();
        await started.promise;
        await sleep(1000);
        expect(builder.requests).toEqual([]);
        expect(node!.attempts.getPending()).toEqual([]);
        await mine();
        await setTimeLeft(11_000);
        const bundle = await waitForBundle();
        expect(BigInt(bundle.blockNumber)).toEqual(await getNextBlock());
      });

      it('sends nothing if its cost is not approved any more, and can offer it later', async () => {
        onRecorded = () => Promise.resolve((isApproved = false));
        await submitDiscretionary();
        await retryFastUntil(() => onRecorded === undefined, 'the bundle to be recorded');
        await sleep(1000);
        expect(builder.requests).toEqual([]);
        expect(node!.attempts.getPending()).toEqual([]);

        isApproved = true;
        await restartNode();
        await submitDiscretionary();
        expect((await waitForBundle()).txs).toHaveLength(2);
      });

      it('sends nothing if the proposal that it needs is not pending any more, and can offer it later', async () => {
        const { proposal, forget } = await chain.signProposal();
        let isPending = true;
        const submitWithProposal = () =>
          submit(CHECKPOINTS + 1, {
            id: 'with-proposal',
            discretionary: { approveCost: approveAll },
            pendingProposal: { proposal, isPending: () => Promise.resolve(isPending) },
          });
        try {
          onRecorded = () => Promise.resolve((isPending = false));
          await submitWithProposal();
          await retryFastUntil(() => !isPending, 'the bundle to be recorded');
          await sleep(1000);
          expect(builder.requests).toEqual([]);
          expect(node!.attempts.getPending()).toEqual([]);
          expect(observed).toEqual([]);

          isPending = true;
          await restartNode();
          await submitWithProposal();
          expect((await waitForBundle()).txs).toHaveLength(3);
        } finally {
          forget();
        }
      });

      it('sends nothing if nobody wants it any more', async () => {
        const recorded = promiseWithResolvers<void>();
        onRecorded = () => Promise.resolve(recorded.resolve()).then(() => node!.service.withdraw('discretionary'));
        const { outcome } = await submitDiscretionary();
        await recorded.promise;
        await expect(outcome).resolves.toEqual('withdrawn');
        await expectNothingSent();
        expect(builder.requests).toEqual([]);
        expect(node!.attempts.getPending()).toEqual([]);
      });

      it('sends nothing if a mandatory proof is withdrawn, and can offer it later', async () => {
        const recorded = promiseWithResolvers<void>();
        onRecorded = () => Promise.resolve(recorded.resolve()).then(() => node!.service.withdraw('mandatory'));
        const { outcome } = await submit(1, { id: 'mandatory', kind: 'partial' });
        await recorded.promise;
        await expect(outcome).resolves.toEqual('withdrawn');
        await sleep(1000);
        expect(builder.requests).toEqual([]);
        expect(node!.attempts.getPending()).toEqual([]);

        await mine();
        await setTimeLeft(11_000);
        const again = await submit(1, { id: 'again', kind: 'partial' });
        await builder.mineHonestly(await waitForBundle());
        await expect(again.outcome).resolves.toEqual('published');
      });

      it.each([
        ['mandatory', () => submit(1, { kind: 'partial' })],
        ['discretionary', () => submitDiscretionary()],
      ])(
        'offers a %s proof for the next block if the transport finds that it is late for this one',
        async (_, send) => {
          const offered = promiseWithResolvers<void>();
          onOffer = () => setTimeLeft(0).then(offered.resolve);
          const { outcome } = await send();
          await offered.promise;
          await sleep(1000);
          expect(builder.requests).toEqual([]);
          expect(node!.attempts.getPending()).toEqual([]);
          await mine();
          // Still within the slot that the attempt can wait for.
          await setTimeLeft(11_900);
          const bundle = await waitForBundle();
          expect(BigInt(bundle.blockNumber)).toEqual(await getNextBlock());
          await builder.mineHonestly(bundle);
          await expect(outcome).resolves.toEqual('published');
          expect(builder.bundles).toHaveLength(1);
          // Only one of those with the same nonce is mined.
          expect(observed.map(({ nonce }) => nonce)).toEqual([0, 0]);
          expect(observed.at(-1)!.hash).toEqual(keccak256(bundle.txs[0]));
        },
      );

      it('is offered for the next block even if the attempt that was not sent stays on disk', async () => {
        canDelete = false;
        onRecorded = () => mine();
        const { outcome } = await submitDiscretionary();
        const bundle = await waitForBundle();
        expect(planner.planned).toHaveLength(2);
        expect(getNonces()).toEqual([0]);
        await builder.mineHonestly(bundle);
        await expect(outcome).resolves.toEqual('published');
      });

      it('sends a mandatory proof the ordinary way if there is no time for another attempt', async () => {
        onRecorded = async () => {
          await mine();
          await setTimeLeft(11_000);
          deadline.setTime(clock.now() + 100_000);
        };
        const { outcome } = await submit();
        const [account] = await Promise.race(
          node!.accounts.map(account => waitForOrdinary(account).then(() => [account])),
        );
        expect(account).toEqual(getPlannedAccount());
        await mine();
        await expect(outcome).resolves.toEqual('published');
        expect(builder.requests).toEqual([]);
        expect(planner.planned).toHaveLength(1);
      });
    });

    describe('that nobody wants any more', () => {
      const submitAnother = () =>
        submitOfEpoch(1, {
          id: 'another discretionary',
          discretionary: { approveCost: approveAll },
        });

      const setBaseFee = async (baseFee: bigint) => {
        await chain.cheatCodes.setNextBlockBaseFeePerGas(baseFee);
        await mine();
      };

      beforeEach(async () => {
        await setBaseFee(100n * 10n ** 9n);
        const { outcome, candidate } = await submitDiscretionary();
        await waitForBundle();
        node!.service.withdraw(candidate.id);
        await expect(outcome).resolves.toEqual('withdrawn');
        costs = [];
      });

      it('sends nothing, and uses the account for no other discretionary proof', async () => {
        await submitAnother();
        await expectNothingSent();
        expect(costs).toEqual([]);
        expect(node!.attempts.getPending()).toHaveLength(1);
      });

      it('uses the nonce for the next mandatory proof, and then the account for discretionary ones', async () => {
        planner.hasExit = false;
        const discretionary = await submitAnother();
        // Leaves something new for the discretionary one.
        prover = EthAddress.random();
        const mandatory = await submit(1, { id: 'mandatory', epoch: EpochNumber(2) });
        await expectReplacement();
        await mine();
        await expect(mandatory.outcome).resolves.toEqual('published');
        await waitForNoPending();
        expect(builder.bundles).toHaveLength(1);
        node!.service.onChainProven(BlockNumber(CHECKPOINTS));
        await retryFastUntil(() => costs.length > 0, 'the discretionary proof', 30);
        await retryFastUntil(async () => {
          await mine();
          return (await Promise.race([discretionary.outcome, sleep(100)])) === 'published';
        }, 'the discretionary proof to be published');
      });

      it('uses another account if the one of the attempt can pay for a proof but not for a replacement', async () => {
        const account = getPlannedAccount();
        await setBaseFee(10n ** 9n);
        const { maxFeePerGas } = await account.getFeesPerGas();
        const balance = SUBMIT_EPOCH_PROOF_GAS * maxFeePerGas * 2n;
        await chain.cheatCodes.setBalance(account.getSenderAddress(), balance);
        const mandatory = await submitOfEpoch(2);
        await waitForBundles(2);
        expect(planner.planned[1].proof.sender).not.toEqual(account.getSenderAddress().toString());
        await builder.mineHonestly(builder.bundles[1]);
        await expect(mandatory.outcome).resolves.toEqual('published');
      });

      it('uses another account if the one of the attempt cannot pay', async () => {
        const account = getPlannedAccount();
        await chain.cheatCodes.setBalance(account.getSenderAddress(), 0n);
        await changeExitAccount();
        const mandatory = await submitOfEpoch(2);
        await waitForBundles(2);
        expect(planner.planned[1].proof.sender).not.toEqual(account.getSenderAddress().toString());
        await builder.mineHonestly(builder.bundles[1]);
        await expect(mandatory.outcome).resolves.toEqual('published');
      });
    });

    it('stops preparing one at once if there is a mandatory proof, and signs nothing of it', async () => {
      planner.before = () => {
        planner.before = () => {};
        return new Promise(() => {});
      };
      await submitDiscretionary();
      await retryFastUntil(() => planner.planned.length > 0, 'the exit to be asked for');
      const timer = new Timer();
      const mandatory = await submit();
      const bundle = await waitForBundle();
      // The wait for exits is of 4 seconds.
      expect(timer.ms()).toBeLessThan(3000);
      expect(planner.planned.map(({ proof }) => proof.toCheckpoint)).toEqual([1, CHECKPOINTS]);
      expect(observed).toMatchObject([{ purpose: 'mandatory_proof' }]);
      await builder.mineHonestly(bundle);
      await expect(mandatory.outcome).resolves.toEqual('published');
    });

    it('offers a partial proof that was asked for only once the block of the discretionary one is over', async () => {
      const discretionary = await submitDiscretionary();
      await waitForBundle();
      const mandatory = await submit(CHECKPOINTS, { kind: 'partial' });
      await sleep(1000);
      expect(builder.bundles).toHaveLength(1);
      await mine();
      await waitForBundles(2);
      expect(planner.planned.map(({ proof }) => proof.toCheckpoint)).toEqual([1, CHECKPOINTS]);
      expect(getNonces()).toEqual([0, 0]);
      await builder.mineHonestly(builder.bundles[1]);
      await expect(mandatory.outcome).resolves.toEqual('published');
      await expect(discretionary.outcome).resolves.toEqual('superseded');
    });

    it('offers a mandatory proof of another epoch meanwhile', async () => {
      await submitDiscretionary();
      await waitForBundle();
      await changeExitAccount();
      await submitOfEpoch(1);
      await waitForBundles(2);
      expect(planner.planned.map(({ proof }) => proof.epoch)).toEqual([0, 1]);
      expect(unique(planner.planned.map(({ proof }) => proof.sender))).toHaveLength(2);
    });

    it('offers the full proof of the epoch after the discretionary one lands', async () => {
      const discretionary = await submitDiscretionary();
      const bundle = await waitForBundle();
      await changeExitAccount();
      const mandatory = await submit();
      await builder.mineHonestly(bundle);
      await expect(discretionary.outcome).resolves.toEqual('published');
      await waitForBundles(2);
      await builder.mineHonestly(builder.bundles[1]);
      await expect(mandatory.outcome).resolves.toEqual('published');
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
    });
  });
});
