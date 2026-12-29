import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import type { PlannedBundle, PlannedProof, SignedBundleTransaction } from '@aztec-labs/ethereum/private-bundles';
import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayFlag, RelayPayloadType, type RelayTerms, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { type Hex, keccak256, numberToHex, parseGwei, parseTransaction } from 'viem';

import { CanonicalL1State } from './l1-state.js';
import { FakeAppServer } from './test/fake_app_server.js';
import type { TestOperator } from './test/operator.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest } from './test/relay_network.js';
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

  const getBundle = async (blocksAhead = 1): Promise<PlannedBundle> => {
    const { number, hash, timestamp } = await network.l1.publicClient.getBlock();
    return {
      id: `bundle-${++bundleCount}`,
      endpointIds: ['TEST'],
      target: {
        number: number + BigInt(blocksAhead),
        timestamp: timestamp + BigInt(blocksAhead * SLOT_S),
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
    expect(operator.getAttempts().filter(isFor(request))).toMatchObject([{ state: { type: 'live' } }]);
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
      await network.mineOnly();
      if (restarts) {
        await operator.restart();
      }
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

  it('is the one with the highest tip among those that work', async () => {
    const [low, high, higher] = await addExits(
      { relayTip: 1000n * AZTEC },
      { relayTip: 2000n * AZTEC },
      { relayTip: 3000n * AZTEC },
    );
    const exits = await plan();
    expect(exits).toHaveLength(1);
    expect(operator.getAttempts().filter(isFor(higher))).toHaveLength(1);
    // The next bundle for the same proof cannot have the same request, nor use its account.
    await plan();
    expect(operator.getAttempts().filter(isFor(high))).toHaveLength(1);
    expect(operator.getAttempts().filter(isFor(low))).toHaveLength(0);
    const [first, second] = operator.getAttempts();
    expect(first.sender.equals(second.sender)).toBe(false);
    // There are no more accounts.
    await expect(plan()).resolves.toEqual([]);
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
    const prover = EthAddress.random();
    const lastCheckpoint = CheckpointNumber(network.chain.length);
    await full.requests.commitToProof({ prover, fromCheckpoint: CheckpointNumber(1), toCheckpoint: lastCheckpoint });
    await full.requests.markTips();
    await full.requests.retain(other.id);
    await full.act();
    expect(full.requests.isFull).toBe(true);
    await expect(full.requests.get(withTip.id)).resolves.toMatchObject({ attempted: false, tipProver: prover });

    await expect(full.planExits()).resolves.toHaveLength(1);
    expect(full.getAttempts().filter(isFor(withTip))).toHaveLength(1);
    await expect(full.requests.get(withTip.id)).resolves.toMatchObject({ attempted: true, tipProver: prover });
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

  it('has its arguments if they were found while the proof was being made, and is left out if not', async () => {
    const appHost = 'app.one.test';
    network.servers[appHost] = await FakeAppServer.start();
    const request = network.makeRequest(
      'execution',
      {},
      {
        payloadType: RelayPayloadType.PLAIN_HTTP,
        flags: RelayFlag.REQUIRE_PROVEN | RelayFlag.RESOLVED_ARGS,
        handlerData: Buffer.from(`https://${appHost}/`),
      },
    );
    const [added] = await network.addBlock([request]);
    await network.checkpoint();
    await network.act();
    await expect(plan()).resolves.toEqual([]);
    expect(network.servers[appHost].requests).toEqual([]);

    jobs.prove(network.chain.length, { status: 'publishing-proof' });
    await network.actUntil(async () => (await plan()).length > 0, 'the arguments');
    expect(network.servers[appHost].requests).toHaveLength(1);
    expect(operator.getAttempts().filter(isFor(added))).toHaveLength(1);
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
      const value = opcode === 'number' ? number + 3n : timestamp + 3n * BigInt(SLOT_S);
      await addExitThatNeeds(opcode, value);
      const near = await getBundle(1);
      const far = await getBundle(2);
      expect(far.target[opcode]).toEqual(value);
      await expect(plan(makeProof(), near)).resolves.toEqual([]);
      await expect(plan(makeProof(), far)).resolves.toHaveLength(1);
      expect(operator.getAttempts()).toMatchObject([{ target: { blockNumber: far.target.number } }]);
    });

    it('is simulated at the time of the next block if L1 missed slots', async () => {
      const { timestamp } = await network.l1.publicClient.getBlock();
      const value = timestamp + 4n * BigInt(SLOT_S);
      await addExitThatNeeds('timestamp', value);
      await expect(plan(makeProof(), await getBundle(1))).resolves.toEqual([]);
      const bundle = await getBundle(1);
      const late = { ...bundle, target: { ...bundle.target, timestamp: value } };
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
      await expectNothing(plan(makeProof(), await getBundle(2)));
      await expect(plan(makeProof(), await getBundle(1))).resolves.toHaveLength(1);
    });

    it('if the proof fails, or has another archive', async () => {
      await addExits({});
      await expectNothing(plan(makeProof({ sender: network.l1.contracts.vault })));
      await expectNothing(plan(makeProof({ endArchiveRoot: network.chain.getArchiveRoot(0) })));
    });

    it('if it would lose at the highest base fee that its block can have, although not at the next one', async () => {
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
      await expectNothing(plan(makeProof(), await getBundle(1)));
      await network.l1.cheatCodes.setNextBlockBaseFeePerGas(parseGwei('20'));
      await addExits({ ...onlyTip, relayTip });
      await expectNothing(plan(makeProof(), await getBundle(5)));
      await expect(plan(makeProof(), await getBundle(1))).resolves.toHaveLength(1);
    });

    it('if the proof offers no priority fee, since the exit could then go first', async () => {
      await addExits({});
      await expectNothing(plan(makeProof({ maxPriorityFeePerGas: 0n })));
    });

    it('if its target block has passed or is of another chain, or nobody waits for it any more', async () => {
      await addExits({});
      await expectNothing(plan(makeProof(), await getBundle(0)));
      const { target, ...bundle } = await getBundle();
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

  it('can pay for the block after the next one, whatever its base fee is', async () => {
    await addExits({});
    const near = await plan(makeProof(), await getBundle(1));
    await network.mine(1);
    const { baseFeePerGas } = await network.l1.publicClient.getBlock();
    const [far] = await plan(makeProof(), await getBundle(2));
    expect(near).toHaveLength(1);
    const { maxFeePerGas = 0n } = parseTransaction(far.serializedTransaction);
    // Two blocks that are full.
    expect(maxFeePerGas).toBeGreaterThan((baseFeePerGas! * 81n) / 64n);
    expect(maxFeePerGas).toBeLessThan(parseGwei('100'));
  });

  it('looks at a few requests at most, however many wait for the proof', async () => {
    const failing = times(6, i =>
      network.makeRequest(
        'execution',
        { relayTip: BigInt(1000 + i) * AZTEC },
        { flags: RelayFlag.REQUIRE_PROVEN, target: EthAddress.random() },
      ),
    );
    const good = network.makeRequest('execution', { relayTip: 500n * AZTEC }, { flags: RelayFlag.REQUIRE_PROVEN });
    await network.addBlock([...failing, good]);
    await network.checkpoint();
    await network.act();
    await expect(plan()).resolves.toEqual([]);
  });
});
