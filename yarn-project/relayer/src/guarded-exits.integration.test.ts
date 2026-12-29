import type { GuardedProofPlan, PlannedBundle, PlannedProof } from '@aztec-labs/ethereum/private-bundles';
import { EthCheatCodes, FakeBundleBuilder, describeWithAnvil } from '@aztec-labs/ethereum/test';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { RelayProofForwarderAbi, SubmissionGuardAbi } from '@aztec-labs/l1-contracts.js';
import { RollupWithCheckpoints } from '@aztec-labs/prover-node/test';
import { deployProofForwarder, deploySubmissionGuard } from '@aztec-labs/relay-deployment';
import { TEST_RELEASE } from '@aztec-labs/relay-deployment/test';
import { RelayFlag, type RelayTerms } from '@aztec-labs/relay-lib';
import { EmptyL1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import { BlockHeader } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import {
  type ContractFunctionArgs,
  type Hex,
  decodeFunctionData,
  encodeFunctionData,
  keccak256,
  parseEther,
  parseGwei,
  parseTransaction,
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
const PROOF_GAS = 2_000_000n;
const PROOF_COST = PROOF_GAS * PROOF_FEES.maxFeePerGas;
/** So that three exits pay for a proof with its check, and two do not. */
const EXIT_VALUE = (PROOF_COST * 56n) / 100n;
const MIN_PROFIT = 10n ** 12n;

type Plan = ContractFunctionArgs<typeof SubmissionGuardAbi, 'view', 'assertTips'>[0];
type ProofArgs = ContractFunctionArgs<typeof RelayProofForwarderAbi, 'nonpayable', 'submitEpochRootProof'>[0];

jest.setTimeout(300_000);

describeWithAnvil('exits that pay for the proof in front of them', () => {
  const prover = privateKeyToAccount(generatePrivateKey());
  const proverAddress = EthAddress.fromString(prover.address);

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
    await cheatCodes.setBalance(proverAddress, parseEther('100'));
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

  /** Adds a request with an exit that needs a proof and expires before that of the epoch, in a checkpoint of its own. */
  const addExit = async (value = EXIT_VALUE, terms: Partial<RelayTerms> = {}, exitTarget = target) => {
    const deadline = BigInt(network.getTime() + HOUR_S);
    const relayTip = toAztec((value * 13n) / 10n);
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
    const l1Constants = {
      ...EmptyL1RollupConstants,
      l1GenesisTime: BigInt(network.getTime() + 12 * HOUR_S),
    };
    operator = await network.addOperator('alice', {
      accountCount: 4,
      settlement: { proverIds: [proverAddress] },
      provingJobs: jobs,
      partialProofs: {
        prover: jobs,
        config: { proverId: proverAddress, minProfitWei: MIN_PROFIT, provingTimeS: 600, allowedApps: AllowedApps.ALL },
      },
      guarded: { guard, forwarder, share: 1, blockSource: { getL1Constants: () => Promise.resolve(l1Constants) } },
      ...options,
    });
    await l1.cheatCodes.setAutomine(false, { silent: true });
    await l1.cheatCodes.setNextBlockBaseFeePerGas(BASE_FEE);
    await l1.cheatCodes.mine();
    dateProvider.setTime((await l1.cheatCodes.lastBlockTimestamp()) * 1000);
    await network.act();
  };

  const makeProof = async (): Promise<PlannedProof & { nonce: number }> => {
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
        args: [{ ...proof, args: { ...proof.args, proverId: prover.address } }, BigInt(chain.length)],
      }),
      gasLimit: PROOF_GAS,
      ...PROOF_FEES,
    };
  };

  /** Finishes the last proof that the prover was asked for, and asks for the exits as the prover does. */
  const plan = async (signal = new AbortController().signal): Promise<GuardedProofPlan | undefined> => {
    const { jobId, approveCost } = jobs.requests.at(-1)!;
    jobs.update(jobId, 'publishing-proof');
    await expect(approveCost(jobs.cost!)).resolves.toEqual({ needsExits: true });
    const { number, hash, timestamp } = await l1.publicClient.getBlock();
    const bundle: PlannedBundle = {
      id: 'bundle',
      endpointIds: ['TEST'],
      target: { number: number + 1n, timestamp: timestamp + BigInt(SLOT_S), parent: { number, hash } },
    };
    return await operator.exitPlanner.planGuardedProof(await makeProof(), bundle, signal);
  };

  const readPlan = ({ check }: GuardedProofPlan): Plan =>
    decodeFunctionData({ abi: SubmissionGuardAbi, data: check.data }).args![0] as Plan;

  /** Signs what the prover does. The check pays less than the exits, which is how anvil puts it after them. */
  const signAll = async ({ proof, exits, check }: GuardedProofPlan): Promise<Hex[]> => {
    const nonce = await l1.publicClient.getTransactionCount(prover);
    const caps = exits.map(({ serializedTransaction }) => parseTransaction(serializedTransaction).maxFeePerGas!);
    const sign = ({ to, data, gasLimit: gas }: typeof proof, txNonce: number, maxFeePerGas: bigint) =>
      prover.signTransaction({
        ...{ type: 'eip1559', chainId: l1.publicClient.chain.id, nonce: txNonce, to, data, gas, maxFeePerGas },
        maxPriorityFeePerGas: 1n,
      });
    return [
      await sign(proof, nonce, PROOF_FEES.maxFeePerGas),
      ...exits.map(({ serializedTransaction }) => serializedTransaction),
      await sign(check, nonce + 1, caps.reduce((a, b) => (a < b ? a : b)) - 1n),
    ];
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
    await addOperator();
    expect(jobs.requests.map(({ toCheckpoint }) => toCheckpoint)).toEqual([3]);

    using bundle = await plan();
    expect(bundle!.exits).toHaveLength(3);
    await expect(bundle!.confirm()).resolves.toBe(true);
    const { needed, exits, minEthPerFeeAsset } = readPlan(bundle!);
    expect(sumBigint(exits.map(({ weight }) => weight))).toBeGreaterThanOrEqual(needed);

    const transactions = await signAll(bundle!);
    await expect(builder.mine(...transactions)).resolves.toEqual(times(5, () => 'success'));
    await expect(getProven()).resolves.toEqual(3);
    const receipts = await Promise.all(
      transactions.map(tx => l1.publicClient.getTransactionReceipt({ hash: keccak256(tx) })),
    );
    const spent = sumBigint(receipts.map(({ gasUsed, effectiveGasPrice }) => gasUsed * effectiveGasPrice));
    const { payment } = await network.getTotalShares(requests);
    const income = (payment * minEthPerFeeAsset) / 10n ** 12n;
    expect(income - spent).toBeGreaterThan(MIN_PROFIT);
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

  it('are only those that would be lost, and the others go after the proof as always', async () => {
    const later = await addExit(EXIT_VALUE, { deadline: BigInt(network.getTime() + 24 * HOUR_S) });
    await addExit();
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
