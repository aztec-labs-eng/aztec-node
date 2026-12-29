import { EthCheatCodes, FakeBundleBuilder, describeWithAnvil, isAmsterdamTestRun } from '@aztec-labs/ethereum/test';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { randomBytes } from '@aztec-labs/foundation/crypto/random';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { RelayExecutorAbi, RelayProofForwarderAbi, SubmissionGuardAbi } from '@aztec-labs/l1-contracts.js';
import { RollupWithCheckpoints } from '@aztec-labs/prover-node/test';
import { deployProofForwarder, deploySubmissionGuard } from '@aztec-labs/relay-deployment';
import { TEST_RELEASE } from '@aztec-labs/relay-deployment/test';
import { RelayFlag, buildRelayCall, encodeExecuteCalldata } from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';
import {
  type ContractFunctionArgs,
  type Hex,
  bytesToHex,
  decodeFunctionData,
  encodeFunctionData,
  keccak256,
  parseEther,
  parseEventLogs,
  parseGwei,
} from 'viem';
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { type RelayL1, addRelayToL1, deployRelayTarget } from './test/relay_l1.js';
import { TestRelayNetwork, type TestRequest } from './test/relay_network.js';

/** Of the proof, always the same, with one request in each. */
const CHECKPOINTS = 8;
/** As long as a real one. The verifier accepts any, so the gas of the verification is not in what this measures. */
const PROOF_LENGTH = 14_000;
const GAS_PER_EXIT = 600_000n;
const GAS_LIMIT = 1n << 24n;
const FEES = { maxFeePerGas: parseGwei('100'), maxPriorityFeePerGas: parseGwei('1') };

type Call = { account: PrivateKeyAccount; to: EthAddress; data: Hex };
type Plan = ContractFunctionArgs<typeof SubmissionGuardAbi, 'view', 'assertTips'>[0];
type ProofArgs = ContractFunctionArgs<typeof RelayProofForwarderAbi, 'nonpayable', 'submitEpochRootProof'>[0];

jest.setTimeout(300_000);

