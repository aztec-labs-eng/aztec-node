import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import {
  MAX_BUNDLE_EXITS,
  MAX_EXIT_DATA_BYTES,
  type PlannedBundle,
  type PlannedProof,
  type PlannedProposal,
  type SignedBundleTransaction,
} from '@aztec-labs/ethereum/private-bundles';
import { RpcErrorAnswer, describeWithAnvil } from '@aztec-labs/ethereum/test';
import { chunk, sum, times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { RelayFlag, RelayPayloadType, type RelayTerms, hasFlag, unpackRelayTerms } from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Attributes, Metrics } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { type Hex, keccak256, numberToHex, parseEther, parseGwei, parseTransaction, size } from 'viem';

import { AllowedApps } from './allowed-apps.js';
import type { RelayCallScreener } from './call-simulator.js';
import { CanonicalL1State } from './l1-state.js';
import { FakeAppServer } from './test/fake_app_server.js';
import type { TestOperator, TestOperatorOptions } from './test/operator.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest, splitTip } from './test/relay_network.js';
import { VAULT_GAS } from './vault-costs.js';
import { getExecutionWorkKey } from './work-keys.js';

const AZTEC = 10n ** 18n;
const SLOT_S = 12;

describeWithAnvil('exits that go in the same block as their proof', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  let jobs: TestProverJobs;
  let operator: TestOperator;
  let bundleCount: number;

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
    jobs = new TestProverJobs(network.chain);
    operator = await network.addOperator('alice', { provingJobs: jobs });
    await network.l1.cheatCodes.setBalance(network.l1.contracts.rollup, 10n ** 18n);
    bundleCount = 0;
  });

  afterEach(async () => {
    await host.reset();
  });

  /** Adds some requests that need a proof, whose checkpoints are on L1. */
  const addExits = async (...terms: Partial<RelayTerms>[]): Promise<TestRequest[]> => {
    const requests = terms.map(terms => network.makeRequest('execution', terms, { flags: RelayFlag.REQUIRE_PROVEN }));
    const added = await network.addBlock(requests);
    await network.checkpoint();
    await network.act();
    return added;
  };

  /** Returns a bundle for the next block, after some slots without one. */
  const getBundle = async (missedSlots = 0): Promise<PlannedBundle> => {
    const { number, hash, timestamp } = await network.l1.publicClient.getBlock();
    return {
      id: `bundle-${++bundleCount}`,
      endpointIds: ['TEST'],
      target: {
        number: number + 1n,
        timestamp: timestamp + BigInt((missedSlots + 1) * SLOT_S),
        parent: { number, hash },
      },
    };
  };

  const makeProof = (overrides: Partial<PlannedProof> = {}): PlannedProof => ({
    ...network.chain.makeProofTransaction(network.l1.contracts),
    ...overrides,
  });

  const plan = async (proof = makeProof(), bundle?: PlannedBundle, signal = new AbortController().signal) =>
    operator.exitPlanner.planExits(proof, bundle ?? (await getBundle()), signal);

  const isFor =
    ({ id }: TestRequest) =>
    ({ work }: L1Attempt) =>
      work.some(({ key }) => key === getExecutionWorkKey(id));

  /** Mines a block with the proof and then the exits, as a builder does. */
  const mineWithProof = async (exits: SignedBundleTransaction[]) => {
    await network.proveInNextBlock(network.addParty('prover'));
    const { publicClient } = network.l1;
    const hashes: Hex[] = [];
    for (const { serializedTransaction } of exits) {
      hashes.push(await publicClient.sendRawTransaction({ serializedTransaction }));
    }
    await network.mineOnly();
    return Promise.all(hashes.map(hash => publicClient.getTransactionReceipt({ hash })));
  };

  it('can settle an ordinary exit in the block of the proof', async () => {
    const atomic = await network.addOperator('bob', { provingJobs: jobs, atomicExecution: true });
    const [request] = await addExits({ relayTip: 5000n * AZTEC });
    const exits = await atomic.exitPlanner.planExits(makeProof(), await getBundle(), new AbortController().signal);
    expect(exits).toHaveLength(1);
    const [receipt] = await mineWithProof(exits);
    expect(receipt.status).toBe('success');
    await expect(network.isSettled(request)).resolves.toBe(true);
    await network.mine(6);
    await expect(network.getExecutions(request)).resolves.toHaveLength(1);
    expect(atomic.getAttempts().filter(isFor(request))).toEqual([]);
  });

  it('works in the block of the proof, and nothing sends it before', async () => {
    const [request] = await addExits({});
    const bundle = await getBundle();
    const proof = makeProof();
    const exits = await plan(proof, bundle);
    expect(exits).toHaveLength(1);
    const { serializedTransaction, isRecorded } = exits[0];
    const { number: targetBlockNumber } = bundle.target;
    const hash = keccak256(serializedTransaction);
    expect(await isRecorded({ hash, bundleId: bundle.id, targetBlockNumber })).toBe(true);
    expect(await isRecorded({ hash, bundleId: 'other', targetBlockNumber })).toBe(false);
    const { maxPriorityFeePerGas } = parseTransaction(serializedTransaction);
    expect(maxPriorityFeePerGas).toBeLessThan(proof.maxPriorityFeePerGas);
    const { ledger, rollupVersion, vault } = network.l1.deployment;
    expect(operator.getAttempts().filter(isFor(request))).toMatchObject([
      { deployment: { ledger: ledger.toString(), rollupVersion, vault }, state: { type: 'live' } },
    ]);
    await network.act();
    await expect(operator.getSent()).resolves.toEqual([]);

    const [{ status, blockNumber }] = await mineWithProof(exits);
    expect([status, blockNumber]).toEqual(['success', targetBlockNumber]);
    await network.mine(6);
    await expect(network.getExecutions(request)).resolves.toHaveLength(1);
    await expect(operator.getActions()).resolves.not.toContain('execute');
  });

  it('is left for the worker if the relayer may have executed it from the mempool', async () => {
    const mempool = await network.addOperator('bob', {
      provingJobs: jobs,
      timing: 'mempool',
      maxInFlightWei: 10n ** 18n,
    });
    await addExits({});
    const wasFromMempool = jest.spyOn(mempool.inFlight, 'wasFromMempool').mockReturnValue(true);
    const { signal } = new AbortController();
    await expect(mempool.exitPlanner.planExits(makeProof(), await getBundle(), signal)).resolves.toEqual([]);
    // It is executed while the planner prepares the exits.
    wasFromMempool.mockReturnValueOnce(false);
    await expect(mempool.exitPlanner.planExits(makeProof(), await getBundle(), signal)).resolves.toEqual([]);
    expect(mempool.getInFlight().committed).toEqual(0n);
    wasFromMempool.mockRestore();
    await expect(mempool.exitPlanner.planExits(makeProof(), await getBundle(), signal)).resolves.toHaveLength(1);
    expect(mempool.getInFlight().committed).toBeGreaterThan(0n);
  });

  it.each([false, true])(
    'is tried again with its account and nonce after a miss (with a restart: %s)',
    async restarts => {
      const [request] = await addExits({});
      const [exit] = await plan();
      const { nonce } = parseTransaction(exit.serializedTransaction);
      const [{ sender }] = operator.getAttempts();
      if (restarts) {
        // Only the exit journal has the transaction. No bundle was recorded or sent.
        await operator.restart();
        expect(operator.getAttempts().filter(isFor(request))).toMatchObject([{ nonce, state: { type: 'live' } }]);
        await network.act();
        await expect(operator.getSent()).resolves.toEqual([]);
      }
      await network.mineOnly();
      await network.act();
      await expect(operator.getSent()).resolves.toEqual([]);

      await network.prove(network.addParty('prover'));
      await network.act();
      const [sent, ...others] = await operator.getSent();
      expect(others).toEqual([]);
      expect(sent).toMatchObject({
        action: 'execute',
        nonce,
        from: expect.stringMatching(new RegExp(`^${sender}$`, 'i')),
      });
      await network.mine(6);
      await expect(network.getExecutions(request)).resolves.toHaveLength(1);
    },
  );

  it('is offered again right after a miss, before the relayer looks at L1 by itself', async () => {
    await operator.stop();
    operator = await network.addOperator('bob', { provingJobs: jobs, l1PollIntervalMs: 3_600_000 });
    await addExits({});
    const [first] = await plan();
    await network.mineOnly();
    const bundle = await getBundle();
    const [second] = await plan(makeProof(), bundle);
    const getNonce = ({ serializedTransaction }: SignedBundleTransaction) =>
      parseTransaction(serializedTransaction).nonce;
    expect(getNonce(second)).toEqual(getNonce(first));
    const [{ status, blockNumber }] = await mineWithProof([second]);
    expect([status, blockNumber]).toEqual(['success', bundle.target.number]);
  });

  describe('with several requests', () => {
    /** Starts an operator with some accounts, which is the one that plans. */
    const useOperator = async (accountCount: number, options: Partial<TestOperatorOptions> = {}) => {
      await operator.stop();
      operator = await network.addOperator('bob', { provingJobs: jobs, accountCount, ...options });
      for (const address of operator.accounts) {
        await network.l1.cheatCodes.setBalance(address, parseEther('100'));
      }
    };

    /** Returns which of some requests the exits of a plan are for, in the order of the exits. */
    const getPlanned = (exits: SignedBundleTransaction[], requests: TestRequest[]) =>
      exits.map(({ serializedTransaction }) => {
        const attempt = operator.getAttempts().find(({ hash }) => hash === keccak256(serializedTransaction))!;
        return requests.findIndex(request => isFor(request)(attempt));
      });

    /** Returns how many executions a relayer sent by itself, without the ones of bundles. */
    const countExecutionsSent = async (sender: TestOperator) =>
      (await sender.getActions()).filter(action => action === 'execute').length;

    /** Makes a request whose L1 call fails if it is not the first one to the same target. */
    const makeConflicting = async (count: number) => {
      const target = EthAddress.random();
      await network.l1.cheatCodes.etch(target, '0x5f54156009575f5ffd5b60015f5500');
      return times(count, i =>
        network.makeRequest(
          'execution',
          { relayTip: BigInt(2000 - i) * AZTEC },
          { flags: RelayFlag.REQUIRE_PROVEN, target },
        ),
      );
    };

    const addAll = async (requests: ReturnType<TestRelayNetwork['makeRequest']>[]) => {
      const added = await network.addBlock(requests);
      await network.checkpoint();
      await network.act();
      return added;
    };

    it('takes those that earn most, one for each account, with a single simulation after the proof', async () => {
      await useOperator(3);
      const requests = await addExits(...[1000n, 4000n, 2000n, 3000n].map(tip => ({ relayTip: tip * AZTEC })));
      const before = operator.getSimulations().length;
      const proof = makeProof();
      const exits = await plan(proof);
      expect(getPlanned(exits, requests)).toEqual([1, 3, 2]);
      const senders = operator.getAttempts().map(({ sender }) => sender.toString());
      expect(new Set(senders).size).toEqual(3);

      const simulations = operator.getSimulations().slice(before);
      expect(simulations).toHaveLength(1);
      expect(simulations[0].map(({ from }) => from.toLowerCase())).toEqual([proof.sender.toString(), ...senders]);
      const receipts = await mineWithProof(exits);
      expect(receipts.map(({ status }) => status)).toEqual(['success', 'success', 'success']);
      await network.mine(6);
      for (const request of requests) {
        await expect(network.getExecutions(request)).resolves.toHaveLength(1);
      }
    });

    it('has the same calls in the same order if nothing was prepared while the proof was being made', async () => {
      const payee = EthAddress.random();
      const getCalls = async (provingJobs?: TestProverJobs) => {
        await useOperator(3, { provingJobs, payee });
        await network.act();
        const exits = await plan();
        await operator.stop();
        return exits.map(({ serializedTransaction }) => parseTransaction(serializedTransaction).data);
      };
      await addExits(...times(3, i => ({ relayTip: BigInt(3000 + i) * AZTEC })));
      jobs.prove(network.chain.length);
      const calls = await getCalls(jobs);
      expect(calls).toHaveLength(3);
      expect(await getCalls()).toEqual(calls);
    });

    it('earns more with a request that pays for its gas than with a higher tip that does not', async () => {
      await useOperator(1);
      await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('20'));
      const free = { maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n, relayTip: 1_000_100n * AZTEC };
      const paid = { maxAztecPerGas: AZTEC, maxPriorityAztecPerGas: AZTEC, relayTip: 1_000_000n * AZTEC };
      const requests = await addExits(free, paid);
      expect(getPlanned(await plan(), requests)).toEqual([1]);
    });

    it('leaves out those that fail or conflict, and keeps the order of the others', async () => {
      await useOperator(4);
      const failing = network.makeRequest(
        'execution',
        { relayTip: 5000n * AZTEC },
        { flags: RelayFlag.REQUIRE_PROVEN, target: EthAddress.random() },
      );
      const good = network.makeRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN });
      const requests = await addAll([good, failing, ...(await makeConflicting(2))]);
      const exits = await plan();
      expect(getPlanned(exits, requests)).toEqual([2, 0]);
      expect(operator.getAttempts()).toHaveLength(2);
      const receipts = await mineWithProof(exits);
      expect(receipts.map(({ status }) => status)).toEqual(['success', 'success']);
    });

    it.each([
      ['had no account', 2, 1],
      ['had one', 3, 0],
    ])('counts a failure in the simulation as a lost place if another one %s', async (_, accountCount, count) => {
      const telemetry = new InMemoryMetrics();
      await useOperator(accountCount, { telemetry });
      const failing = network.makeRequest(
        'execution',
        { relayTip: 5000n * AZTEC },
        { flags: RelayFlag.REQUIRE_PROVEN, target: EthAddress.random() },
      );
      const good = times(2, () => network.makeRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN }));
      await addAll([failing, ...good]);
      await expect(plan()).resolves.toHaveLength(accountCount - 1);
      const collected = await telemetry.collect();
      const getTotal = ({ name }: { name: string }) => collected[name].map(({ value }) => value);
      expect(getTotal(Metrics.RELAYER_EXIT_PLAN_FREE_PLACE_COUNT)).toEqual([count]);
      const [forgone] = getTotal(Metrics.RELAYER_EXIT_PLAN_FORGONE_PROFIT);
      expect(Number(forgone) > 0).toBe(count > 0);
    });

    it('counts the exits that the simulation leaves out and those that it keeps, unless a reorg takes its block', async () => {
      const telemetry = new InMemoryMetrics();
      await useOperator(3, { telemetry });
      const failing = network.makeRequest(
        'execution',
        {},
        { flags: RelayFlag.REQUIRE_PROVEN, target: EthAddress.random() },
      );
      const good = times(2, () => network.makeRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN }));
      await addAll([failing, ...good]);
      const getCounts = async () => {
        const points = (await telemetry.collect())[Metrics.RELAYER_EXIT_PLAN_SIMULATED_COUNT.name];
        return Object.fromEntries(points.map(({ attributes, value }) => [attributes[Attributes.STATUS], value]));
      };
      // So that the reorg does not take back what the requests need.
      await network.mine(2);
      operator.beforeSimulation = () => network.l1.cheatCodes.reorgWithReplacement(1);
      await expect(plan()).resolves.toEqual([]);
      operator.beforeSimulation = undefined;
      await expect(getCounts()).resolves.toEqual({ passed: 0, dropped: 0 });
      await expect(plan()).resolves.toHaveLength(2);
      await expect(getCounts()).resolves.toEqual({ passed: 2, dropped: 1 });
    });

    it('leaves the accounts and the money of those that do not go to the others', async () => {
      await useOperator(2, { maxInFlightWei: 10n ** 18n });
      const failing = times(2, () =>
        network.makeRequest(
          'execution',
          { relayTip: 5000n * AZTEC },
          { flags: RelayFlag.REQUIRE_PROVEN, target: EthAddress.random() },
        ),
      );
      await addAll(failing);
      await expect(plan()).resolves.toEqual([]);
      expect(operator.getInFlight().committed).toEqual(0n);
      // They wait for another block to be tried again.
      const [good] = await addExits({ relayTip: 9000n * AZTEC });
      expect(getPlanned(await plan(), [good])).toEqual([0]);
    });

    it.each([[], [0], [1], [2], [0, 1], [0, 2], [1, 2], [0, 1, 2]].map(mined => ({ mined })))(
      'executes each request once if the block only has the exits $mined of three',
      async ({ mined }: { mined: number[] }) => {
        await useOperator(3, { maxInFlightWei: 10n ** 18n });
        const requests = await addExits(...times(3, i => ({ relayTip: BigInt(3000 - i) * AZTEC })));
        const exits = await plan();
        expect(getPlanned(exits, requests)).toEqual([0, 1, 2]);
        const receipts = await mineWithProof(exits.filter((_, i) => mined.includes(i)));
        expect(receipts.map(({ status }) => status)).toEqual(mined.map(() => 'success'));
        await network.mine(6);
        for (const request of requests) {
          await expect(network.getExecutions(request)).resolves.toHaveLength(1);
        }
        // Nothing holds an account or money any more, and nobody paid for a transaction that did nothing.
        expect(operator.getInFlight().committed).toEqual(0n);
        await expect(countExecutionsSent(operator)).resolves.toEqual(3 - mined.length);
      },
    );

    it.each([
      ['left out', false],
      ['mined, and it reverts', true],
    ])('counts each exit once if somebody else wins one of them, and it is %s', async (_, isMined) => {
      const contested = network.addApp('contested');
      const rival = await network.addOperator('carol', {
        provingJobs: jobs,
        accountCount: 1,
        rules: { apps: AllowedApps.fromSetting('RELAYER_ALLOWED_APPS', [contested]) },
      });
      // The accounts of an operator come after those of the ones before it.
      await useOperator(3, { maxInFlightWei: 10n ** 18n });
      const requests = await addAll(
        times(3, i =>
          network.makeRequest(
            'execution',
            { relayTip: BigInt(3000 - i) * AZTEC },
            { flags: RelayFlag.REQUIRE_PROVEN, ...(i === 1 && { app: contested }) },
          ),
        ),
      );
      const exits = await plan();
      expect(getPlanned(exits, requests)).toEqual([0, 1, 2]);
      const { signal } = new AbortController();
      const others = await rival.exitPlanner.planExits(
        makeProof({ maxPriorityFeePerGas: parseGwei('3') }),
        await getBundle(),
        signal,
      );
      expect(others).toHaveLength(1);

      const receipts = await mineWithProof([...others, ...exits.filter((_, i) => isMined || i !== 1)]);
      expect(receipts.map(({ status }) => status)).toEqual(
        isMined ? ['success', 'success', 'reverted', 'success'] : ['success', 'success', 'success'],
      );
      await network.mine(6);
      const executions = await Promise.all(requests.map(request => network.getExecutions(request)));
      expect(executions.map(all => all.map(({ payee }) => payee.toString()))).toEqual(
        [operator, rival, operator].map(({ payee }) => [payee.toString()]),
      );
      expect(operator.getInFlight().committed).toEqual(0n);
      await expect(countExecutionsSent(operator)).resolves.toEqual(0);
      await expect(countExecutionsSent(rival)).resolves.toEqual(0);
    });

    it('has as many as the limit of what is in flight allows, together', async () => {
      await useOperator(3);
      const requests = await addExits(...times(3, i => ({ relayTip: BigInt(3000 - i) * AZTEC })));
      const [{ serializedTransaction }] = await plan();
      const { gas = 0n, maxFeePerGas = 0n } = parseTransaction(serializedTransaction);
      await operator.destroy();
      await useOperator(3, { maxInFlightWei: (gas * maxFeePerGas * 5n) / 2n });
      await network.act();
      expect(getPlanned(await plan(), requests)).toEqual([0, 1]);
      // The third one does not even take part in the simulation.
      expect(operator.getSimulations().at(-1)).toHaveLength(3);
      expect(operator.getInFlight().committed).toBeGreaterThan(0n);
    });

    it('skips a request that does not fit in a simulation for a smaller one', async () => {
      await useOperator(3);
      const getTerms = (relayTip: bigint, maxTotalGasLimit?: number) => ({
        relayTip: relayTip * AZTEC,
        ...(maxTotalGasLimit && { maxTotalGasLimit }),
      });
      const requests = await addExits(getTerms(4000n), getTerms(3000n, 5_000_000), getTerms(2000n));
      const [first] = await plan();
      const { gas = 0n } = parseTransaction(first.serializedTransaction);
      await operator.destroy();
      const proof = makeProof();
      const maxSimulationGas = proof.gasLimit + 3n * gas;
      await useOperator(3, { maxSimulationGas });
      await network.act();
      expect(getPlanned(await plan(proof), requests)).toEqual([0, 2]);
      const total = operator
        .getSimulations()
        .at(-1)!
        .reduce((sum, { gas }) => sum + BigInt(gas), 0n);
      expect(total).toBeLessThanOrEqual(maxSimulationGas);
    });

    it('skips a request that does not fit in the size of a bundle for a smaller one', async () => {
      await useOperator(6);
      // Takes any arguments.
      const target = EthAddress.random();
      await network.l1.cheatCodes.etch(target, '0x00');
      const makeLarge = (relayTip: bigint) =>
        network.makeRequest(
          'execution',
          { relayTip: relayTip * AZTEC, maxArgsLen: 60_000 },
          { flags: RelayFlag.REQUIRE_PROVEN, target, fixedArgs: Buffer.alloc(60_000) },
        );
      const small = network.makeRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN });
      const requests = await addAll([...times(5, i => makeLarge(BigInt(6000 - i))), small]);
      const exits = await plan();
      expect(getPlanned(exits, requests)).toEqual([0, 1, 2, 3, 5]);
      const sizes = exits.map(({ serializedTransaction }) => size(parseTransaction(serializedTransaction).data!));
      expect(sum(sizes)).toBeLessThanOrEqual(MAX_EXIT_DATA_BYTES);
    });

    it('signs no exit whose screening expired while another one was screened', async () => {
      let slowMs = 2000;
      let expiring = Fr.ZERO;
      const accepted = promiseWithResolvers<void>();
      const screener: RelayCallScreener = {
        maxSimulatedAddresses: 100,
        screen: async ({ request }) => {
          if (request.id.equals(expiring)) {
            accepted.resolve();
            return { status: 'accepted', expiresAtMs: network.dateProvider.now() + 1000 };
          }
          // The other answer arrives before.
          await accepted.promise;
          await sleep(10);
          network.dateProvider.advanceTimeMs(slowMs);
          return { status: 'accepted', expiresAtMs: network.dateProvider.now() + 1000 };
        },
      };
      await useOperator(2, { screener });
      const requests = await addExits({ relayTip: 3000n * AZTEC }, { relayTip: 2000n * AZTEC });
      expiring = requests[0].id;
      expect(getPlanned(await plan(), requests)).toEqual([1]);
      expect(operator.getAttempts()).toHaveLength(1);
      slowMs = 0;
      await network.mine(1);
      expect(getPlanned(await plan(), requests)).toEqual([0, 1]);
    });

    it('asks for no simulation if the proof leaves no gas for exits', async () => {
      const proof = makeProof();
      await useOperator(1, { maxSimulationGas: proof.gasLimit });
      await addExits({});
      const before = operator.getSimulations().length;
      await expect(plan(proof)).resolves.toEqual([]);
      expect(operator.getSimulations()).toHaveLength(before);
    });

    it('has none after a single try if the RPC refuses the simulation, and can still use the accounts', async () => {
      await useOperator(2);
      await addExits({}, {});
      const before = operator.getSimulations().length;
      operator.beforeSimulation = () => {
        throw new RpcErrorAnswer(-38026, 'client request exceeds the gas limit');
      };
      await expect(plan()).resolves.toEqual([]);
      expect(operator.getSimulations()).toHaveLength(before + 1);
      expect(operator.getAttempts()).toEqual([]);
      operator.beforeSimulation = undefined;
      await expect(plan()).resolves.toHaveLength(2);
    });

    it('signs nothing if nobody wants the exits any more after the simulation, and can still use the accounts', async () => {
      await useOperator(2);
      await addExits({}, {});
      const controller = new AbortController();
      operator.beforeSimulation = () => controller.abort();
      await expect(plan(makeProof(), undefined, controller.signal)).resolves.toEqual([]);
      operator.beforeSimulation = undefined;
      await retryFastUntil(() => operator.getFreeAccounts().length === 2, 'the accounts');
      expect(operator.getAttempts()).toEqual([]);
      await expect(plan()).resolves.toHaveLength(2);
    });

    it('goes without another whose signer is late, and that one is executed later', async () => {
      await useOperator(2, { signTimeoutMs: 5000 });
      const requests = await addExits({}, {});
      const gate = promiseWithResolvers<void>();
      let signatures = 0;
      operator.beforeSigning = () => (++signatures === 1 ? gate.promise : Promise.resolve());
      const exits = await plan();
      expect(exits).toHaveLength(1);
      gate.resolve();
      const receipts = await mineWithProof(exits);
      expect(receipts.map(({ status }) => status)).toEqual(['success']);
      await network.mine(6);
      for (const request of requests) {
        await expect(network.getExecutions(request)).resolves.toHaveLength(1);
      }
    });

    it('goes back in its place whichever is signed first, and nothing is added later', async () => {
      await useOperator(3);
      const requests = await addExits(...times(3, i => ({ relayTip: BigInt(3000 - i) * AZTEC })));
      const gates = times(3, () => promiseWithResolvers<void>());
      let signatures = 0;
      operator.beforeSigning = () => gates[signatures++].promise;
      const controller = new AbortController();
      const planned = plan(makeProof(), undefined, controller.signal);
      await retryFastUntil(() => signatures === 3, 'the three signatures');
      gates[2].resolve();
      await retryFastUntil(() => operator.getAttempts().length === 1, 'the last exit');
      gates[0].resolve();
      await retryFastUntil(() => operator.getAttempts().length === 2, 'the first exit');
      controller.abort();
      const exits = await planned;
      expect(getPlanned(exits, requests)).toEqual([0, 2]);
      await sleep(100);
      gates[1].resolve();
      await retryFastUntil(() => operator.getAttempts().length === 3, 'the late exit');
      operator.beforeSigning = undefined;
      expect(exits).toHaveLength(2);
      // The store still knows that there is a transaction for it, which it would forget if the plan had ended before.
      expect((await operator.requests.get(requests[1].id))?.attempted).toBe(true);
      await mineWithProof(exits);
      await network.mine(6);
      for (const request of requests) {
        await expect(network.getExecutions(request)).resolves.toHaveLength(1);
      }
    });

    it.each<[string, (gate: Promise<void>) => void]>([
      [
        'its signer',
        gate => {
          let signatures = 0;
          operator.beforeSigning = () => (++signatures === 1 ? gate : Promise.resolve());
        },
      ],
      [
        'the store',
        gate => {
          const { requests } = operator;
          const retain = requests.retain.bind(requests);
          jest.spyOn(requests, 'retain').mockImplementationOnce((...args) => gate.then(() => retain(...args)));
        },
      ],
    ])('is there as soon as nobody waits any longer, even if %s holds up another one', async (_, hold) => {
      await useOperator(2);
      const requests = await addExits({}, {});
      const gate = promiseWithResolvers<void>();
      hold(gate.promise);
      const controller = new AbortController();
      const planned = plan(makeProof(), undefined, controller.signal);
      await retryFastUntil(() => operator.getAttempts().length === 1, 'the first signed exit');
      controller.abort();
      const exits = await planned;
      expect(exits).toHaveLength(1);
      gate.resolve();
      const receipts = await mineWithProof(exits);
      expect(receipts.map(({ status }) => status)).toEqual(['success']);
      await network.mine(6);
      for (const request of requests) {
        await expect(network.getExecutions(request)).resolves.toHaveLength(1);
      }
    });

    it.each([
      [1, 1],
      [9, MAX_BUNDLE_EXITS],
    ])('with %d accounts, has the best %d of ten, all in the block of the proof', async (accountCount, planned) => {
      await useOperator(accountCount);
      const requests: TestRequest[] = [];
      for (const terms of chunk(
        times(10, i => ({ relayTip: BigInt(3000 - i) * AZTEC })),
        5,
      )) {
        requests.push(...(await addExits(...terms)));
      }
      const exits = await plan();
      expect(getPlanned(exits, requests)).toEqual(times(planned, i => i));
      const receipts = await mineWithProof(exits);
      expect(receipts.map(({ status }) => status)).toEqual(times(planned, () => 'success'));
    });
  });

  it('is found among many requests with higher tips that wait for a later proof', async () => {
    const [request] = await addExits({});
    const proof = makeProof();
    for (let i = 0; i < 3; i++) {
      await addExits(...times(6, () => ({ relayTip: 5000n * AZTEC })));
    }
    await expect(plan(proof)).resolves.toHaveLength(1);
    expect(operator.getAttempts().filter(isFor(request))).toHaveLength(1);
  });

  it('can be a request that a full store already keeps for its latency tip, and is then kept for both', async () => {
    const full = await network.addOperator('bob', {
      provingJobs: jobs,
      requestLimits: { maxRequests: 2, maxPayloadBytes: 1_000_000 },
    });
    const [withTip, other] = await addExits({ latencyTip: AZTEC, relayTip: 3000n * AZTEC }, { latencyTip: 0n });
    const { checkpointNumber: checkpoint } = (await full.requests.get(withTip.id))!.inclusion!;
    await full.requests.selectTips([{ id: withTip.id, checkpoint }]);
    await full.requests.retain(other.id);
    await full.act();
    expect(full.requests.isFull).toBe(true);
    await expect(full.requests.get(withTip.id)).resolves.toMatchObject({ attempted: false, isTipSelected: true });

    await expect(full.planExits()).resolves.toHaveLength(2);
    expect(full.getAttempts().filter(isFor(withTip))).toHaveLength(1);
    await expect(full.requests.get(withTip.id)).resolves.toMatchObject({ attempted: true, isTipSelected: true });
  });

  it('skips the requests whose call fails', async () => {
    const failing = network.makeRequest(
      'execution',
      { relayTip: 5000n * AZTEC },
      { flags: RelayFlag.REQUIRE_PROVEN, target: EthAddress.random() },
    );
    const good = network.makeRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN });
    const [, added] = await network.addBlock([failing, good]);
    await network.checkpoint();
    await network.act();
    await expect(plan()).resolves.toHaveLength(1);
    expect(operator.getAttempts()).toHaveLength(1);
    expect(operator.getAttempts().filter(isFor(added))).toHaveLength(1);
  });

  /** Makes a request whose arguments come from the server of an app. */
  const makeRequestWithLookup = async (terms: Partial<RelayTerms> = {}) => {
    const appHost = 'app.one.test';
    const server = await FakeAppServer.start();
    network.servers[appHost] = server;
    const request = network.makeRequest('execution', terms, {
      payloadType: RelayPayloadType.PLAIN_HTTP,
      flags: RelayFlag.REQUIRE_PROVEN | RelayFlag.RESOLVED_ARGS,
      handlerData: Buffer.from(`https://${appHost}/`),
    });
    return { request, server };
  };

  it('has its arguments if they were found while the proof was being made, and is left out if not', async () => {
    const { request, server } = await makeRequestWithLookup();
    const [added] = await network.addBlock([request]);
    await network.checkpoint();
    await network.act();
    await expect(plan()).resolves.toEqual([]);
    expect(server.requests).toEqual([]);

    jobs.prove(network.chain.length, { status: 'publishing-proof' });
    await network.actUntil(async () => (await plan()).length > 0, 'the arguments');
    expect(server.requests).toHaveLength(1);
    expect(operator.getAttempts().filter(isFor(added))).toHaveLength(1);
  });

  it('has the arguments that a server gives while the last part of the proof is made', async () => {
    const { request, server } = await makeRequestWithLookup();
    await network.addBlock([request]);
    await network.checkpoint();
    const job = jobs.prove(network.chain.length, { status: 'awaiting-checkpoints' });
    await network.act();
    expect(server.requests).toEqual([]);
    jobs.update(job, 'awaiting-root');
    await network.act();
    await retryFastUntil(() => server.requests.length === 1, 'the lookup');
    jobs.update(job, 'publishing-proof');
    await expect(plan()).resolves.toHaveLength(1);
    expect(server.requests).toHaveLength(1);
  });

  describe('while a server has not answered', () => {
    let server: FakeAppServer;
    let withLookup: TestRequest;
    let answer: () => void;

    beforeEach(async () => {
      const made = await makeRequestWithLookup();
      server = made.server;
      const gate = promiseWithResolvers<void>();
      answer = gate.resolve;
      const { respond } = server;
      server.respond = (req, res) => void gate.promise.then(() => respond(req, res));
      [withLookup] = await network.addBlock([made.request]);
      await network.checkpoint();
    });

    const startPublishing = async () => {
      jobs.prove(network.chain.length, { status: 'publishing-proof' });
      await network.act();
      await retryFastUntil(() => server.requests.length === 1, 'the lookup');
    };

    it('waits for the answer if there is nothing else', async () => {
      await startPublishing();
      const planned = plan();
      await expect(Promise.race([planned, sleep(300)])).resolves.toBeUndefined();
      answer();
      await expect(planned).resolves.toHaveLength(1);
      expect(operator.getAttempts().filter(isFor(withLookup))).toHaveLength(1);
      expect(server.requests).toHaveLength(1);
    });

    it('goes without it if another one is ready', async () => {
      const [other] = await addExits({});
      await startPublishing();
      await expect(plan()).resolves.toHaveLength(1);
      expect(operator.getAttempts().filter(isFor(other))).toHaveLength(1);
      answer();
    });

    it('is not there once nobody waits any longer, and holds no account', async () => {
      await startPublishing();
      const controller = new AbortController();
      const planned = plan(makeProof(), undefined, controller.signal);
      await sleep(100);
      controller.abort();
      await expect(planned).resolves.toEqual([]);
      expect(operator.getFreeAccounts()).toHaveLength(operator.accounts.length);
      answer();
      await expect(plan()).resolves.toHaveLength(1);
      expect(server.requests).toHaveLength(1);
    });
  });

  it('asks no server if the operator allows none, and still goes with fixed arguments', async () => {
    const { PLAIN_HTTP, OXIDE_WITHDRAWAL } = RelayPayloadType;
    const rules = { payloadTypes: { [PLAIN_HTTP]: false, [OXIDE_WITHDRAWAL]: false } };
    await operator.stop();
    operator = await network.addOperator('bob', { provingJobs: jobs, rules });
    await network.l1.cheatCodes.setBalance(operator.accounts[0], parseEther('100'));
    const { request, server } = await makeRequestWithLookup({ relayTip: 5000n * AZTEC });
    const [, fixed] = await network.addBlock([
      request,
      network.makeRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN }),
    ]);
    await network.checkpoint();
    jobs.prove(network.chain.length);
    await network.act();
    await expect(plan()).resolves.toHaveLength(1);
    expect(operator.getAttempts().filter(isFor(fixed))).toHaveLength(1);
    expect(server.connectionCount).toBe(0);
  });

  it.each([
    ['is not signed if its arguments get too old', 10_000, 0],
    ['says until when it can be offered if its arguments are still good', 0, 1],
  ])('%s during the simulation', async (_, elapsedMs, count) => {
    const { request, server } = await makeRequestWithLookup();
    await network.addBlock([request]);
    await network.checkpoint();
    jobs.prove(network.chain.length, { status: 'publishing-proof' });
    await network.actUntil(() => server.requests.length > 0, 'the lookup');
    await network.act();
    // Answers of servers are good for a minute.
    network.dateProvider.advanceTimeMs(55_000);
    operator.beforeSimulation = () => network.dateProvider.advanceTimeMs(elapsedMs);
    const exits = await plan();
    expect(exits).toHaveLength(count);
    for (const { validUntilMs } of exits) {
      expect(validUntilMs! - network.dateProvider.now()).toBeGreaterThan(0);
      expect(validUntilMs! - network.dateProvider.now()).toBeLessThanOrEqual(5000);
    }
  });

  describe('with the proposal of the last checkpoint of the proof in front', () => {
    const proposer = EthAddress.random();
    let target: EthAddress;
    let proposal: PlannedProposal;

    beforeEach(async () => {
      target = EthAddress.random();
      // Works for anyone once the proposer has called it in a transaction with a blob.
      const code = `0x3373${proposer.toString().slice(2)}146022575f546028575f5ffd5b5f495f55005b00` as const;
      await network.l1.cheatCodes.etch(target, code);
      proposal = {
        sender: proposer,
        to: target.toString(),
        data: '0x',
        gasLimit: 1_000_000n,
        blobVersionedHashes: [`0x01${'ab'.repeat(31)}`],
        feeAssetPriceModifier: 0n,
      };
    });

    const useTiming = async (timing: 'l2-block' | 'l1-checkpoint', options: Partial<TestOperatorOptions> = {}) => {
      await operator.stop();
      const all = { provingJobs: jobs, provesNextCheckpoint: true, accountCount: 3, timing, ...options };
      operator = await network.addOperator('bob', all);
    };

    /**
     * Adds some requests in a checkpoint that L1 does not have, whose calls only work after its proposal.
     * @param opts.relayTip - The one of the first request. Each of the others has a little less.
     * @param opts.messages - Messages of the same transaction that those with witnesses reference. The target ignores them.
     * @param opts.apps - The app of each request, if it is not the one of the network.
     */
    const addProposed = async (
      count: number,
      getFlags: (i: number) => number = () => RelayFlag.REQUIRE_PROVEN,
      {
        messages = [],
        apps = [],
        relayTip = 3000n * AZTEC,
        ...terms
      }: Partial<RelayTerms> & { messages?: Fr[]; apps?: AztecAddress[] } = {},
    ) => {
      const { chain } = network;
      const requests = times(count, i => {
        const flags = getFlags(i);
        const own = hasFlag(flags, RelayFlag.WITNESSES) ? messages : [];
        const allTerms = { ...terms, relayTip: relayTip - BigInt(i) * AZTEC };
        return network.makeRequest('execution', allTerms, { flags, messages: own, target, app: apps[i] });
      });
      chain.checkpointedBlock = chain.length;
      const added = await network.addBlock(requests, messages);
      chain.hasProposedCheckpoint = true;
      await network.act();
      return added;
    };

    const planAfterProposal = async (overrides: Partial<PlannedProposal> = {}) =>
      plan(makeProof(), { ...(await getBundle()), proposal: { ...proposal, ...overrides } });

    const landProposal = async () => {
      const { chain, blockSource, l1 } = network;
      chain.checkpointedBlock = undefined;
      chain.hasProposedCheckpoint = false;
      blockSource.setCheckpointedBlockNumber(chain.length);
      await l1.cheatCodes.store(target, 0n, 1n);
    };

    it.each(['l2-block', 'l1-checkpoint'] as const)(
      'works in the block of both, also for requests of that checkpoint (with the timing %s)',
      async timing => {
        await useTiming(timing);
        const requests = await addProposed(2);
        // Without the proposal, its calls do not work.
        await expect(plan()).resolves.toEqual([]);
        const before = operator.getSimulations().length;
        const exits = await planAfterProposal();
        expect(exits).toHaveLength(2);
        const [first, ...others] = operator.getSimulations().slice(before);
        expect(others).toEqual([]);
        expect(first).toHaveLength(4);
        expect(first[0].from.toLowerCase()).toEqual(proposer.toString());
        await expect(operator.getSent()).resolves.toEqual([]);

        await landProposal();
        const receipts = await mineWithProof(exits);
        expect(receipts.map(({ status }) => status)).toEqual(['success', 'success']);
        await network.mine(6);
        for (const request of requests) {
          await expect(network.getExecutions(request)).resolves.toHaveLength(1);
        }
        await expect(operator.getActions()).resolves.not.toContain('execute');
      },
    );

    it.each([[], [0], [1], [2], [0, 1], [0, 2], [1, 2], [0, 1, 2]].map(mined => ({ mined })))(
      'executes each request once if the block only has the exits $mined of three',
      async ({ mined }: { mined: number[] }) => {
        await useTiming('l1-checkpoint', { maxInFlightWei: 10n ** 18n });
        const requests = await addProposed(3);
        const exits = await planAfterProposal();
        expect(exits).toHaveLength(3);
        await landProposal();
        const receipts = await mineWithProof(exits.filter((_, i) => mined.includes(i)));
        expect(receipts.map(({ status }) => status)).toEqual(mined.map(() => 'success'));
        await network.mine(6);
        for (const request of requests) {
          await expect(network.getExecutions(request)).resolves.toHaveLength(1);
        }
        expect(operator.getInFlight().committed).toEqual(0n);
      },
    );

    it.each([
      ['raises it enough', { minimum: 1005n, tooLow: 0n, enough: 100n }],
      ['does not lower it too much', { minimum: 995n, tooLow: -100n, enough: 0n }],
    ])('is priced after the proposal, and only signed if that %s', async (_, { minimum, tooLow, enough }) => {
      const relayTip = 10n ** 6n * AZTEC;
      const { publicClient, contracts } = network.l1;
      const { ethPerFeeAsset } = await CanonicalL1State.latest(publicClient, contracts, SLOT_S);
      // The gas is almost nothing next to a tip like this.
      const income = (splitTip(relayTip).net * ethPerFeeAsset) / 10n ** 12n;
      await useTiming('l1-checkpoint', { minProfitWei: (income * minimum) / 1000n });
      await addProposed(1, undefined, { relayTip });
      await expect(planAfterProposal({ feeAssetPriceModifier: tooLow })).resolves.toEqual([]);
      await expect(planAfterProposal({ feeAssetPriceModifier: enough })).resolves.toHaveLength(1);
    });

    it('waits for the proof as any other if L1 only gets the proposal', async () => {
      await useTiming('l1-checkpoint');
      const [request] = await addProposed(1);
      await expect(planAfterProposal()).resolves.toHaveLength(1);
      await landProposal();
      await network.checkpoint();
      await network.mine(2);
      await expect(operator.getActions()).resolves.not.toContain('execute');
      await network.prove(network.addParty('prover'));
      await network.mine(6);
      await expect(network.getExecutions(request)).resolves.toHaveLength(1);
    });

    it('is not there if the proposal fails, or leaves no gas in a simulation', async () => {
      const maxSimulationGas = 10n ** 7n;
      await useTiming('l1-checkpoint', { maxSimulationGas });
      await addProposed(1);
      await expect(planAfterProposal({ gasLimit: 22_000n })).resolves.toEqual([]);
      const before = operator.getSimulations().length;
      await expect(planAfterProposal({ gasLimit: maxSimulationGas })).resolves.toEqual([]);
      expect(operator.getSimulations()).toHaveLength(before);
      expect(operator.getAttempts()).toEqual([]);
      await expect(planAfterProposal()).resolves.toHaveLength(1);
    });

    it('is not there for a request that does not need the proof, which could be executed without its checkpoint', async () => {
      await useTiming('l1-checkpoint');
      await addProposed(1, () => 0);
      await expect(planAfterProposal()).resolves.toEqual([]);
      expect(operator.getAttempts()).toEqual([]);
    });

    it.each([
      ['l1-checkpoint', RelayFlag.WITNESSES, 0],
      ['l1-checkpoint', RelayFlag.WITNESSES | RelayFlag.REQUIRE_PROVEN, 1],
      ['l2-block', RelayFlag.WITNESSES, 1],
    ] as const)(
      'with the timing %s, has a request whose target may ignore its witnesses, with the flags %d, %d times',
      async (timing, flags, count) => {
        await useTiming(timing);
        await addProposed(1, () => flags, { messages: [new Fr(5)] });
        await expect(planAfterProposal()).resolves.toHaveLength(count);
        expect(operator.getAttempts()).toHaveLength(count);
      },
    );

    it('has such a request only if its app does not wait for the checkpoint', async () => {
      const apps = [network.addApp('early'), network.addApp('waiting')];
      const timingByApp = new Map([[apps[0].toString(), 'l2-block' as const]]);
      await useTiming('l1-checkpoint', { rules: { timingByApp } });
      const added = await addProposed(2, () => RelayFlag.WITNESSES, { messages: [new Fr(5)], apps });
      await expect(planAfterProposal()).resolves.toHaveLength(1);
      expect(operator.getAttempts().map(isFor(added[0]))).toEqual([true]);
    });

    it('is not signed for such a request, even if the planner takes it', async () => {
      await useTiming('l2-block', { senderRules: { timing: 'l1-checkpoint' } });
      await addProposed(1, () => RelayFlag.WITNESSES, { messages: [new Fr(5)] });
      const before = operator.getSimulations().length;
      await expect(planAfterProposal()).resolves.toEqual([]);
      expect(operator.getSimulations().length).toBeGreaterThan(before);
      expect(operator.getAttempts()).toEqual([]);
    });

    it('is found behind requests with higher tips that have to wait until L1 has the proposal', async () => {
      await useTiming('l1-checkpoint');
      await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('20'));
      // They do not pay for their gas, and are only as many as leave room for one more.
      const unprofitable = { relayTip: 1000n * AZTEC, maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n };
      await addExits(...times(7, () => unprofitable));
      await addExits(...times(7, () => unprofitable));
      const last = 5;
      const added = await addProposed(last + 1, i => (i === last ? RelayFlag.REQUIRE_PROVEN : RelayFlag.WITNESSES), {
        messages: [new Fr(5)],
        relayTip: 500n * AZTEC,
        maxAztecPerGas: AZTEC,
        maxPriorityAztecPerGas: AZTEC,
      });
      await planAfterProposal();
      expect(operator.getAttempts().map(isFor(added[last]))).toEqual([true]);
    });
  });

  describe('with a target that depends on its block', () => {
    /** Adds an exit whose target only works in blocks where an opcode returns a value. */
    const addExitThatNeeds = async (opcode: 'number' | 'timestamp', value: bigint) => {
      const target = EthAddress.random();
      const read = { number: '43', timestamp: '42' }[opcode];
      const check = `${read}7f${value.toString(16).padStart(64, '0')}14602957`;
      await network.l1.cheatCodes.etch(target, `0x${check}5f5ffd5b00`);
      const request = network.makeRequest('execution', {}, { flags: RelayFlag.REQUIRE_PROVEN, target });
      await network.addBlock([request]);
      await network.checkpoint();
      await network.act();
    };

    it.each(['number', 'timestamp'] as const)('is simulated with the %s of the block of the bundle', async opcode => {
      const { number, timestamp } = await network.l1.publicClient.getBlock();
      // The checkpoint takes an L1 block.
      const value = opcode === 'number' ? number + 2n : timestamp + 2n * BigInt(SLOT_S);
      await addExitThatNeeds(opcode, value);
      const { target } = await getBundle();
      expect(target[opcode]).toEqual(value);
      await expect(plan()).resolves.toHaveLength(1);
      const { number: blockNumber, parent } = target;
      expect(operator.getAttempts()).toMatchObject([{ target: { blockNumber, parentHash: parent.hash } }]);
    });

    it('is simulated at the time of the next block if L1 missed slots', async () => {
      const { timestamp } = await network.l1.publicClient.getBlock();
      const value = timestamp + 4n * BigInt(SLOT_S);
      await addExitThatNeeds('timestamp', value);
      await expect(plan()).resolves.toEqual([]);
      const late = await getBundle(2);
      expect(late.target.timestamp).toEqual(value);
      await expect(plan(makeProof(), late)).resolves.toHaveLength(1);
    });
  });

  describe('is not there', () => {
    const expectNothing = async (exits: Promise<SignedBundleTransaction[]>) => {
      await expect(exits).resolves.toEqual([]);
      expect(operator.getAttempts()).toEqual([]);
      for await (const { attempted } of operator.requests.getRequests('executable')) {
        expect(attempted).toBe(false);
      }
    };

    it('if no request waits for a proof', async () => {
      await network.addRequest('proof-only');
      await network.checkpoint();
      await network.act();
      await expectNothing(plan());
    });

    it('if its deadline is before the block of the bundle', async () => {
      // The checkpoint takes an L1 block.
      const deadline = BigInt(network.getTime() + 2 * SLOT_S + SLOT_S / 2);
      await addExits({ deadline });
      await expectNothing(plan(makeProof(), await getBundle(1)));
      await expect(plan()).resolves.toHaveLength(1);
    });

    it('if the proof fails, or has another archive', async () => {
      await addExits({});
      await expectNothing(plan(makeProof({ sender: network.l1.contracts.vault })));
      await expectNothing(plan(makeProof({ endArchiveRoot: network.chain.getArchiveRoot(0) })));
    });

    it('if it would lose in the next block once its settlement is paid, or if it uses all of its gas', async () => {
      await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('20'));
      const onlyTip = { maxAztecPerGas: 0n, maxPriorityAztecPerGas: 0n };
      const [{ core }] = await addExits({ ...onlyTip, relayTip: 10n ** 6n * AZTEC });
      const { publicClient, contracts } = network.l1;
      const { nextBlock, ethPerFeeAsset } = await CanonicalL1State.latest(publicClient, contracts, 12);
      const [exit] = await plan();
      const { maxFeePerGas = 0n } = parseTransaction(exit.serializedTransaction);
      const [{ gasUsed }] = await mineWithProof([exit]);
      expect(maxFeePerGas).toBeLessThan((nextBlock.baseFee * 5n) / 4n);
      await network.mine(6);

      const { relayTip: high, maxTotalGasLimit } = unpackRelayTerms(core);
      // A quarter over the cost of some gas in the next block, without the share of the protocol.
      const getTip = (gas: bigint) => (gas * maxFeePerGas * 10n ** 12n * 10n * 5n) / (ethPerFeeAsset * 9n * 4n);
      const settlementGas = VAULT_GAS.settle.marginal;
      const relayTip = getTip(BigInt(maxTotalGasLimit) + settlementGas);
      expect(relayTip).toBeLessThan(high);
      await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('20'));
      // One only pays for the gas of the simulation, and the other does not pay for its settlement.
      await addExits(
        { ...onlyTip, relayTip: getTip(gasUsed + settlementGas) },
        { ...onlyTip, relayTip: getTip(BigInt(maxTotalGasLimit)) },
      );
      await expectNothing(plan());
      await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('20'));
      await addExits({ ...onlyTip, relayTip });
      await expect(plan()).resolves.toHaveLength(1);
    });

    it('if the proof offers no priority fee, since the exit could then go first', async () => {
      await addExits({});
      await expectNothing(plan(makeProof({ maxPriorityFeePerGas: 0n })));
    });

    it('if its target block has passed, is of another chain or is not the next one, or nobody waits for it', async () => {
      await addExits({});
      const old = await getBundle();
      await network.mine(1);
      await expectNothing(plan(makeProof(), old));
      const { target, ...bundle } = await getBundle();
      await expectNothing(plan(makeProof(), { ...bundle, target: { ...target, number: target.number + 1n } }));
      const parent = { ...target.parent, hash: numberToHex(1, { size: 32 }) };
      await expectNothing(plan(makeProof(), { ...bundle, target: { ...target, parent } }));
      await expectNothing(plan(makeProof(), undefined, AbortSignal.abort()));
    });

    it('while the relayer does not run', async () => {
      await addExits({});
      const { exitPlanner } = operator;
      await operator.stop();
      await expect(
        exitPlanner.planExits(makeProof(), await getBundle(), new AbortController().signal),
      ).resolves.toEqual([]);
      await operator.start();
      expect(operator.getAttempts()).toEqual([]);
    });
  });

  it('is made again for the next block after a miss, with the fees of that one', async () => {
    await addExits({ relayTip: 10n ** 6n * AZTEC });
    const [missed] = await plan();
    await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('50'));
    await network.mine(1);
    const [next] = await plan();
    const [before, after] = [missed, next].map(exit => parseTransaction(exit.serializedTransaction));
    expect(after.nonce).toEqual(before.nonce);
    expect(after.maxFeePerGas!).toBeGreaterThan(before.maxFeePerGas!);
    await expect(mineWithProof([next])).resolves.toMatchObject([{ status: 'success' }]);
  });

  it.each([
    [5, 1],
    [20, 0],
  ])('looks at a few requests at most: after %d that do not pay, it finds %d', async (count, found) => {
    await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('20'));
    const unprofitable = times(count, i => ({
      relayTip: BigInt(1000 + i) * AZTEC,
      maxAztecPerGas: 0n,
      maxPriorityAztecPerGas: 0n,
    }));
    const good = { relayTip: 500n * AZTEC, maxAztecPerGas: AZTEC, maxPriorityAztecPerGas: AZTEC };
    for (const terms of chunk([...unprofitable, good], 7)) {
      await addExits(...terms);
    }
    await expect(plan()).resolves.toHaveLength(found);
  });
});
