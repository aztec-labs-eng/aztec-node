import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type PromiseWithResolvers, promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import {
  type ExecutionPayload,
  type RelayDeployment,
  RelayFlag,
  RelayPayloadType,
  type RelayTerms,
  computeMaxTotalGasLimit,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';
import { setImmediate } from 'timers/promises';

import type { ArgsHandler, ArgsLookup, FoundArgs } from './args-handler.js';
import { ArgsLookups } from './args-lookups.js';
import { RelayCallAssembler } from './call-assembler.js';
import { EarlyLookups } from './early-lookups.js';
import { CanonicalL1State } from './l1-state.js';
import { MessageWitnessFinder } from './message-witnesses.js';
import { ProjectedWitnessFinder } from './projected-witnesses.js';
import { RelayRejectedError, type RelayRejection } from './rejection.js';
import type { RelayCandidate } from './request.js';
import { FakeL1 } from './test/fake_l1.js';
import { TestL2Chain } from './test/l2_chain.js';
import { makeExecutionPolicy } from './test/policy.js';
import { TestProverJobs } from './test/prover_jobs.js';
import { makeExecutionPayload, makeOxidePayload, makeOxideWithdrawal } from './test/requests.js';
import { WorkQueue } from './work-queue.js';
import { resolveRelayWorkerConfig } from './worker-config.js';

const SLOT_S = 12;
const START = 1_800_000_000;

describe('EarlyLookups', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 31337,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(0xa0),
  };
  /** Its lookups can start as soon as the checkpoints are on L1, shortly before the proof lands, or never. */
  const [ON_L1, PUBLISHING, NEVER] = [
    RelayPayloadType.OXIDE_WITHDRAWAL,
    RelayPayloadType.PLAIN_HTTP,
    RelayPayloadType.L1_RESOLVER,
  ];

  let dateProvider: ManualDateProvider;
  let l1: FakeL1;
  let roots: Fr[];
  let chain: TestL2Chain;
  let jobs: TestProverJobs;
  let queue: WorkQueue;
  let candidates: Map<string, RelayCandidate>;
  let assembler: RelayCallAssembler;
  let lookups: ArgsLookups;
  let received: ArgsLookup[];
  let respond: () => Promise<FoundArgs>;
  let minTip: bigint;
  let refused: EthAddress[];
  let early: EarlyLookups;
  let createEarly: (hasProofBundles: boolean) => EarlyLookups;

  const getL1State = () => CanonicalL1State.latest(l1.client, l1.contracts, SLOT_S);

  beforeEach(async () => {
    dateProvider = new ManualDateProvider();
    dateProvider.setTime(START * 1000);
    l1 = new FakeL1(deployment, BigInt(START));
    roots = times(32, () => Fr.ZERO);
    chain = new TestL2Chain({ getRoots: () => Promise.resolve(roots) });
    jobs = new TestProverJobs(chain);
    queue = new WorkQueue(resolveRelayWorkerConfig(), makeExecutionPolicy());
    candidates = new Map();
    received = [];
    respond = () => Promise.resolve({ args: Buffer.from([1]) });
    minTip = 0n;
    refused = [];
    const handler: ArgsHandler = {
      lookUp: lookup => {
        received.push(lookup);
        return respond();
      },
    };
    lookups = new ArgsLookups(
      {
        [ON_L1]: { ...handler, earlyTiming: 'on-l1' },
        [PUBLISHING]: { ...handler, earlyTiming: 'publishing' },
        [NEVER]: handler,
      },
      makeExecutionPolicy(),
      dateProvider,
      { hasEarlyLookups: true },
    );
    assembler = new RelayCallAssembler(chain, EthAddress.random(), {
      ...deployment,
      rollupAddress: l1.contracts.rollup,
    });
    const rejection: RelayRejection = { code: 'unprofitable', retry: 'new-state', message: 'The tip is too low' };
    createEarly = hasProofBundles =>
      new EarlyLookups({
        tracker: { requests: { getExecutable: id => Promise.resolve(candidates.get(id.toString())) } },
        provingJobs: jobs,
        worker: {
          getWaitingForProof: () => queue.getWaitingForProof(getL2View()),
        },
        assembler,
        witnessFinder: new ProjectedWitnessFinder(chain, new MessageWitnessFinder(chain)),
        lookups,
        sender: {
          checkPayment: ({ netRelayTip }) =>
            Promise.resolve(
              netRelayTip < minTip ? { status: 'rejected', rejection } : { status: 'ok', value: undefined },
            ),
        },
        blockSource: chain,
        hasProofBundles,
        isRefused: target => refused.some(address => address.equals(target)),
        getL1State,
        dateProvider,
        // The tests say when to look for work.
        pollIntervalMs: 3_600_000,
      });
    early = createEarly(false);
    await early.start();
  });

  afterEach(async () => {
    await early.stop();
  });

  const getProven = () => BlockNumber(chain.provenBlock);
  const getL2View = () => ({
    nowMs: dateProvider.now(),
    provenBlock: getProven(),
    checkpointedBlock: BlockNumber(chain.length),
  });

  /** Message hashes have 248 bits. */
  const randomMessage = () => sha256ToField([Fr.random()]);

  /** Adds a request that needs a message of its own transaction, and that the worker has seen. */
  const addRequest = (
    payloadType: number = ON_L1,
    terms: Partial<RelayTerms> = {},
    overrides: Partial<ExecutionPayload> = {},
  ): RelayCandidate => {
    const hash = randomMessage();
    const flags = RelayFlag.WITNESSES | RelayFlag.RESOLVED_ARGS;
    const url = 'https://app.test/';
    const payload = {
      ...(payloadType === Number(ON_L1)
        ? makeOxidePayload(makeOxideWithdrawal(), hash, url)
        : makeExecutionPayload(64)),
      payloadType,
      flags,
      messages: [{ hash }],
      handlerData: Buffer.from(payloadType === Number(NEVER) ? EthAddress.random().toBuffer() : url),
      ...overrides,
    };
    const maxArgsLen = 4096;
    const params = { maxArgsLen, fixedArgsLength: payload.fixedArgs.length, flags, messageCount: 1 };
    const candidate = chain.addRequest(
      deployment,
      payload,
      {
        maxArgsLen,
        maxTotalGasLimit: computeMaxTotalGasLimit(params, 100_000),
        deadline: BigInt(START + 3600),
        ...terms,
      },
      [hash],
    );
    put(candidate);
    return candidate;
  };

  const put = (candidate: RelayCandidate) => {
    const { request } = candidate;
    candidates.set(request.id.toString(), candidate);
    queue.put({ ...request, anchorTimestamp: BigInt(START) });
    const { blockNumber } = request.inclusion;
    const item = queue.getReady(getL2View()).find(({ id }) => id.equals(request.id))!;
    queue.waitForProof(item, blockNumber);
  };

  /** Lets it act, and waits for the lookups that can end. */
  const act = async () => {
    await early.sync();
    await setImmediate();
  };

  const passBlock = async () => {
    l1.mine();
    dateProvider.advanceTime(SLOT_S);
    await act();
  };

  /** Puts the root of a proof of the first blocks on L1. */
  const land = (blocks: number) => {
    roots[blocks - 1] = chain.getRootAt(blocks);
    l1.outboxRoot = roots[blocks - 1].toString();
    chain.provenBlock = Math.max(chain.provenBlock, blocks);
    l1.mine();
  };

  /** Returns the arguments that the worker finds without a lookup, once there is a proof on L1. */
  const getArgs = async (candidate: RelayCandidate): Promise<Buffer | undefined> => {
    const state = await getL1State();
    const prepared = await assembler.prepareLookup(candidate, state);
    if (prepared.status === 'rejected') {
      throw new Error(prepared.rejection.message);
    }
    const args = await lookups.getArgs(candidate.request.id, prepared.value.inputs, state);
    return args.status === 'ok' ? args.value?.args : undefined;
  };

  it('has the arguments of a request when its proof lands, and the worker cannot use them before', async () => {
    const candidate = addRequest();
    chain.addTx([randomMessage()]);
    jobs.prove(2);
    await act();
    expect(received).toHaveLength(1);
    expect(received[0].early?.proof.toCheckpoint).toBe(2);
    await expect(getArgs(candidate)).rejects.toThrow(/proven/i);
    land(2);
    expect(await getArgs(candidate)).toEqual(Buffer.from([1]));
    expect(received).toHaveLength(1);
  });

  it.each([1, 3])('is of no use if a proof of %s checkpoints lands first', async blocks => {
    const candidate = addRequest();
    times(2, () => chain.addTx([randomMessage()]));
    jobs.prove(2);
    await act();
    expect(received).toHaveLength(1);
    land(blocks);
    expect(await getArgs(candidate)).toBeUndefined();
  });

  it('does nothing without jobs, not even read L1', async () => {
    addRequest();
    const { requestCount } = l1;
    await act();
    expect(l1.requestCount).toBe(requestCount);
    expect(received).toEqual([]);
  });

  it('starts with the jobs that ran before it, also after a restart', async () => {
    addRequest();
    await early.stop();
    jobs.prove(1);
    await early.start();
    await act();
    expect(received).toHaveLength(1);
  });

  it('waits until the proof is ready for arguments that get old soon', async () => {
    const candidate = addRequest(PUBLISHING);
    const job = jobs.prove(1);
    await act();
    expect(received).toEqual([]);
    jobs.update(job, 'publishing-proof');
    await act();
    expect(received).toHaveLength(1);
    jobs.end(job);
    land(1);
    expect(await getArgs(candidate)).toEqual(Buffer.from([1]));
  });

  it('never asks for what needs the root on L1, nor for a request without arguments to look up', async () => {
    addRequest(NEVER);
    addRequest(ON_L1, {}, { flags: RelayFlag.WITNESSES });
    jobs.update(jobs.prove(2), 'publishing-proof');
    await act();
    expect(received).toEqual([]);
  });

  it('does not ask for a request that could not be executed after the proof', async () => {
    addRequest(ON_L1, { deadline: BigInt(START + 1) });
    addRequest(ON_L1, { maxTotalGasLimit: 100_000 });
    addRequest(ON_L1, { maxArgsLen: 100 });
    addRequest(ON_L1, {}, { handlerData: Buffer.alloc(0) });
    minTip = 201n;
    addRequest(ON_L1, { relayTip: 200n });
    const good = addRequest(ON_L1, { relayTip: 201n });
    jobs.prove(6);
    await act();
    expect(received.map(({ request }) => request.id)).toEqual([good.request.id]);
  });

  it('keeps what it found if another job proves the same, and asks again if the proof is another', async () => {
    const candidate = addRequest();
    chain.addTx([randomMessage()]);
    const first = jobs.prove(2);
    await act();
    jobs.end(first, 'failed');
    const second = jobs.prove(2);
    await act();
    expect(received).toHaveLength(1);

    jobs.end(second, 'cancelled');
    jobs.prove(1);
    await act();
    expect(received).toHaveLength(2);
    land(1);
    expect(await getArgs(candidate)).toEqual(Buffer.from([1]));
  });

  it('drops a lookup for a job that is replaced after a reorg with the same range', async () => {
    const answers: PromiseWithResolvers<FoundArgs>[] = [];
    respond = () => {
      answers.push(promiseWithResolvers<FoundArgs>());
      return answers.at(-1)!.promise;
    };
    const candidate = addRequest();
    const { data } = chain.addTx([randomMessage()]);
    const old = jobs.prove(2);
    await act();

    chain.prune(1);
    chain.addTx([randomMessage()], data.txHash);
    jobs.end(old, 'cancelled');
    jobs.prove(2, {}, old);
    await act();
    expect(received).toHaveLength(2);
    expect(received[0].signal.aborted).toBe(true);
    answers[0].resolve({ args: Buffer.from([1]) });
    answers[1].resolve({ args: Buffer.from([2]) });
    await setImmediate();
    land(2);
    expect(await getArgs(candidate)).toEqual(Buffer.from([2]));
  });

  it('is of no use if the request moves to another block after the lookup', async () => {
    const candidate = addRequest();
    jobs.prove(1);
    await act();
    chain.reincludeTx(candidate.request.txHash);
    const { inclusion } = candidate.request;
    const moved = { ...inclusion, blockHash: chain.getTx(inclusion.blockNumber).l2BlockHash.toString() };
    land(1);
    expect(await getArgs({ ...candidate, request: { ...candidate.request, inclusion: moved } })).toBeUndefined();
  });

  it('leaves most of the attempts of a request for after the proof, whatever its server does', async () => {
    addRequest();
    respond = () => Promise.reject(new RelayRejectedError('lookup-failed', 'after-error', 'down'));
    jobs.prove(1);
    await act();
    expect(received).toHaveLength(1);
    await act();
    expect(received).toHaveLength(1);
    for (let i = 0; i < 10; i++) {
      await passBlock();
      jobs.prove(1, { endArchiveRoot: Fr.random() });
    }
    expect(received).toHaveLength(2);
  });

  it('does what the server says, even if the proofs change before it answers', async () => {
    const answers: PromiseWithResolvers<FoundArgs>[] = [];
    respond = () => {
      answers.push(promiseWithResolvers<FoundArgs>());
      return answers.at(-1)!.promise;
    };
    addRequest();
    const job = jobs.prove(1);
    await act();
    jobs.update(job, 'publishing-proof');
    await act();
    const details = { retryAfterMs: 60_000 };
    answers[0].reject(new RelayRejectedError('lookup-failed', 'after-error', 'Later', details));
    await setImmediate();
    for (let i = 0; i < 4; i++) {
      jobs.update(job, i % 2 ? 'publishing-proof' : 'awaiting-root');
      await passBlock();
      expect(received).toHaveLength(1);
    }
    await passBlock();
    expect(received).toHaveLength(2);
  });

  it('does not ask again if the server says never, even if the proofs change before it answers', async () => {
    const answer = promiseWithResolvers<FoundArgs>();
    respond = () => answer.promise;
    addRequest();
    const job = jobs.prove(1);
    await act();
    jobs.update(job, 'publishing-proof');
    await act();
    answer.reject(new RelayRejectedError('lookup-failed', 'never', 'No'));
    await setImmediate();
    await passBlock();
    await passBlock();
    expect(received).toHaveLength(1);
  });

  it('comes back soon if there were too many lookups, which are not counted', async () => {
    addRequest();
    const details = { retryAfterMs: 2000, isBusy: true };
    respond = () => Promise.reject(new RelayRejectedError('lookup-failed', 'after-error', 'busy', details));
    jobs.prove(1);
    await act();
    for (let i = 0; i < 4; i++) {
      dateProvider.advanceTime(1);
      await act();
      expect(received).toHaveLength(i + 1);
      dateProvider.advanceTime(1);
      await act();
    }
  });

  it('limits what it does on each L1 block, and gives all the requests a turn', async () => {
    const expensive = times(31, () => addRequest(ON_L1, { relayTip: 1000n }));
    const cheap = addRequest(ON_L1, { relayTip: 1n });
    respond = () => Promise.reject(new RelayRejectedError('lookup-failed', 'after-error', 'down'));
    jobs.prove(32);
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const before = received.length;
      await passBlock();
      await act();
      expect(received.length - before).toBeLessThanOrEqual(16);
      received.forEach(({ request }) => seen.add(request.id.toString()));
    }
    expect(seen).toContain(cheap.request.id.toString());
    expect(seen.size).toBe(expensive.length + 1);
  });

  it('looks at a job as soon as it changes, without waiting for a poll', async () => {
    addRequest(PUBLISHING);
    const job = jobs.prove(1);
    await setImmediate();
    expect(received).toEqual([]);
    jobs.update(job, 'publishing-proof');
    await setImmediate();
    expect(received).toHaveLength(1);
  });

  it('does not ask for a target that the operator refuses', async () => {
    const candidate = addRequest();
    refused.push(candidate.payload.target);
    jobs.update(jobs.prove(1), 'publishing-proof');
    await act();
    expect(received).toEqual([]);
  });

  describe('if requests can go in the same block as the proof', () => {
    beforeEach(async () => {
      await early.stop();
      early = createEarly(true);
      await early.start();
    });

    it('asks for what gets old soon while the last part of the proof is made, and once more when it is ready', async () => {
      const candidate = addRequest(PUBLISHING);
      const job = jobs.prove(1, { status: 'awaiting-checkpoints' });
      await act();
      expect(received).toEqual([]);
      jobs.update(job, 'awaiting-root');
      await act();
      expect(received).toHaveLength(1);

      // Answers of servers are good for a minute.
      for (let i = 0; i < 10; i++) {
        await passBlock();
      }
      expect(received).toHaveLength(1);
      respond = () => Promise.resolve({ args: Buffer.from([2]) });
      jobs.update(job, 'publishing-proof');
      await act();
      expect(received).toHaveLength(2);
      land(1);
      expect(await getArgs(candidate)).toEqual(Buffer.from([2]));

      for (let i = 0; i < 10; i++) {
        await passBlock();
      }
      expect(received).toHaveLength(2);
    });

    it('does not ask again when the proof is ready if what it found is still good', async () => {
      const candidate = addRequest(PUBLISHING);
      const job = jobs.prove(1);
      await act();
      jobs.update(job, 'publishing-proof');
      await act();
      expect(received).toHaveLength(1);
      land(1);
      expect(await getArgs(candidate)).toEqual(Buffer.from([1]));
    });

    it('waits until all the checkpoints of the proof are on L1', async () => {
      addRequest(PUBLISHING);
      chain.addTx([randomMessage()]);
      chain.checkpointedBlock = 1;
      jobs.prove(2);
      await act();
      expect(received).toEqual([]);
      chain.checkpointedBlock = 2;
      await passBlock();
      expect(received).toHaveLength(1);
    });

    it('loads the checkpoints of requests that need no lookup, once, and asks nobody for them', async () => {
      addRequest(NEVER, {}, { flags: RelayFlag.WITNESSES });
      addRequest(NEVER, {}, { flags: RelayFlag.WITNESSES });
      chain.addTx([randomMessage()]);
      const job = jobs.prove(3);
      await act();
      expect(chain.loadedBlockCount).toBe(2);
      jobs.update(job, 'publishing-proof');
      jobs.prove(2);
      await act();
      expect(chain.loadedBlockCount).toBe(2);
      expect(received).toEqual([]);
    });

    it('starts the lookup of a late request while it loads checkpoints', async () => {
      const gate = promiseWithResolvers<void>();
      const getBlocks = chain.getBlocks.bind(chain);
      addRequest(NEVER, { relayTip: 1000n }, { flags: RelayFlag.WITNESSES });
      chain.getBlocks = async query => {
        if (Number(query.from) === 1) {
          await gate.promise;
        }
        return getBlocks(query);
      };
      jobs.prove(1);
      await act();
      addRequest(PUBLISHING);
      jobs.prove(2);
      await act();
      expect(received).toHaveLength(1);
      gate.resolve();
    });
  });

  it('goes on after L1 fails', async () => {
    addRequest();
    jobs.prove(1);
    l1.isDown = true;
    await act();
    l1.isDown = false;
    await act();
    expect(received).toEqual([]);
    await passBlock();
    expect(received).toHaveLength(1);
  });

  it('stops its lookups when it stops', async () => {
    addRequest();
    respond = () => new Promise(() => {});
    jobs.prove(1);
    await act();
    await early.stop();
    expect(received[0].signal.aborted).toBe(true);
    expect(jobs.listenerCount).toBe(0);
  });
});
