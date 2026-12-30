import {
  type GuardedProofPlan,
  L1BundleJournal,
  type PlannedBundle,
  type PlannedProof,
} from '@aztec-labs/ethereum/private-bundles';
import { EthCheatCodes, FakeBundleBuilder, describeWithAnvil, isAmsterdamTestRun } from '@aztec-labs/ethereum/test';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { randomBytes } from '@aztec-labs/foundation/crypto/random';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { RelayProofForwarderAbi, SubmissionGuardAbi } from '@aztec-labs/l1-contracts.js';
import { createL1BundleStore } from '@aztec-labs/node-lib/factories';
import { RollupWithCheckpoints } from '@aztec-labs/prover-node/test';
import { deployProofForwarder, deploySubmissionGuard } from '@aztec-labs/relay-deployment';
import { TEST_RELEASE } from '@aztec-labs/relay-deployment/test';
import { DEFAULT_RELAY_PRIORITY_FEE_SETTINGS, RelayFlag, type RelayTerms } from '@aztec-labs/relay-lib';
import { BlockHeader } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  type ContractFunctionArgs,
  type Hex,
  type TransactionSerializedEIP1559,
  bytesToHex,
  decodeFunctionData,
  encodeFunctionData,
  keccak256,
  numberToHex,
  parseEther,
  parseGwei,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { AllowedApps } from './allowed-apps.js';
import { verifyGuardedProofs } from './deployment.js';
import type { TestOperator } from './test/operator.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { type RelayL1, addRelayToL1, deployRelayTarget } from './test/relay_l1.js';
import { TestRelayNetwork, type TestRequest } from './test/relay_network.js';

const SLOT_S = 12;
const HOUR_S = 3600;
const BASE_FEE = parseGwei('1');
const PROOF_FEES = { maxFeePerGas: parseGwei('2'), maxPriorityFeePerGas: parseGwei('1') };
/** What the transaction with the proof has without the guard. */
const PROOF_GAS = 4_000_000n;
const PROOF_COST = PROOF_GAS * PROOF_FEES.maxFeePerGas;
/** As long as a real proof. Anvil uses a verifier that accepts any proof bytes. */
const PROOF_LENGTH = 14_000;
/** So that three exits pay for a proof with its check, and two do not. */
const EXIT_VALUE = (PROOF_COST * 55n) / 100n;
const MIN_PROFIT = 10n ** 12n;

type Plan = ContractFunctionArgs<typeof SubmissionGuardAbi, 'view', 'assertTips'>[0];
type ProofArgs = ContractFunctionArgs<typeof RelayProofForwarderAbi, 'nonpayable', 'submitEpochRootProof'>[0];

jest.setTimeout(300_000);

