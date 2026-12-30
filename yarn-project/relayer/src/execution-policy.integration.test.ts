import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type ExecutionPayload, RelayFlag, RelayPayloadType } from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';

import { AllowedApps } from './allowed-apps.js';
import { FakeAppServer } from './test/fake_app_server.js';
import type { TestOperator } from './test/operator.js';
import { TestOxideDeployment, deployOxideAdapter } from './test/oxide_deployment.js';
import type { TestRules } from './test/policy.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { setArchiveRoot } from './test/relay_l1.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest } from './test/relay_network.js';

const AZTEC = 10n ** 18n;
const FLEETS = ['fleet.one.test', 'fleet.two.test'];

describeWithAnvil('operators that only execute some kinds of requests', () => {
  jest.setTimeout(120_000);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
  });

  afterEach(async () => {
    await host.reset();
  });

  const noVanilla: TestRules = { payloadTypes: { [RelayPayloadType.VANILLA]: false } };

  describe('and not the vanilla ones', () => {
    it('neither simulate nor execute them, from the mempool or from blocks, until a restart that allows them', async () => {
      const alice = await network.addOperator('alice', {
        timing: 'mempool',
        maxInFlightWei: 10n ** 18n,
        rules: noVanilla,
      });
      const { length } = alice.getSimulations();
      const ignored = await network.addPendingRequest('execution');
      await network.act();
      await network.includeTx(ignored.txHash);
      await network.mine(3);
      expect([network.simulatedTxs, await alice.getSent()]).toEqual([[], []]);
      expect(alice.getSimulations()).toHaveLength(length);

      alice.setRules({});
      await alice.restart();
      await network.mineUntil(() => network.isExecuted(ignored), 'the execution');
    });

    it('still prove part of an epoch for their latency tips', async () => {
      const jobs = new TestProverJobs(network.chain);
      const { baseFeePerGas } = await network.l1.publicClient.getBlock();
      jobs.cost = { gasLimit: 3_000_000n, maxFeePerGas: baseFeePerGas!, recordsProof: true };
      const proverId = network.addParty('prover');
      const config = { proverId, minProfitWei: 1n, provingTimeS: 600, allowedApps: AllowedApps.ALL };
      const alice = await network.addOperator('alice', {
        rules: noVanilla,
        provingJobs: jobs,
        partialProofs: { prover: jobs, config },
      });
      await network.addRequest('execution', { latencyTip: 10_000n * AZTEC });
      await network.checkpoint();
      await network.act();
      expect(jobs.requests).toHaveLength(1);
      await expect(alice.getSent()).resolves.toEqual([]);
    });

    it('settle one that was executed before, without executing it again', async () => {
      const alice = await network.addOperator('alice');
      const request = await network.addRequest('execution');
      await network.act();
      await alice.stop();
      alice.setRules(noVanilla);
      await network.mineOnly();
      await alice.start();
      await network.mine(6);
      const { fee, payment, credit } = await network.getShares(request);
      await network.prove(network.addParty('prover'));
      await network.mineUntil(() => network.isSettled(request), 'the settlement');
      await expect(alice.getActions()).resolves.toEqual(['execute', 'settle']);
      const balances = { earned: { alice: payment, protocol: fee }, credits: { app: credit }, reserved: 0n };
      await expect(network.getBalances()).resolves.toEqual(balances);
    });
  });

  describe('of Oxide', () => {
    let deployments: TestOxideDeployment[];
    /** Only withdrawals from the first portal, and nothing else. */
    let onlyFirst: TestRules;

    beforeEach(async () => {
      await deployOxideAdapter(network.l1);
      deployments = await timesAsync(2, () => TestOxideDeployment.deploy(network.l1));
      for (const [i, name] of FLEETS.entries()) {
        network.servers[name] = await FakeAppServer.start();
        network.servers[name].respond = deployments[i].createResponder(network.servers[name]);
      }
      onlyFirst = {
        payloadTypes: {
          [RelayPayloadType.VANILLA]: false,
          [RelayPayloadType.L1_RESOLVER]: false,
          [RelayPayloadType.PLAIN_HTTP]: false,
        },
        oxidePortals: [deployments[0].domain.l1Portal],
      };
    });

    const addWithdrawal = async (
      deployment: number,
      {
        fleet = deployment,
        overrides = {},
        flags = 0,
      }: { fleet?: number; overrides?: Partial<ExecutionPayload>; flags?: number } = {},
      withdrawal = deployments[deployment].makeWithdrawal(`https://${FLEETS[fleet]}/`),
    ): Promise<TestRequest> => {
      const { messageHash, payload } = withdrawal;
      const terms = { maxTotalGasLimit: 2_000_000, relayTip: 5000n * AZTEC };
      const request = network.makeRequest('execution', terms, {
        ...payload,
        flags: payload.flags | flags,
        ...overrides,
        messages: [messageHash],
      });
      const [added] = await network.addBlock([request], [messageHash]);
      await deployments[deployment].authorize(network.chain, added.txHash, messageHash);
      return added;
    };

    const countConnections = () => FLEETS.map(name => network.servers[name].connectionCount);
    const areExecuted = (...requests: TestRequest[]) =>
      Promise.all(requests.map(request => network.isExecuted(request)));

    it('finalize those of a listed portal, and ask nothing for the others, whatever fleet they name', async () => {
      const alice = await network.addOperator('alice', { rules: onlyFirst });
      const ignored = [
        await addWithdrawal(1),
        await addWithdrawal(1, { fleet: 0 }),
        await network.addRequest('execution'),
      ];
      await network.prove(network.addParty('prover'));
      await network.mine(3);
      expect(countConnections()).toEqual([0, 0]);

      const allowed = await addWithdrawal(0);
      await network.prove(network.addParty('prover'));
      await network.actUntil(async () => (await alice.getSent()).length > 0, 'the execution');
      await network.mineUntil(() => network.isSettled(allowed), 'the settlement');
      await expect(areExecuted(allowed, ...ignored)).resolves.toEqual([true, false, false, false]);
      await expect(alice.getActions()).resolves.toEqual(['execute', 'settle']);
      expect(countConnections()[1]).toBe(0);

      alice.setRules({});
      await alice.restart();
      await network.actUntil(() => countConnections()[1] > 0, 'the other fleet to be asked');
    });

    it('do not finalize one that takes the message of another portal', async () => {
      const alice = await network.addOperator('alice', { rules: onlyFirst });
      const { payload } = deployments[0].makeWithdrawal(`https://${FLEETS[0]}/`);
      const { messageHash } = deployments[1].makeWithdrawal(`https://${FLEETS[1]}/`);
      const forged = await addWithdrawal(1, {}, { payload, messageHash });
      await network.prove(network.addParty('prover'));
      await network.mine(3);
      expect(countConnections()).toEqual([0, 0]);
      expect([await alice.getSent(), await network.isExecuted(forged)]).toEqual([[], false]);
    });

    it('neither simulate nor execute a vanilla call to the adapter, also from a listed portal', async () => {
      const alice = await network.addOperator('alice', { rules: onlyFirst });
      const { length } = alice.getSimulations();
      const vanilla = {
        payloadType: RelayPayloadType.VANILLA,
        flags: RelayFlag.WITNESSES,
        handlerData: Buffer.alloc(0),
      };
      const direct = await addWithdrawal(0, { overrides: vanilla });
      await network.prove(network.addParty('prover'));
      await network.mine(3);
      expect(alice.getSimulations()).toHaveLength(length);
      expect([await alice.getSent(), await network.isExecuted(direct)]).toEqual([[], false]);
    });

    describe('and a prover', () => {
      let jobs: TestProverJobs;

      beforeEach(async () => {
        jobs = new TestProverJobs(network.chain);
        await network.l1.cheatCodes.setBalance(network.l1.contracts.rollup, 10n ** 18n);
      });

      const addExit = async (deployment: number) => {
        await addWithdrawal(deployment, { flags: RelayFlag.REQUIRE_PROVEN });
        await network.checkpoint();
        await network.act();
        jobs.prove(network.chain.length);
      };

      /** Plans a bundle where the portal takes the withdrawals, for which the proof of the harness is not enough. */
      const planExits = async (operator: TestOperator) => {
        const { l1, chain } = network;
        const last = CheckpointNumber(chain.length);
        await setArchiveRoot(l1, last, chain.getArchiveRoot(last));
        await l1.rollupCheatCodes.markAsProven(last);
        return operator.planExits();
      };

      it('only ask the fleet of a listed portal while the proof is made, and only put its exits in bundles', async () => {
        const alice = await network.addOperator('alice', { rules: onlyFirst, provingJobs: jobs });
        await addExit(1);
        await network.mine(2);
        await expect(alice.planExits()).resolves.toEqual([]);
        expect(countConnections()).toEqual([0, 0]);

        await addExit(0);
        await network.actUntil(() => network.servers[FLEETS[0]].requests.length === 2, 'the signature');
        await expect(planExits(alice)).resolves.toHaveLength(1);
        expect(countConnections()[1]).toBe(0);
      });

      // The rest of the relayer never gets that far with one of another portal.
      it.each([
        ['nothing for the others, whoever asks', false],
        ['those of any portal without a list', true],
      ])('sign %s', async (_, isAllowed) => {
        const senderRules = isAllowed ? {} : onlyFirst;
        const alice = await network.addOperator('alice', { senderRules, provingJobs: jobs });
        await addExit(1);
        await network.actUntil(() => network.servers[FLEETS[1]].requests.length === 2, 'the signature');
        await expect(planExits(alice)).resolves.toHaveLength(isAllowed ? 1 : 0);
        expect(alice.getAttempts()).toHaveLength(isAllowed ? 1 : 0);
      });

      it('do not ask the L1 signer for the others without a bundle, whoever asks', async () => {
        const alice = await network.addOperator('alice', { senderRules: onlyFirst });
        let signatures = 0;
        alice.beforeSigning = () => {
          signatures++;
          return Promise.resolve();
        };
        await addWithdrawal(1);
        await network.prove(network.addParty('prover'));
        await network.actUntil(() => network.servers[FLEETS[1]].requests.length === 2, 'the signature');
        await network.mine(3);
        expect(signatures).toBe(0);
        expect([alice.getAttempts(), await alice.getSent()]).toEqual([[], []]);

        const allowed = await addWithdrawal(0);
        await network.prove(network.addParty('prover'));
        await network.mineUntil(() => network.isExecuted(allowed), 'the allowed withdrawal');
        expect(signatures).toBeGreaterThan(0);
      });
    });

    it('use the nonce of one that was not mined only for a portal that is still in the list', async () => {
      const alice = await network.addOperator('alice', { accountCount: 1 });
      alice.dropsTransactions = true;
      const removed = await addWithdrawal(1);
      await network.prove(network.addParty('prover'));
      await network.actUntil(async () => (await alice.getSent()).length > 0, 'the first transaction');
      const connections = countConnections();
      alice.setRules(onlyFirst);
      await alice.restart();
      alice.dropsTransactions = false;
      await network.mine(6);
      expect([(await alice.getSent()).length, countConnections()]).toEqual([1, connections]);

      const allowed = await addWithdrawal(0);
      await network.prove(network.addParty('prover'));
      await network.actUntil(async () => (await alice.getSent()).length > 1, 'the second transaction');
      await network.mineUntil(() => network.isExecuted(allowed), 'the execution');
      const [first, second] = await alice.getSent();
      expect([second.from, second.nonce]).toEqual([first.from, first.nonce]);
      expect(await network.isExecuted(removed)).toBe(false);
    });
  });

  it('do not let many of them keep another one waiting', async () => {
    const { L1_RESOLVER } = RelayPayloadType;
    const alice = await network.addOperator('alice', { rules: { payloadTypes: { [L1_RESOLVER]: false } } });
    const handlerData = Fr.random().toBuffer().subarray(0, 20);
    const ignored = { payloadType: L1_RESOLVER, flags: RelayFlag.RESOLVED_ARGS, handlerData };
    await network.addBlock(times(8, () => network.makeRequest('execution', { relayTip: 9000n * AZTEC }, ignored)));
    const request = await network.addRequest('execution');
    await network.act();
    await expect(alice.getActions()).resolves.toEqual(['execute']);
    await network.mineUntil(() => network.isExecuted(request), 'the execution');
  });
});
