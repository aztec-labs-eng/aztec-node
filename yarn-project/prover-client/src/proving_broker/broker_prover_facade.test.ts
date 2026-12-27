import { RECURSIVE_PROOF_LENGTH } from '@aztec-labs/constants';
import { EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { type PromiseWithResolvers, promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { withTimeout } from '@aztec-labs/foundation/timer';
import { ProvingError } from '@aztec-labs/stdlib/errors';
import {
  type ProvingJobStatus,
  SPARE_CAPACITY_SLOT,
  makePublicInputsAndRecursiveProof,
} from '@aztec-labs/stdlib/interfaces/server';
import type { InboxParityPrivateInputs } from '@aztec-labs/stdlib/parity';
import { makeRecursiveProof } from '@aztec-labs/stdlib/proofs';
import { makeInboxParityPrivateInputs, makeParityPublicInputs } from '@aztec-labs/stdlib/testing';
import { VerificationKeyData } from '@aztec-labs/stdlib/vks';
import { jest } from '@jest/globals';

import { MockProver, TestBroker } from '../test/mock_prover.js';
import { BrokerCircuitProverFacade } from './broker_prover_facade.js';
import { InlineProofStore } from './proof_store/index.js';

type InboxParityProof = Awaited<ReturnType<MockProver['getInboxParityProof']>>;

describe('BrokerCircuitProverFacade', () => {
  let facade: BrokerCircuitProverFacade;
  let proofStore: InlineProofStore;
  let errorProofStore: InlineProofStore;
  let broker: TestBroker;
  let prover: MockProver;
  let agentPollInterval: number;

  beforeEach(async () => {
    proofStore = new InlineProofStore();
    errorProofStore = new InlineProofStore();
    prover = new MockProver();
    agentPollInterval = 100;
    broker = new TestBroker(2, prover, proofStore, agentPollInterval);
    facade = new BrokerCircuitProverFacade(broker, proofStore, errorProofStore);

    await broker.start();
    facade.start();
  });

  afterEach(async () => {
    await broker.stop();
    await facade.stop();
    jest.restoreAllMocks();
  });

  it('sends jobs to the broker', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const controller = new AbortController();

    jest.spyOn(broker, 'enqueueProvingJob');
    jest.spyOn(prover, 'getInboxParityProof');
    jest.spyOn(errorProofStore, 'saveProofInput');

    await expect(facade.getInboxParityProof(inputs, controller.signal, EpochNumber(42))).resolves.toBeDefined();

    expect(broker.enqueueProvingJob).toHaveBeenCalled();
    expect(prover.getInboxParityProof).toHaveBeenCalledWith(inputs, expect.anything(), EpochNumber(42));
    expect(errorProofStore.saveProofInput).not.toHaveBeenCalled();
  });

  it('does not retain the inputs URI for in-flight jobs when no failed-proof store is configured', async () => {
    // With no failed-proof store there is no consumer for the retained inputs URI (only
    // `backupFailedProofInputs` reads it). With the default InlineProofStore that URI embeds the full
    // circuit inputs, so the facade must not pin it in memory for the in-flight window.
    // Stop the shared facade so it doesn't drain this job's completion notification from the broker,
    // which would otherwise force this facade onto the slow full-snapshot sync path.
    await facade.stop();
    const facadeNoFailedStore = new BrokerCircuitProverFacade(broker, proofStore);
    facadeNoFailedStore.start();
    try {
      const inputs = makeInboxParityPrivateInputs();
      const controller = new AbortController();

      const resultPromise = promiseWithResolvers<InboxParityProof>();
      const enqueueSpy = jest.spyOn(broker, 'enqueueProvingJob');
      jest.spyOn(prover, 'getInboxParityProof').mockReturnValue(resultPromise.promise);

      const proofPromise = facadeNoFailedStore.getInboxParityProof(inputs, controller.signal, EpochNumber(42));

      // Wait until the job has been sent to the broker — past the point where the URI would be retained.
      await retryFastUntil(() => enqueueSpy.mock.calls.length > 0, 'job to be enqueued');

      // The broker still receives the inputs URI...
      const enqueued = enqueueSpy.mock.calls[0][0] as { inputsUri?: string };
      expect(enqueued.inputsUri).toBeTruthy();

      // ...but the facade does not hold onto it for the in-flight job.
      const jobs = facadeNoFailedStore['jobs'];
      expect(jobs.size).toBe(1);
      expect([...jobs.values()][0].inputsUri).toBeUndefined();

      // The job still completes normally.
      const result = makePublicInputsAndRecursiveProof(
        makeParityPublicInputs(),
        makeRecursiveProof(RECURSIVE_PROOF_LENGTH),
        VerificationKeyData.makeFakeHonk(),
      );
      resultPromise.resolve(result);
      await expect(proofPromise).resolves.toEqual(result);
    } finally {
      await facadeNoFailedStore.stop();
    }
  });

  it('handles multiple calls for the same job', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const controller = new AbortController();
    const promises: Promise<unknown>[] = [];

    const resultPromise = promiseWithResolvers<InboxParityProof>();
    jest.spyOn(broker, 'enqueueProvingJob');
    jest.spyOn(prover, 'getInboxParityProof').mockReturnValue(resultPromise.promise);

    // send N identical proof requests
    const CALLS = 50;
    for (let i = 0; i < CALLS; i++) {
      promises.push(facade.getInboxParityProof(inputs, controller.signal, EpochNumber(42)));
    }

    // now we have 50 promises all waiting on the same result
    // resolve the proof
    const result = makePublicInputsAndRecursiveProof(
      makeParityPublicInputs(),
      makeRecursiveProof(RECURSIVE_PROOF_LENGTH),
      VerificationKeyData.makeFakeHonk(),
    );
    resultPromise.resolve(result);

    await Promise.all(promises);

    // the broker will only have been told about one of the calls
    expect(broker.enqueueProvingJob).toHaveBeenCalledTimes(1);

    expect(prover.getInboxParityProof).toHaveBeenCalledWith(inputs, expect.anything(), EpochNumber(42));

    // enqueue another N requests for the same jobs
    for (let i = 0; i < CALLS; i++) {
      promises.push(facade.getInboxParityProof(inputs, controller.signal, EpochNumber(42)));
    }

    await Promise.all(promises);

    // the broker will have received one new request
    expect(broker.enqueueProvingJob).toHaveBeenCalledTimes(2);
    // but no new jobs where created
    expect(prover.getInboxParityProof).toHaveBeenCalledTimes(1);

    // and all requests will have been resolved with the same result
    for (const promise of promises) {
      await expect(promise).resolves.toEqual(result);
    }
  });

  it('sends a job to the broker once, under the slot of its first request', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const sentSlots: (SlotNumber | undefined)[] = [];
    const enqueue = broker.enqueueProvingJob.bind(broker);
    jest.spyOn(broker, 'enqueueProvingJob').mockImplementation(job => {
      sentSlots.push(job.prioritySlot);
      return enqueue(job);
    });
    const proof = promiseWithResolvers<InboxParityProof>();
    jest.spyOn(prover, 'getInboxParityProof').mockReturnValue(proof.promise);
    const request = (slot: SlotNumber) => facade.getInboxParityProof(inputs, undefined, EpochNumber(42), slot);

    const requests = [request(SlotNumber(6)), request(SlotNumber(5))];
    await retryFastUntil(() => sentSlots.length >= 1, 'the job reaches the broker');
    requests.push(request(SlotNumber(4)));

    const result = makePublicInputsAndRecursiveProof(
      makeParityPublicInputs(),
      makeRecursiveProof(RECURSIVE_PROOF_LENGTH),
      VerificationKeyData.makeFakeHonk(),
    );
    proof.resolve(result);

    // Every caller has its proof by now, so a request that was going to reach the broker has done so.
    expect(await Promise.all(requests)).toEqual([result, result, result]);
    expect(sentSlots).toEqual([SlotNumber(6)]);
  });

  it('asks the broker again for a job that waits for spare capacity once a proof cannot wait for it', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const sentSlots: (SlotNumber | undefined)[] = [];
    const enqueue = broker.enqueueProvingJob.bind(broker);
    jest.spyOn(broker, 'enqueueProvingJob').mockImplementation(job => {
      sentSlots.push(job.prioritySlot);
      return enqueue(job);
    });
    const proof = promiseWithResolvers<InboxParityProof>();
    jest.spyOn(prover, 'getInboxParityProof').mockReturnValue(proof.promise);
    const request = (slot: SlotNumber) => facade.getInboxParityProof(inputs, undefined, EpochNumber(42), slot);

    const requests = [request(SPARE_CAPACITY_SLOT)];
    await retryFastUntil(() => sentSlots.length >= 1, 'the job reaches the broker');
    requests.push(request(SlotNumber(6)), request(SlotNumber(5)), request(SPARE_CAPACITY_SLOT));
    const result = makePublicInputsAndRecursiveProof(
      makeParityPublicInputs(),
      makeRecursiveProof(RECURSIVE_PROOF_LENGTH),
      VerificationKeyData.makeFakeHonk(),
    );
    proof.resolve(result);

    expect(await Promise.all(requests)).toEqual([result, result, result, result]);
    expect(sentSlots).toEqual([SPARE_CAPACITY_SLOT, SlotNumber(6)]);
  });

  it('gives a proof to who needs it even if the request with spare capacity does not reach the broker', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const failure = promiseWithResolvers<never>();
    jest.spyOn(broker, 'enqueueProvingJob').mockReturnValueOnce(failure.promise);
    const request = (slot: SlotNumber) => facade.getInboxParityProof(inputs, undefined, EpochNumber(42), slot);
    const requests = [request(SPARE_CAPACITY_SLOT)];
    await retryFastUntil(() => jest.mocked(broker.enqueueProvingJob).mock.calls.length === 1, 'the first request');
    requests.push(request(SlotNumber(6)));
    failure.reject(new Error('No broker'));
    await expect(requests[1]).resolves.toBeDefined();
  }, 20_000);

  it('tries again to raise a job that waits for spare capacity', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const sentSlots: (SlotNumber | undefined)[] = [];
    let isBroken = false;
    const enqueue = broker.enqueueProvingJob.bind(broker);
    jest.spyOn(broker, 'enqueueProvingJob').mockImplementation(job => {
      if (isBroken) {
        isBroken = false;
        return Promise.reject(new Error('No broker'));
      }
      sentSlots.push(job.prioritySlot);
      return enqueue(job);
    });
    const proof = promiseWithResolvers<InboxParityProof>();
    jest.spyOn(prover, 'getInboxParityProof').mockReturnValue(proof.promise);
    const request = (slot: SlotNumber) => facade.getInboxParityProof(inputs, undefined, EpochNumber(42), slot);
    const requests = [request(SPARE_CAPACITY_SLOT)];
    await retryFastUntil(() => sentSlots.length === 1, 'the job reaches the broker');
    isBroken = true;
    requests.push(request(SlotNumber(6)));
    await retryFastUntil(() => sentSlots.length === 2, 'the job is raised');
    expect(sentSlots).toEqual([SPARE_CAPACITY_SLOT, SlotNumber(6)]);
    proof.resolve(await new MockProver().getInboxParityProof(inputs));
    await Promise.all(requests);
  }, 20_000);

  describe('while the broker does not take the priority of a job that waits for spare capacity', () => {
    const MANDATORY_SLOT = SlotNumber(6);
    let isBroken: boolean;
    let failures: number;
    let sentSlots: (SlotNumber | undefined)[];
    let proof: PromiseWithResolvers<InboxParityProof>;
    let inputs: InboxParityPrivateInputs;
    let results: Promise<InboxParityProof>[];

    const request = (slot: SlotNumber, signal?: AbortSignal) => {
      results.push(facade.getInboxParityProof(inputs, signal, EpochNumber(42), slot));
    };

    beforeEach(async () => {
      inputs = makeInboxParityPrivateInputs();
      [isBroken, failures, sentSlots, results] = [false, 0, [], []];
      const enqueue = broker.enqueueProvingJob.bind(broker);
      jest.spyOn(broker, 'enqueueProvingJob').mockImplementation(job => {
        if (isBroken) {
          failures++;
          return Promise.reject(new Error('No broker'));
        }
        sentSlots.push(job.prioritySlot);
        return enqueue(job);
      });
      proof = promiseWithResolvers<InboxParityProof>();
      jest.spyOn(prover, 'getInboxParityProof').mockReturnValue(proof.promise);
      request(SPARE_CAPACITY_SLOT);
      await retryFastUntil(() => sentSlots.length === 1, 'the job reaches the broker');
      isBroken = true;
    });

    afterEach(async () => {
      proof.resolve(await new MockProver().getInboxParityProof(inputs));
      await Promise.all(results);
    });

    it('keeps trying as long as a proof needs it', async () => {
      request(MANDATORY_SLOT);
      await retryFastUntil(() => failures === 5, 'some failures', 30);
      isBroken = false;
      await retryFastUntil(() => sentSlots.length === 2, 'the job is raised', 30);
      expect(sentSlots).toEqual([SPARE_CAPACITY_SLOT, MANDATORY_SLOT]);
    }, 70_000);

    it('gives the result to the proof that needs it if there is spare capacity before', async () => {
      request(MANDATORY_SLOT);
      await retryFastUntil(() => failures === 1, 'a failure');
      proof.resolve(await new MockProver().getInboxParityProof(inputs));
      await expect(withTimeout(results[1], 5_000)).resolves.toBeDefined();
    }, 20_000);

    it('stops once nobody needs it, and starts again for the next one that does', async () => {
      const controller = new AbortController();
      request(MANDATORY_SLOT, controller.signal);
      await retryFastUntil(() => failures === 1, 'a failure');
      controller.abort();
      await sleep(2_500);
      expect(failures).toEqual(1);

      isBroken = false;
      request(MANDATORY_SLOT);
      await retryFastUntil(() => sentSlots.length === 2, 'the job is raised');
      expect(sentSlots).toEqual([SPARE_CAPACITY_SLOT, MANDATORY_SLOT]);
    }, 20_000);
  });

  it('forgets the jobs that waited for spare capacity until the broker dropped them', async () => {
    const inputs = makeInboxParityPrivateInputs();
    jest.spyOn(broker, 'enqueueProvingJob').mockResolvedValue({ status: 'not-found' });
    const result = facade.getInboxParityProof(inputs, undefined, EpochNumber(42), SPARE_CAPACITY_SLOT);
    const failure = expect(result).rejects.toThrow('dropped');
    await retryFastUntil(() => jest.mocked(broker.enqueueProvingJob).mock.calls.length === 1, 'the job to be sent');
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    await failure;
  }, 20_000);

  it('handles proof errors', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const controller = new AbortController();
    const promises: Promise<unknown>[] = [];

    const resultPromise = promiseWithResolvers<InboxParityProof>();
    jest.spyOn(broker, 'enqueueProvingJob');
    const getInboxParityProofSpy = jest.spyOn(prover, 'getInboxParityProof').mockReturnValue(resultPromise.promise);
    jest.spyOn(errorProofStore, 'saveProofInput');

    // send N identical proof requests
    const CALLS = 50;
    for (let i = 0; i < CALLS; i++) {
      // wrap the error in a resolved promises so that we don't have unhandled rejections
      promises.push(facade.getInboxParityProof(inputs, controller.signal, EpochNumber(42)).catch(err => ({ err })));
    }

    await retryFastUntil(() => getInboxParityProofSpy.mock.calls.length > 0, 'prover to be called');

    // A permanent failure, so the broker rejects the job on its first attempt instead of retrying it.
    resultPromise.reject(new ProvingError('TEST ERROR', undefined, false));

    await Promise.all(promises);

    // the broker should only have been called once
    expect(broker.enqueueProvingJob).toHaveBeenCalledTimes(1);

    expect(prover.getInboxParityProof).toHaveBeenCalledWith(inputs, expect.anything(), EpochNumber(42));

    // enqueue another N requests for the same jobs
    for (let i = 0; i < CALLS; i++) {
      promises.push(facade.getInboxParityProof(inputs, controller.signal, EpochNumber(42)).catch(err => ({ err })));
    }

    // and all 2 * N requests will have been resolved with the same result
    for (const promise of promises) {
      await expect(promise).resolves.toEqual({ err: new Error('TEST ERROR') });
    }

    // the broker will have received one new request
    expect(broker.enqueueProvingJob).toHaveBeenCalledTimes(2);
    // but no new jobs where created
    expect(prover.getInboxParityProof).toHaveBeenCalledTimes(1);
    // and the proof input will have been backed up
    expect(errorProofStore.saveProofInput).toHaveBeenCalled();
  });

  it('handles aborts', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const controller = new AbortController();

    const resultPromise = promiseWithResolvers<InboxParityProof>();
    jest.spyOn(broker, 'enqueueProvingJob');
    const getInboxParityProofSpy = jest.spyOn(prover, 'getInboxParityProof').mockReturnValue(resultPromise.promise);
    jest.spyOn(errorProofStore, 'saveProofInput');

    const promise = facade.getInboxParityProof(inputs, controller.signal, EpochNumber(42)).catch(err => ({ err }));

    await retryFastUntil(() => getInboxParityProofSpy.mock.calls.length > 0, 'prover to be called');

    controller.abort();

    await expect(promise).resolves.toEqual({ err: new Error('Aborted') });
    expect(errorProofStore.saveProofInput).not.toHaveBeenCalled();
  });

  it('rejects jobs when the facade is stopped', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const controller = new AbortController();

    const resultPromise = promiseWithResolvers<InboxParityProof>();
    jest.spyOn(broker, 'enqueueProvingJob');
    jest.spyOn(prover, 'getInboxParityProof').mockReturnValue(resultPromise.promise);

    const promise = facade.getInboxParityProof(inputs, controller.signal, EpochNumber(42)).catch(err => ({ err }));

    await facade.stop();

    await expect(promise).resolves.toEqual({ err: new Error('Broker facade stopped') });
  });

  // Regression test for #13166
  it('handles stopping while sending a proof to the broker', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const controller = new AbortController();

    // make sure the job hangs on waiting for the broker
    const enqueueJobPromise = promiseWithResolvers<ProvingJobStatus>();
    const enqueueProvingJobSpy = jest.spyOn(broker, 'enqueueProvingJob').mockReturnValue(enqueueJobPromise.promise);
    const promise = facade.getInboxParityProof(inputs, controller.signal, EpochNumber(42));

    // now stop the facade after giving it time, which will trigger a rejection
    await retryFastUntil(() => enqueueProvingJobSpy.mock.calls.length > 0, 'broker to be called');
    await facade.stop();

    // and expect we don't blow up the entire node process
    enqueueJobPromise.resolve({ status: 'in-queue' });
    await expect(promise).rejects.toThrow('Broker facade stopped');
  });

  it('retrieves an already-settled job immediately without waiting for the next poll', async () => {
    const inputs = makeInboxParityPrivateInputs();
    const firstResult = await facade.getInboxParityProof(inputs, undefined, EpochNumber(42));

    // A facade with a very long poll interval must still return an already-fulfilled job immediately.
    const getCompletedJobsSpy = jest.spyOn(broker, 'getCompletedJobs');
    const callsBefore = getCompletedJobsSpy.mock.calls.length;
    const slowPollFacade = new BrokerCircuitProverFacade(broker, proofStore, undefined, 30_000);
    slowPollFacade.start();
    try {
      // Wait for the initial poll on start() to finish so the loop is sleeping on the 30s interval.
      await retryFastUntil(
        () => getCompletedJobsSpy.mock.calls.length > callsBefore,
        'initial facade poll to complete',
      );

      const secondResult = await withTimeout(
        slowPollFacade.getInboxParityProof(inputs, undefined, EpochNumber(42)),
        1_000,
        'already-settled job should be retrieved immediately',
      );
      expect(secondResult).toEqual(firstResult);
    } finally {
      await slowPollFacade.stop();
    }
  });
});