describeWithAnvil('blocks with the submission guard', () => {
  const logger = createLogger('relayer:test:submission-guard');
  const prover = privateKeyToAccount(generatePrivateKey());
  const otherProver = privateKeyToAccount(generatePrivateKey());
  const executors = times(CHECKPOINTS, () => privateKeyToAccount(generatePrivateKey()));
  const payee = EthAddress.random();

  let rollup: RollupWithCheckpoints;
  let l1: RelayL1;
  let network: TestRelayNetwork;
  let builder: FakeBundleBuilder;
  let forwarder: EthAddress;
  let guard: EthAddress;
  let proof: ProofArgs;
  /** In ascending order of their IDs. */
  let exits: { requestId: Hex; data: Hex; gasPayment: bigint }[];
  let snapshot: Hex;

  const takeSnapshot = () => l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);

  const encodeProof = () =>
    encodeFunctionData({
      abi: RelayProofForwarderAbi,
      functionName: 'submitEpochRootProofGuarded',
      args: [proof, BigInt(CHECKPOINTS)],
    });

  const encodeExit = async (request: TestRequest) => {
    const requestWitness = await network.getWitness(request);
    return encodeExecuteCalldata(
      buildRelayCall(request.core, request.payload!, { witnesses: [], requestWitness }),
      payee,
    );
  };

  /** Anvil only charges the new storage of Amsterdam when it simulates, and not in the blocks that it mines. */
  const simulate = async (calls: Call[]) => {
    const { baseFeePerGas } = await l1.publicClient.getBlock();
    const block = {
      blockOverrides: { baseFeePerGas: baseFeePerGas! },
      calls: calls.map(({ account, to, data }) => ({ account, to: to.toString(), data, ...FEES })),
    };
    const [{ calls: results }] = await l1.publicClient.simulateBlocks({ blocks: [block] });
    return { outcomes: results.map(({ status }) => status), gas: results.map(({ gasUsed }) => gasUsed) };
  };

  /** Mines the calls in one block, in order and whatever they do, and returns what became of each. */
  const mine = async (calls: Call[]) => {
    const simulated = isAmsterdamTestRun() ? await simulate(calls) : undefined;
    const nonces = new Map<string, number>();
    const signed: Hex[] = [];
    for (const [i, { account, to, data }] of calls.entries()) {
      const nonce = nonces.get(account.address) ?? (await l1.publicClient.getTransactionCount(account));
      nonces.set(account.address, nonce + 1);
      signed.push(
        await account.signTransaction({
          type: 'eip1559',
          chainId: l1.publicClient.chain.id,
          nonce,
          to: to.toString(),
          data,
          gas: executors.includes(account) ? GAS_PER_EXIT : GAS_LIMIT,
          ...FEES,
          maxFeePerGas: FEES.maxFeePerGas - BigInt(i),
        }),
      );
    }
    const outcomes = await builder.mine(...signed);
    const receipts = await Promise.all(
      signed.map(tx => l1.publicClient.getTransactionReceipt({ hash: keccak256(tx) })),
    );
    expect(receipts.map(({ transactionIndex }) => transactionIndex)).toEqual(times(calls.length, i => i));
    if (simulated) {
      expect(simulated.outcomes).toEqual(outcomes.map(outcome => (outcome === 'success' ? 'success' : 'failure')));
    }
    return { outcomes, receipts, gas: simulated?.gas ?? receipts.map(({ gasUsed }) => gasUsed) };
  };

  /** Makes a plan for the next block, with an execution of each weight, that needs all of them unless it says so. */
  const makePlan = async (weights: bigint[], needed = sumBigint(weights)): Promise<Plan> => {
    const { number, hash, timestamp } = await l1.publicClient.getBlock();
    return {
      targetBlock: number + 1n,
      parentHash: hash,
      publisher: prover.address,
      payee: payee.toString(),
      proofCallHash: keccak256(encodeProof()),
      provenBefore: 0n,
      tipDeadline: Number(timestamp) + 3600,
      minEthPerFeeAsset: 1n,
      needed,
      exits: weights.map((weight, i) => {
        const { requestId, gasPayment } = exits[i];
        return { requestId, minGasPayment: gasPayment / 2n, weight };
      }),
    };
  };

  const submitProof = (plan: Plan): Call => ({
    account: prover,
    to: guard,
    data: encodeFunctionData({ abi: SubmissionGuardAbi, functionName: 'submitProof', args: [plan, proof] }),
  });

  const assertTips = (plan: Plan): Call => ({
    account: prover,
    to: guard,
    data: encodeFunctionData({ abi: SubmissionGuardAbi, functionName: 'assertTips', args: [plan] }),
  });

  const execute = (...indexes: number[]): Call[] =>
    indexes.map(i => ({ account: executors[i], to: EthAddress.fromString(l1.executor), data: exits[i].data }));

  const getProven = () => rollup.rollup.getProvenCheckpointNumber();

  beforeAll(async () => {
    rollup = await RollupWithCheckpoints.start(0);
    const { rpcUrl, anvil } = rollup;
    const dateProvider = new ManualDateProvider(rollup.dateProvider.now());
    const cheatCodes = new EthCheatCodes([rpcUrl], dateProvider);
    l1 = await addRelayToL1({ anvil, rpcUrl, cheatCodes }, await rollup.rollup.getRollupAddresses());
    const withForwarder = await deployProofForwarder(l1.client, l1.manifest, TEST_RELEASE);
    const manifest = await deploySubmissionGuard(l1.client, withForwarder, TEST_RELEASE);
    forwarder = manifest.proofForwarder!;
    guard = manifest.submissionGuard!;

    dateProvider.setTime((await cheatCodes.lastBlockTimestamp()) * 1000);
    network = new TestRelayNetwork(l1, dateProvider, await deployRelayTarget(l1.client), EpochNumber(0));
    const { chain } = network;
    const requests: TestRequest[] = [];
    for (let i = 1; i <= CHECKPOINTS; i++) {
      requests.push(await network.addRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN }));
      await rollup.propose({ epochOutHash: chain.getRoot(), archive: chain.getArchiveRoot(i) });
    }
    const { args } = decodeFunctionData({
      abi: RelayProofForwarderAbi,
      data: await rollup.encodeProofOfOthers(CHECKPOINTS),
    });
    proof = { ...(args![0] as ProofArgs), proof: bytesToHex(randomBytes(PROOF_LENGTH)) };

    for (const { address } of [prover, otherProver, ...executors]) {
      await cheatCodes.setBalance(EthAddress.fromString(address), parseEther('100'));
    }
    await cheatCodes.setAutomine(false, { silent: true });
    builder = await FakeBundleBuilder.start({ client: l1.publicClient, cheatCodes });

    // The witnesses need a proof on L1.
    const beforeProof = await takeSnapshot();
    await expect(mine([{ account: prover, to: forwarder, data: encodeProof() }])).resolves.toMatchObject({
      outcomes: ['success'],
    });
    const calls = await timesAsync(CHECKPOINTS, i => encodeExit(requests[i]));
    const { receipts } = await mine(
      calls.map((data, i) => ({ account: executors[i], to: EthAddress.fromString(l1.executor), data })),
    );
    exits = receipts
      .map(({ logs }, i) => {
        const [{ args }] = parseEventLogs({ abi: RelayExecutorAbi, eventName: 'CallExecuted', logs });
        return { requestId: args.requestId, data: calls[i], gasPayment: args.gasPayment };
      })
      .sort((a, b) => (a.requestId < b.requestId ? -1 : 1));
    await cheatCodes.rpcCall('evm_revert', [beforeProof]);
  });

  afterAll(async () => {
    await builder?.stop();
    await network?.stop();
    await rollup?.stop();
  });

  beforeEach(async () => {
    snapshot = await takeSnapshot();
  });

  afterEach(async () => {
    await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
  });

  it.each<[bigint, number[], 'success' | 'reverted']>([
    [4n, [0, 1, 2], 'success'],
    [4n, [0], 'success'],
    [4n, [1, 2], 'success'],
    [4n, [1], 'reverted'],
    [4n, [2], 'reverted'],
    [4n, [], 'reverted'],
    [5n, [0, 2], 'success'],
    [5n, [1, 2], 'reverted'],
  ])('with a plan that needs %i of 4, 3 and 1, and the executions %j', async (needed, included, expected) => {
    const plan = await makePlan([4n, 3n, 1n], needed);
    const { outcomes } = await mine([submitProof(plan), ...execute(...included), assertTips(plan)]);
    expect(outcomes).toEqual(['success', ...included.map(() => 'success'), expected]);
  });

  // What a builder that breaks a bundle apart can do. L1 does not undo the proof, which is why the guard needs trust.
  describe('if the builder does not keep the bundle together', () => {
    it('keeps the proof without its executions and the last check', async () => {
      const plan = await makePlan([1n]);
      await expect(mine([submitProof(plan)])).resolves.toMatchObject({ outcomes: ['success'] });
      await expect(getProven()).resolves.toEqual(CHECKPOINTS);
      // The last check can still be mined later, and costs its gas.
      await expect(mine([...execute(0), assertTips(plan)])).resolves.toMatchObject({
        outcomes: ['success', 'reverted'],
      });
    });

    it('fails without the proof', async () => {
      const plan = await makePlan([1n]);
      await expect(mine([...execute(0), assertTips(plan)])).resolves.toMatchObject({
        outcomes: ['reverted', 'reverted'],
      });
    });

    it('fails if the last check is before the executions', async () => {
      const plan = await makePlan([1n]);
      await expect(mine([submitProof(plan), assertTips(plan), ...execute(0)])).resolves.toMatchObject({
        outcomes: ['success', 'reverted', 'success'],
      });
    });

    it('fails if the proof is in a later block', async () => {
      const plan = await makePlan([1n]);
      await mine([]);
      await expect(mine([submitProof(plan), ...execute(0), assertTips(plan)])).resolves.toMatchObject({
        outcomes: ['reverted', 'reverted', 'reverted'],
      });
      await expect(getProven()).resolves.toEqual(0);
    });

    it('fails with the last check of the plan of another block', async () => {
      const old = await makePlan([1n]);
      await mine([]);
      const plan = await makePlan([1n]);
      await expect(mine([submitProof(plan), ...execute(0), assertTips(old)])).resolves.toMatchObject({
        outcomes: ['success', 'success', 'reverted'],
      });
    });
  });

  it('fails early after the proof of another prover, whose block has the executions too', async () => {
    const plan = await makePlan([1n]);
    const { outcomes, gas } = await mine([
      { account: otherProver, to: forwarder, data: encodeProof() },
      submitProof(plan),
      ...execute(0),
      assertTips(plan),
    ]);
    expect(outcomes).toEqual(['success', 'reverted', 'success', 'reverted']);
    expect(gas[1]).toBeLessThan(gas[0]);
  });

  it.each([1, 4, 8])('adds little gas to a proof and %i executions', async count => {
    const indexes = times(count, i => i);
    const ordinary = await mine([{ account: prover, to: forwarder, data: encodeProof() }, ...execute(...indexes)]);
    expect(ordinary.outcomes).toEqual(times(count + 1, () => 'success'));

    const measureBundle = async () => {
      await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
      snapshot = await takeSnapshot();
      const plan = await makePlan(indexes.map(() => 1n));
      const bundle = await mine([submitProof(plan), ...execute(...indexes), assertTips(plan)]);
      expect(bundle.outcomes).toEqual(times(count + 2, () => 'success'));
      return {
        proof: bundle.gas[0] - ordinary.gas[0],
        check: bundle.gas.at(-1)!,
        total: sumBigint(bundle.gas) - sumBigint(ordinary.gas),
      };
    };
    const first = await measureBundle();
    // As if the account had used the guard before, since only its first use pays for new storage.
    await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
    await l1.cheatCodes.store(guard, l1.cheatCodes.keccak256(0n, BigInt(prover.address)), 1n << 64n);
    snapshot = await takeSnapshot();
    const later = await measureBundle();
    logger.info(`Gas that the guard adds with ${count} executions`, { first, later });
    expect(later.total).toBeLessThan(first.total);
    expect(later.total).toBeLessThan(300_000n);
  });
});