describeWithAnvil('exits that pay for the proof in front of them', () => {
  const prover = privateKeyToAccount(generatePrivateKey());
  const proverAddress = EthAddress.fromString(prover.address);
  const otherProver = privateKeyToAccount(generatePrivateKey());

  let rollup: RollupWithCheckpoints;
  let l1: RelayL1;
  let target: EthAddress;
  let forwarder: EthAddress;
  let guard: EthAddress;
  let builder: FakeBundleBuilder;
  let snapshot: Hex;

  let dateProvider: ManualDateProvider;
  let network: TestRelayNetwork;
  let jobs: TestProverJobs;
  let operator: TestOperator;
  let requests: TestRequest[];
  let forgetCheckpoints: (() => void)[];
  let ethPerFeeAsset: bigint;

  beforeAll(async () => {
    rollup = await RollupWithCheckpoints.start(0);
    const { rpcUrl, anvil } = rollup;
    dateProvider = new ManualDateProvider(rollup.dateProvider.now());
    const cheatCodes = new EthCheatCodes([rpcUrl], dateProvider);
    l1 = await addRelayToL1({ anvil, rpcUrl, cheatCodes }, await rollup.rollup.getRollupAddresses());
    const withForwarder = await deployProofForwarder(l1.client, l1.manifest, TEST_RELEASE);
    const manifest = await deploySubmissionGuard(l1.client, withForwarder, TEST_RELEASE);
    forwarder = manifest.proofForwarder!;
    guard = manifest.submissionGuard!;
    target = await deployRelayTarget(l1.client);
    builder = await FakeBundleBuilder.start({ client: l1.publicClient, cheatCodes });
    for (const { address } of [prover, otherProver]) {
      await cheatCodes.setBalance(EthAddress.fromString(address), parseEther('100'));
    }
    // Exclude the deployment transactions from the fee history used to decide whether an exit funds a proof.
    await cheatCodes.mine(DEFAULT_RELAY_PRIORITY_FEE_SETTINGS.blockCount);
    ethPerFeeAsset = await rollup.rollup.getEthPerFeeAsset();
  });

  afterAll(async () => {
    await builder?.stop();
    await rollup?.stop();
  });

  beforeEach(async () => {
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
    forgetCheckpoints = [];
    dateProvider.setTime((await l1.cheatCodes.lastBlockTimestamp()) * 1000);
    network = new TestRelayNetwork(l1, dateProvider, target, EpochNumber(0));
    await network.blockSource.setInitialHeader(BlockHeader.empty());
    jobs = new TestProverJobs(network.chain);
    jobs.takesGuardedProofs = true;
    jobs.cost = { gasLimit: PROOF_GAS, maxFeePerGas: PROOF_FEES.maxFeePerGas, recordsProof: true };
    requests = [];
  });

  afterEach(async () => {
    await network.stop();
    forgetCheckpoints.forEach(forget => forget());
    await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
    await l1.cheatCodes.setAutomine(true, { silent: true });
  });

  /** What some ETH is worth in AZTEC, before the fee of the protocol. */
  const toAztec = (wei: bigint) => (wei * 10n ** 12n) / ethPerFeeAsset;

  /** Adds a request with an exit that needs a proof, in a checkpoint of its own. */
  const addExit = async (value = EXIT_VALUE, terms: Partial<RelayTerms> = {}, exitTarget = target) => {
    const deadline = BigInt(network.getTime() + HOUR_S);
    const relayTip = toAztec(value);
    const request = await network.addRequest(
      'execution',
      { deadline, relayTip, ...terms },
      { flags: RelayFlag.REQUIRE_PROVEN, target: exitTarget },
    );
    const { chain } = network;
    const end = chain.length;
    forgetCheckpoints.push(await rollup.propose({ epochOutHash: chain.getRoot(), archive: chain.getArchiveRoot(end) }));
    dateProvider.setTime((await l1.cheatCodes.lastBlockTimestamp()) * 1000);
    requests.push(request);
    return request;
  };

  const addOperator = async (options: Parameters<TestRelayNetwork['addOperator']>[1] = {}) => {
    operator = await network.addOperator('alice', {
      accountCount: 4,
      settlement: { proverIds: [proverAddress] },
      provingJobs: jobs,
      partialProofs: {
        prover: jobs,
        config: { proverId: proverAddress, minProfitWei: MIN_PROFIT, provingTimeS: 600, allowedApps: AllowedApps.ALL },
      },
      guarded: { guard, forwarder, share: 1 },
      ...options,
    });
    await l1.cheatCodes.setAutomine(false, { silent: true });
    await l1.cheatCodes.setNextBlockBaseFeePerGas(BASE_FEE);
    await l1.cheatCodes.mine();
    dateProvider.setTime((await l1.cheatCodes.lastBlockTimestamp()) * 1000);
    await network.act();
  };

  const makeProof = async (proofBytes: Hex = '0x'): Promise<PlannedProof & { nonce: number }> => {
    const { chain } = network;
    const { args } = decodeFunctionData({
      abi: RelayProofForwarderAbi,
      data: await rollup.encodeProofOfOthers(chain.length),
    });
    const proof = args![0] as ProofArgs;
    return {
      epoch: EpochNumber(0),
      fromCheckpoint: CheckpointNumber(1),
      toCheckpoint: CheckpointNumber(chain.length),
      endArchiveRoot: chain.getArchiveRoot(chain.length),
      sender: proverAddress,
      nonce: await l1.publicClient.getTransactionCount(prover),
      to: forwarder.toString(),
      data: encodeFunctionData({
        abi: RelayProofForwarderAbi,
        functionName: 'submitEpochRootProofGuarded',
        args: [
          { ...proof, proof: proofBytes, args: { ...proof.args, proverId: prover.address } },
          BigInt(chain.length),
        ],
      }),
      gasLimit: PROOF_GAS,
      ...PROOF_FEES,
    };
  };

  /** Finishes the last proof that the prover was asked for, and asks for the exits as the prover does. */
  const plan = async (signal = new AbortController().signal, proof?: Awaited<ReturnType<typeof makeProof>>) => {
    const { jobId, approveCost } = jobs.requests.at(-1)!;
    jobs.update(jobId, 'publishing-proof');
    await expect(approveCost(jobs.cost!, { phase: 'quote' })).resolves.toEqual({ needsExits: true });
    const { number, hash, timestamp } = await l1.publicClient.getBlock();
    const bundle: PlannedBundle = {
      id: 'bundle',
      endpointIds: ['TEST'],
      target: { number: number + 1n, timestamp: timestamp + BigInt(SLOT_S), parent: { number, hash } },
    };
    return await operator.exitPlanner.planGuardedProof(proof ?? (await makeProof()), bundle, signal);
  };

  const readPlan = ({ check }: GuardedProofPlan): Plan =>
    decodeFunctionData({ abi: SubmissionGuardAbi, data: check.data }).args![0] as Plan;

  const sign = (
    { to, data, gasLimit: gas }: Pick<PlannedProof, 'to' | 'data' | 'gasLimit'>,
    nonce: number,
    maxFeePerGas = PROOF_FEES.maxFeePerGas,
    account = prover,
  ) =>
    account.signTransaction({
      type: 'eip1559',
      chainId: l1.publicClient.chain.id,
      nonce,
      to,
      data,
      gas,
      maxFeePerGas,
      maxPriorityFeePerGas: 1n,
    });

  /** The check pays less than the exits, which is how Anvil puts it after them. */
  const signAll = async ({ proof, exits, check }: GuardedProofPlan): Promise<Hex[]> => {
    const nonce = await l1.publicClient.getTransactionCount(prover);
    const caps = exits.map(({ serializedTransaction }) => parseTransaction(serializedTransaction).maxFeePerGas!);
    return [
      await sign(proof, nonce),
      ...exits.map(({ serializedTransaction }) => serializedTransaction),
      await sign(check, nonce + 1, caps.reduce((a, b) => (a < b ? a : b)) - 1n),
    ];
  };

  const mineInOrder = async (transactions: Hex[], outcomes: ('success' | 'reverted')[]) => {
    await expect(builder.mine(...transactions)).resolves.toEqual(outcomes);
    const receipts = await Promise.all(
      transactions.map(tx => l1.publicClient.getTransactionReceipt({ hash: keccak256(tx) })),
    );
    expect(receipts.map(({ transactionIndex }) => transactionIndex)).toEqual(times(transactions.length, i => i));
    expect(new Set(receipts.map(({ blockHash }) => blockHash)).size).toBe(1);
    return receipts;
  };

  const takeSnapshot = () => l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  const revertTo = (id: Hex) => l1.cheatCodes.rpcCall('evm_revert', [id]);

  const measureGas = async (transactions: Hex[]) => {
    // Anvil only charges Amsterdam's new storage in simulations.
    const gas = isAmsterdamTestRun()
      ? await (async () => {
          const calls = await Promise.all(
            transactions.map(async serializedTransaction => {
              const { to, data, gas, maxFeePerGas, maxPriorityFeePerGas } = parseTransaction(serializedTransaction);
              const account = await recoverTransactionAddress({
                serializedTransaction: serializedTransaction as TransactionSerializedEIP1559,
              });
              return { account, to: to!, data, gas, maxFeePerGas, maxPriorityFeePerGas };
            }),
          );
          const { baseFeePerGas } = await l1.publicClient.getBlock();
          const [{ calls: results }] = await l1.publicClient.simulateBlocks({
            blocks: [{ blockOverrides: { baseFeePerGas: baseFeePerGas! }, calls }],
          });
          expect(results.map(({ status }) => status)).toEqual(times(transactions.length, () => 'success'));
          return results.map(({ gasUsed }) => gasUsed);
        })()
      : undefined;
    const receipts = await mineInOrder(
      transactions,
      times(transactions.length, () => 'success'),
    );
    return sumBigint(gas ?? receipts.map(({ gasUsed }) => gasUsed));
  };

  /** Returns which of the requests the exits of a plan are for, in any order. */
  const getPlanned = (bundle: GuardedProofPlan) =>
    readPlan(bundle)
      .exits.map(({ requestId }) => requests.findIndex(({ id }) => id.toString() === requestId))
      .sort();

  /** The most that all the transactions of a plan can cost. */
  const getMaxSpend = ({ proof, exits, check }: GuardedProofPlan) =>
    (proof.gasLimit + check.gasLimit) * PROOF_FEES.maxFeePerGas +
    sumBigint(
      exits.map(({ serializedTransaction }) => {
        const { gas = 0n, maxFeePerGas = 0n } = parseTransaction(serializedTransaction);
        return gas * maxFeePerGas;
      }),
    );

  const getProven = () => rollup.rollup.getProvenCheckpointNumber();

  it('go in a bundle whose check works, and pay for all of it with the profit', async () => {
    await addExit();
    await addExit();
    await addExit();
    await addOperator({ atomicExecution: true });
    expect(jobs.requests.map(({ toCheckpoint }) => toCheckpoint)).toEqual([3]);

    using bundle = await plan();
    expect(bundle!.exits).toHaveLength(3);
    await expect(bundle!.confirm()).resolves.toBe(true);
    const { needed, exits } = readPlan(bundle!);
    expect(sumBigint(exits.map(({ weight }) => weight))).toBeGreaterThanOrEqual(needed);

    const transactions = await signAll(bundle!);
    const receipts = await mineInOrder(
      transactions,
      times(5, () => 'success'),
    );
    await expect(getProven()).resolves.toEqual(3);
    const spent = sumBigint(receipts.map(({ gasUsed, effectiveGasPrice }) => gasUsed * effectiveGasPrice));
    const { payment } = await network.getTotalShares(requests);
    const income = (payment * ethPerFeeAsset) / 10n ** 12n;
    expect(income - spent).toBeGreaterThan(MIN_PROFIT);
  });

  describe('when a builder splits the bundle', () => {
    beforeEach(async () => {
      await addExit(3n * EXIT_VALUE);
      await addOperator();
    });

    it('can keep the proof while its exit succeeds and the check reverts in a later block', async () => {
      using bundle = await plan();
      const [proof, exit, check] = await signAll(bundle!);
      await mineInOrder([proof], ['success']);
      await expect(getProven()).resolves.toEqual(1);
      await mineInOrder([exit, check], ['success', 'reverted']);
    });

    it('cannot use the exit or the check without the proof', async () => {
      using bundle = await plan();
      const [, exit, original] = await signAll(bundle!);
      const { maxFeePerGas } = parseTransaction(original);
      const check = await sign(bundle!.check, await l1.publicClient.getTransactionCount(prover), maxFeePerGas);
      await mineInOrder([exit, check], ['reverted', 'reverted']);
      await expect(getProven()).resolves.toEqual(0);
    });

    it('reverts the check if it comes before the exit or carries an earlier plan', async () => {
      using bundle = await plan();
      const [proof, exit, check] = await signAll(bundle!);
      const nonce = await l1.publicClient.getTransactionCount(prover);
      const early = await sign(bundle!.check, nonce + 1);
      const before = await takeSnapshot();
      await mineInOrder([proof, early, exit], ['success', 'reverted', 'success']);
      await revertTo(before);

      const oldPlan = readPlan(bundle!);
      const data = encodeFunctionData({
        abi: SubmissionGuardAbi,
        functionName: 'assertTips',
        args: [{ ...oldPlan, targetBlock: oldPlan.targetBlock - 1n }],
      });
      const stale = await sign({ ...bundle!.check, data }, nonce + 1, parseTransaction(check).maxFeePerGas);
      await mineInOrder([proof, exit, stale], ['success', 'success', 'reverted']);
    });

    it('cannot use the proof, exit, or check after the target block', async () => {
      using bundle = await plan();
      const transactions = await signAll(bundle!);
      await builder.mine();
      await mineInOrder(transactions, ['reverted', 'reverted', 'reverted']);
      await expect(getProven()).resolves.toEqual(0);
    });

    it('rejects a stale proof early if another prover goes first', async () => {
      using bundle = await plan();
      const ordinary = await makeProof();
      const first = await sign(ordinary, 0, PROOF_FEES.maxFeePerGas + 1n, otherProver);
      const receipts = await mineInOrder(
        [first, ...(await signAll(bundle!))],
        ['success', 'reverted', 'success', 'reverted'],
      );
      expect(receipts[1].gasUsed).toBeLessThan(receipts[0].gasUsed);
    });
  });

  it.each([1, 4, 8])('adds little gas to a proof and %i executions', async count => {
    await timesAsync(count, () => addExit(3n * EXIT_VALUE));
    await addOperator({ accountCount: count });
    const proof = await makeProof(bytesToHex(randomBytes(PROOF_LENGTH)));
    using bundle = await plan(new AbortController().signal, proof);
    expect(bundle!.exits).toHaveLength(count);
    const transactions = await signAll(bundle!);
    const ordinary = [await sign(proof, proof.nonce), ...transactions.slice(1, -1)];

    const before = await takeSnapshot();
    const baseline = await measureGas(ordinary);
    await revertTo(before);

    const beforeFirst = await takeSnapshot();
    const first = (await measureGas(transactions)) - baseline;
    await revertTo(beforeFirst);

    // A returning prover does not need a new storage slot.
    await l1.cheatCodes.store(guard, l1.cheatCodes.keccak256(0n, BigInt(prover.address)), 1n << 64n);
    const later = (await measureGas(transactions)) - baseline;
    expect(later).toBeGreaterThan(0n);
    expect(later).toBeLessThan(first);
    expect(later).toBeLessThan(300_000n);
  });

  it('leaves out an exit with a nonce gap and waits for the proof nonce to be available', async () => {
    await addExit(3n * EXIT_VALUE);
    await addOperator();
    using bundle = await plan();
    const [{ serializedTransaction: exit }] = bundle!.exits;
    const ordinary = await makeProof();
    const proof = await sign(ordinary, ordinary.nonce + 1);
    const { to, data, gas, maxFeePerGas } = parseTransaction(exit);
    const exitWithGap = await sign({ to: to!, data: data!, gasLimit: gas! }, 1, maxFeePerGas, otherProver);
    const offer = async (exit: Hex) =>
      builder.mineHonestly({
        txs: [proof, exit],
        blockNumber: numberToHex((await l1.publicClient.getBlockNumber({ cacheTime: 0 })) + 1n),
        droppingTxHashes: [keccak256(exit)],
      });

    await expect(offer(exit)).resolves.toEqual([]);
    await expect(getProven()).resolves.toEqual(0);

    const fill = await sign({ to: prover.address, data: '0x', gasLimit: 21_000n }, ordinary.nonce);
    await mineInOrder([fill], ['success']);
    await expect(offer(exitWithGap)).resolves.toEqual([keccak256(proof)]);
    await expect(getProven()).resolves.toEqual(1);
    await expect(network.getExecutions(requests[0])).resolves.toEqual([]);
    await mineInOrder([exit], ['success']);
  });

  it('follows the proof and the recorded exit when a reorg takes back their block', async () => {
    await addExit(3n * EXIT_VALUE);
    await addOperator({ l1PollIntervalMs: 3_600_000 });
    using bundle = await plan();
    const ordinary = await makeProof();
    const proof = await sign(ordinary, ordinary.nonce);
    const [{ serializedTransaction: exit }] = bundle!.exits;
    const client = l1.publicClient;
    await using resources = new AsyncDisposableStack();
    const dataDirectory = await mkdtemp(join(tmpdir(), 'guarded-exit-bundle-'));
    resources.defer(() => rm(dataDirectory, { recursive: true, force: true }));
    const store = await createL1BundleStore({ dataDirectory, dataStoreMapSizeKb: 1024 });
    resources.defer(() => store.close());
    const journal = await L1BundleJournal.open({ client, store, l1ChainId: client.chain.id });
    resources.defer(() => journal.stop());
    const reconcile = async () => {
      const { number, hash } = await client.getBlock();
      await journal.reconcile({ number, hash });
      return journal.getBundles()[0]?.transactions.map(({ state }) => state.type);
    };
    const { number, hash } = await client.getBlock();
    await reconcile();
    await journal.record({
      id: 'bundle',
      endpointIds: ['TEST'],
      targetBlockNumber: number + 1n,
      parent: { number, hash },
      proof: { serializedTransaction: proof, isRecorded: () => true },
      exits: bundle!.exits,
    });
    await mineInOrder([proof, exit], ['success', 'success']);
    await expect(reconcile()).resolves.toEqual(['mined', 'mined']);
    await network.act();
    expect(operator.getAttempts()).toMatchObject([{ hash: keccak256(exit), state: { type: 'mined' } }]);

    await l1.cheatCodes.reorgWithReplacement(1);
    await expect(reconcile()).resolves.toEqual(['pending', 'pending']);
    await network.act();
    expect(operator.getAttempts()).toMatchObject([{ hash: keccak256(exit), state: { type: 'missed' } }]);
    await mineInOrder([proof, exit], ['success', 'success']);
    await expect(reconcile()).resolves.toEqual(['mined', 'mined']);
    await network.act();
    expect(operator.getAttempts()).toMatchObject([{ hash: keccak256(exit), state: { type: 'mined' } }]);
    await expect(network.getExecutions(requests[0])).resolves.toHaveLength(1);
  });

  it('need the contract on L1, and accounts of the prover without code', async () => {
    const { vault, rollup: rollupAddress } = l1.contracts;
    const bindings = { vault, rollup: rollupAddress, forwarder, executor: EthAddress.fromString(l1.executor) };
    const other = EthAddress.random();
    const verify = (overrides = {}) =>
      verifyGuardedProofs(l1.publicClient, { ...bindings, ...overrides }, [proverAddress, other]);
    await verify();
    const missing = { name: 'RelayDeploymentError', canRecover: true };
    await expect(verify({ forwarder: EthAddress.random() })).rejects.toMatchObject(missing);
    await l1.cheatCodes.etch(other, `0xef0100${'11'.repeat(20)}`);
    await expect(verify()).rejects.toMatchObject({ ...missing, message: expect.stringContaining(other.toString()) });
  });

  it('are also those that can wait, but not those whose fee can still change, which go after the proof', async () => {
    const later = await addExit(EXIT_VALUE, { deadline: BigInt(network.getTime() + 30 * 24 * HOUR_S) });
    await addExit(EXIT_VALUE, { deadline: BigInt(network.getTime() + 48 * HOUR_S) });
    await addExit();
    await addExit();
    await addOperator();
    using bundle = await plan();
    expect(getPlanned(bundle!)).toEqual([1, 2, 3]);
    await expect(builder.mine(...(await signAll(bundle!)))).resolves.toEqual(times(5, () => 'success'));
    network.chain.provenBlock = network.chain.length;
    network.blockSource.setProvenBlockNumber(network.chain.length);
    await network.mineUntil(() => network.isExecuted(later), 'the other exit');
  });

  it('are the ones that work, if they are enough without those that fail', async () => {
    await addExit(EXIT_VALUE * 2n, {}, EthAddress.random());
    await addExit();
    await addExit();
    await addExit();
    await addOperator();
    using bundle = await plan();
    expect(getPlanned(bundle!)).toEqual([1, 2, 3]);
    await expect(builder.mine(...(await signAll(bundle!)))).resolves.toEqual(times(5, () => 'success'));
  });

  it('are not signed if they are not enough without one that fails', async () => {
    await addExit(EXIT_VALUE * 2n, {}, EthAddress.random());
    await addExit();
    await addExit();
    await addOperator();
    expect(jobs.requests).toHaveLength(1);
    await expect(plan()).resolves.toBeUndefined();
    expect(operator.getAttempts()).toEqual([]);
    expect(operator.getInFlight().committed).toEqual(0n);
  });

  it('do not go any more once another proof can be first', async () => {
    await addExit();
    await addExit();
    await addExit();
    await addOperator();
    using bundle = await plan();
    await expect(bundle!.confirm()).resolves.toBe(true);
    jobs.prove(1, { status: 'publishing-proof', epochNumber: EpochNumber(0) });
    await expect(bundle!.confirm()).resolves.toBe(false);
  });

  describe('with a limit of what can be in flight', () => {
    const payee = EthAddress.random();
    /** The hash of the parent block, which the gas of a plan depends on a little, is not always the same. */
    const GAS_NOISE = 1000n * PROOF_FEES.maxFeePerGas;
    let maxSpend: bigint;

    const useLimit = async (maxInFlightWei?: bigint) => {
      await operator.destroy();
      await addOperator({ payee, maxInFlightWei });
    };

    beforeEach(async () => {
      await addExit();
      await addExit();
      await addExit();
    });

    it('fit with the proof and the check in what they can cost, and not in less', async () => {
      await addOperator({ payee });
      {
        using bundle = await plan();
        maxSpend = getMaxSpend(bundle!);
      }
      await useLimit(maxSpend + GAS_NOISE);
      {
        using bundle = await plan();
        expect(bundle!.exits).toHaveLength(3);
        expect(operator.getInFlight().committed).toEqual(getMaxSpend(bundle!));
      }
      // The prover says what the proof and the check can cost from here on.
      const { committed } = operator.getInFlight();
      expect(committed).toBeGreaterThan(0n);
      expect(committed).toBeLessThan(maxSpend - PROOF_COST);

      await useLimit(maxSpend - GAS_NOISE);
      await expect(plan()).resolves.toBeUndefined();
      expect(operator.getAttempts()).toEqual([]);
      expect(operator.getInFlight().committed).toEqual(0n);
    });

    it('leave out the one that earns the least if the others are enough', async () => {
      await addExit(EXIT_VALUE / 2n);
      await addOperator({ payee });
      {
        using bundle = await plan();
        expect(getPlanned(bundle!)).toEqual([0, 1, 2, 3]);
        maxSpend = getMaxSpend(bundle!);
      }
      await useLimit(maxSpend - GAS_NOISE);
      using bundle = await plan();
      expect(getPlanned(bundle!)).toEqual([0, 1, 2]);
    });

    it('hold nothing once nobody waits for them', async () => {
      await addOperator({ payee, maxInFlightWei: parseEther('1') });
      const controller = new AbortController();
      operator.beforeSimulation = () => controller.abort();
      await expect(plan(controller.signal)).resolves.toBeUndefined();
      operator.beforeSimulation = undefined;
      // Waits for what is left of the plan.
      await operator.exitPlanner.stop();
      expect(operator.getInFlight().committed).toEqual(0n);
      expect(operator.getAttempts()).toEqual([]);
    });
  });
});
