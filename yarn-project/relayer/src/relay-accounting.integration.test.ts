import { describeWithAnvil } from '@aztec-labs/ethereum/test';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { hexToBuffer } from '@aztec-labs/foundation/string';
import {
  RelayFlag,
  type RelayWithdrawal,
  computeReservation,
  computeWithdrawalMessage,
  encodeFinalizeWithdrawal,
  splitTargetCalldata,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';

import type { TestOperator } from './test/operator.js';
import { deployRecordingForwarder, encodeProofSubmission } from './test/proof_forwarder.js';
import { TestNetworkL1, type TestRelayNetwork, type TestRequest, splitTip } from './test/relay_network.js';

const AZTEC = 10n ** 18n;
const HOUR_S = 3600;
const DAY_S = 24 * HOUR_S;

describeWithAnvil('who gets what relay requests reserve', () => {
  jest.setTimeout(120_000);

  const latencyTip = 500n * AZTEC;
  const { fee: latencyFee, net: netLatencyTip } = splitTip(latencyTip);

  let host: TestNetworkL1;
  let network: TestRelayNetwork;
  /** ID of a prover. */
  let prover: EthAddress;

  beforeAll(async () => {
    host = await TestNetworkL1.start();
  });

  afterAll(async () => {
    await host?.stop();
  });

  beforeEach(async () => {
    network = await host.createNetwork();
    prover = network.addParty('prover');
  });

  afterEach(async () => {
    await host.reset();
  });

  const inHours = (hours: number) => BigInt(network.getTime() + hours * HOUR_S);

  const getReservation = ({ core }: Pick<TestRequest, 'core'>) => computeReservation(unpackRelayTerms(core));

  const mineUntilSettled = async (...requests: TestRequest[]) => {
    for (const request of requests) {
      await network.mineUntil(() => network.isSettled(request), `the settlement of ${request.id}`);
    }
  };

  describe('when one operator relays and another one proves', () => {
    it.each(['recordProvenCheckpoint', 'the proof forwarder'])(
      'pays each one its tips once, for a partial proof recorded with %s',
      async recorder => {
        const isForwarded = recorder !== 'recordProvenCheckpoint';
        const forwarder = isForwarded ? await deployRecordingForwarder(network.l1) : undefined;
        // They wait until nobody can record the proof any more.
        const settlement = { maxAgeS: DAY_S, minAmountWei: 10n ** 30n };
        const relayer = await network.addOperator('relayer', { settlement });
        const proverNode = await network.addOperator('node of the prover', {
          isExecuting: false,
          settlement: { ...settlement, proverIds: [prover], recordProofs: true },
        });

        const relayed = await network.addRequest('execution', { latencyTip });
        const proofOnly = await network.addRequest('proof-only', { latencyTip });
        await network.act();
        await network.mine(6);
        const [execution] = await network.getExecutions(relayed);
        expect(execution.payee.equals(relayer.payee)).toBe(true);

        await network.proveInNextBlock(prover);
        if (forwarder) {
          const data = encodeProofSubmission(CheckpointNumber(network.chain.length));
          await expect(network.sendFromOthers(forwarder, data)).resolves.toBe(true);
        }
        await network.mine(3);
        // The epoch goes on, and the proof of someone else covers all of it.
        const ofLaterProof = await network.addRequest('proof-only', { latencyTip });
        const other = network.addParty('other prover');
        await network.prove(other);
        await expect(network.settle(ofLaterProof)).resolves.toBe(true);
        await network.proveLaterEpoch();

        await network.passTime(DAY_S);
        await mineUntilSettled(relayed, proofOnly);
        await network.mine(20);
        const { fee, payment, credit } = await network.getShares(relayed);
        await expect(network.getBalances()).resolves.toEqual({
          earned: {
            relayer: payment,
            prover: 2n * netLatencyTip,
            'other prover': netLatencyTip,
            protocol: fee + 3n * latencyFee,
          },
          credits: { app: credit - latencyTip },
          reserved: 0n,
        });
        await expect(network.getClaimable(prover)).resolves.toEqual(0n);
        const records = (await proverNode.getActions()).filter(action => action === 'recordProvenCheckpoint');
        expect(records).toHaveLength(isForwarded ? 0 : 1);
      },
    );
  });

  describe('when an operator disappears', () => {
    let alice: TestOperator;
    let bob: TestOperator;

    it('pays the one that has the payload for an execution that the other one did not finish', async () => {
      alice = await network.addOperator('alice');
      bob = await network.addOperator('bob');
      alice.dropsTransactions = true;
      bob.dropsTransactions = true;
      const request = await network.addRequest('execution');
      await network.act();
      await expect(alice.getActions()).resolves.toEqual(['execute']);
      await alice.stop();

      // From here on, only the relayers have the payload.
      network.txs.clear();
      await bob.stop();
      bob.dropsTransactions = false;
      await bob.start();
      await network.mineUntil(() => network.isExecuted(request), 'the execution');
      await network.prove(prover);
      await mineUntilSettled(request);
      // The first one finds out when it comes back, and does not spend anything.
      alice.dropsTransactions = false;
      await alice.start();
      await network.mine(6);
      await expect(alice.getActions()).resolves.toEqual(['execute']);
      expect((await bob.getActions()).slice(1)).toEqual(['execute', 'settle']);

      const { fee, payment, credit } = await network.getShares(request);
      await expect(network.getBalances()).resolves.toEqual({
        earned: { bob: payment, protocol: fee },
        credits: { app: credit },
        reserved: 0n,
      });
    });

    it('gets the tip of a prover without the payload, and gives the rest back, once it is too late to execute', async () => {
      alice = await network.addOperator('alice');
      const request = await network.addRequest('execution', { latencyTip });
      await alice.stop();
      await network.prove(prover);
      network.finalize();

      bob = await network.addOperator('bob', { settlement: { proverIds: [prover], recordProofs: true } });
      await network.mine(20);
      await expect(bob.requests.get(request.id)).resolves.toMatchObject({ payload: { status: 'unavailable' } });
      await expect(bob.getActions()).resolves.toEqual(['recordProvenCheckpoint']);
      await expect(network.getBalances()).resolves.toEqual({
        earned: {},
        credits: {},
        reserved: getReservation(request),
      });

      await network.passTime(DAY_S);
      await mineUntilSettled(request);
      await network.mine(20);
      await expect(bob.getActions()).resolves.toEqual(['recordProvenCheckpoint', 'settle', 'collect']);
      await expect(network.getBalances()).resolves.toEqual({
        earned: { prover: netLatencyTip, protocol: latencyFee },
        credits: { app: getReservation(request) - latencyTip },
        reserved: 0n,
      });
    });

    it('gets paid for what it executed if anyone settles it with the event of the request', async () => {
      alice = await network.addOperator('alice');
      const request = await network.addRequest('execution');
      await network.act();
      await network.mine();
      await expect(network.isExecuted(request)).resolves.toBe(true);
      await alice.stop();
      await network.prove(prover);
      network.finalize();

      bob = await network.addOperator('bob');
      await network.mine(20);
      // It is not worth anything for the other operator, which has all that it takes.
      await expect(bob.getActions()).resolves.toEqual([]);
      const { core, txHash, messageHash } = (await bob.requests.get(request.id))!;
      await expect(network.settle({ core, txHash, messageHash })).resolves.toBe(true);
      const { fee, payment, credit } = await network.getShares(request);
      const balances = { earned: { alice: payment, protocol: fee }, credits: { app: credit }, reserved: 0n };
      await expect(network.getBalances()).resolves.toEqual(balances);

      await alice.start();
      await network.mine(20);
      await expect(alice.getActions()).resolves.toEqual(['execute']);
      await expect(network.getBalances()).resolves.toEqual(balances);
    });
  });

  it('gives back what nobody earned before its deadline, and nothing else', async () => {
    const alice = await network.addOperator('alice', { settlement: { proverIds: [prover], recordProofs: true } });
    const executed = await network.addRequest('execution', { latencyTip, latencyDeadline: inHours(1) });
    await network.act();
    await network.mine();
    alice.dropsTransactions = true;
    const [early, late] = [inHours(1), inHours(12)];
    const [provenInTime, provenLate] = await network.addBlock([
      network.makeRequest('execution', { deadline: early, latencyTip, latencyDeadline: late }),
      network.makeRequest('execution', { deadline: early, latencyTip, latencyDeadline: early }),
    ]);
    await network.act();
    const lost = (await alice.getSent()).slice(1);
    expect(lost.map(({ action }) => action)).toEqual(['execute', 'execute']);
    const executor = EthAddress.fromString(network.l1.executor);
    for (const { data } of lost) {
      await network.l1.publicClient.call({ to: network.l1.executor, data });
    }

    await network.passTime(2 * HOUR_S);
    alice.dropsTransactions = false;
    await network.prove(prover);
    // The calls worked before the deadline, and now nobody can send them.
    for (const { data } of lost) {
      await expect(network.sendFromOthers(executor, data)).resolves.toBe(false);
    }
    await network.mine(2);
    const actions = (await alice.getActions()).slice(1 + lost.length);
    expect(actions).toContain('recordProvenCheckpoint');
    expect(actions).not.toContain('execute');

    await mineUntilSettled(executed, provenInTime);
    await network.mine(20);
    // Its operator does not pay to give everything back to the app, but the app can do it.
    await expect(network.isSettled(provenLate)).resolves.toBe(false);
    await expect(network.settle(provenLate)).resolves.toBe(true);
    await expect(network.getClaimable(prover)).resolves.toEqual(0n);
    const { fee, payment, credit } = await network.getShares(executed);
    await expect(network.getBalances()).resolves.toEqual({
      earned: { alice: payment, prover: netLatencyTip, protocol: fee + latencyFee },
      credits: { app: credit + getReservation(provenInTime) - latencyTip + getReservation(provenLate) },
      reserved: 0n,
    });
  });

  it('does not let anyone settle a request that can still be executed', async () => {
    const request = await network.addRequest('execution', { deadline: inHours(1) });
    await network.prove(prover);
    await expect(network.settle(request)).resolves.toBe(false);
    const alice = await network.addOperator('alice');
    await network.mine();
    await mineUntilSettled(request);
    await expect(alice.getActions()).resolves.toEqual(['execute', 'settle']);
    const { fee, payment, credit } = await network.getShares(request);
    await expect(network.getBalances()).resolves.toEqual({
      earned: { alice: payment, protocol: fee },
      credits: { app: credit },
      reserved: 0n,
    });
  });

  describe('when the sponsor of an app withdraws', () => {
    const amount = 300n * AZTEC;
    let withdrawal: RelayWithdrawal;
    let messageHash: Fr;

    beforeEach(async () => {
      const recipient = network.addParty('sponsor');
      withdrawal = { app: network.app, salt: Fr.random(), amount, recipient };
      messageHash = computeWithdrawalMessage(withdrawal, network.l1.deployment);
      await network.fundVault(amount);
    });

    const finalizeWithdrawal = async ({ txHash }: TestRequest) => {
      const witness = await network.getWitness({ txHash, messageHash });
      return network.sendFromOthers(network.l1.contracts.vault, encodeFinalizeWithdrawal(withdrawal, [witness]));
    };

    it('pays the withdrawal once, and all the requests that were open', async () => {
      const alice = await network.addOperator('alice');
      const before = await network.addRequest('execution');
      await network.act();
      await network.mine();
      alice.dropsTransactions = true;
      const [same] = await network.addBlock([network.makeRequest('execution')], [messageHash]);
      const after = await network.addRequest('execution');
      await network.prove(prover);

      await expect(finalizeWithdrawal(same)).resolves.toBe(true);
      await expect(finalizeWithdrawal(same)).resolves.toBe(false);
      const requests = [before, same, after];
      const reserved = sumBigint(requests.map(getReservation));
      await expect(network.getBalances()).resolves.toEqual({ earned: { sponsor: amount }, credits: {}, reserved });

      alice.dropsTransactions = false;
      await network.act();
      await mineUntilSettled(...requests);
      await expect(finalizeWithdrawal(same)).resolves.toBe(false);
      const { fee, payment, credit } = await network.getTotalShares(requests);
      await expect(network.getBalances()).resolves.toEqual({
        earned: { sponsor: amount, alice: payment, protocol: fee },
        credits: { app: credit },
        reserved: 0n,
      });
    });

    it.each([false, true])('pays it once if a request finalizes it too (someone else is first: %s)', async isLate => {
      const alice = await network.addOperator('alice');
      const flags = RelayFlag.WITNESSES;
      const calldata = hexToBuffer(encodeFinalizeWithdrawal(withdrawal, []));
      const call = { target: network.l1.contracts.vault, flags, ...splitTargetCalldata(flags, calldata) };
      const request = network.makeRequest('execution', { deadline: inHours(1) }, { ...call, messages: [messageHash] });
      const [added] = await network.addBlock([request], [messageHash]);
      await network.act();
      await expect(alice.getActions()).resolves.toEqual([]);
      if (isLate) {
        await alice.stop();
      }
      await network.prove(prover);
      if (isLate) {
        await expect(finalizeWithdrawal(added)).resolves.toBe(true);
        await alice.start();
      }
      await network.mine(20);
      await expect(finalizeWithdrawal(added)).resolves.toBe(false);
      await expect(network.isExecuted(added)).resolves.toBe(!isLate);

      if (isLate) {
        await network.passTime(HOUR_S);
        await expect(network.settle(added)).resolves.toBe(true);
        await expect(alice.getActions()).resolves.toEqual([]);
        const credits = { app: getReservation(added) };
        await expect(network.getBalances()).resolves.toEqual({ earned: { sponsor: amount }, credits, reserved: 0n });
      } else {
        await mineUntilSettled(added);
        const { fee, payment, credit } = await network.getShares(added);
        await expect(network.getBalances()).resolves.toEqual({
          earned: { sponsor: amount, alice: payment, protocol: fee },
          credits: { app: credit },
          reserved: 0n,
        });
      }
    });
  });
});
