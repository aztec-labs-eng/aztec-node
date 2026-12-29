import { CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type PromiseWithResolvers, promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { FixtureChain, readOxideFixtures } from '@aztec-labs/oxide-relay/test';
import { type LookupInputs, type RelayDeployment, RelayPayloadType } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';

import { AllowedHosts } from './allowed-hosts.js';
import type { ArgsHandlerLimits, ArgsLookup, FoundArgs } from './args-handler.js';
import { ArgsLookups, createArgsLookups } from './args-lookups.js';
import type { ExpectedProof } from './expected-proofs.js';
import { CanonicalL1State } from './l1-state.js';
import { DEFAULT_OXIDE_LOOKUP_CONFIG } from './oxide-config.js';
import { RelayRejectedError } from './rejection.js';
import { FakeL1 } from './test/fake_l1.js';
import { makeExecutionPayload, makeIncludedRequest } from './test/requests.js';

const TYPE = RelayPayloadType.PLAIN_HTTP;

describe('ArgsLookups', () => {
  const deployment: RelayDeployment = {
    l1ChainId: 31337,
    rollupVersion: 7,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.random(),
  };

  let state: CanonicalL1State;
  let dateProvider: ManualDateProvider;
  let lookups: ArgsLookups;
  let lookUp: (lookup: ArgsLookup) => Promise<FoundArgs>;
  let stopping: AbortController;

  beforeEach(async () => {
    const l1 = new FakeL1(deployment, 1_800_000_000n);
    state = await CanonicalL1State.latest(l1.client, l1.contracts, 12);
    dateProvider = new ManualDateProvider();
    lookUp = () => Promise.resolve({ args: Buffer.from([1]) });
    lookups = new ArgsLookups({ [TYPE]: { lookUp: lookup => lookUp(lookup) } }, dateProvider);
    stopping = new AbortController();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const makeInputs = (): LookupInputs => ({
    payload: { ...makeExecutionPayload(), payloadType: TYPE },
    context: {
      relayRequestId: Fr.random(),
      app: AztecAddress.fromNumberUnsafe(5),
      salt: Fr.random(),
      deadline: 1_800_000_000n,
      maxArgsLen: 1024,
      l1ChainId: 1n,
      rollup: EthAddress.random(),
      rollupVersion: 7,
      executor: EthAddress.random(),
      requestTx: {
        txHash: TxHash.random(),
        txIndexInBlock: 0,
        blockHash: BlockHash.random(),
        blockNumber: 3,
        checkpointNumber: 1,
        slot: 1n,
        epoch: 1n,
      },
    },
    messages: [],
  });

  const makeLookup = (inputs = makeInputs()): ArgsLookup => ({
    request: makeIncludedRequest(deployment),
    inputs,
    state,
    signal: stopping.signal,
  });

  const getArgs = async (id: Fr, inputs: LookupInputs) => {
    const result = await lookups.getArgs(id, inputs, state);
    return result.status === 'ok' ? result.value?.args : result.rejection;
  };

  it('only returns arguments for the inputs that they were asked with', async () => {
    const lookup = makeLookup();
    const { request, inputs } = lookup;
    await expect(lookups.run(lookup)).resolves.toMatchObject({ status: 'ok' });
    expect(await getArgs(request.id, copyInputs(inputs))).toEqual(Buffer.from([1]));

    const moved = copyInputs(inputs);
    moved.context.requestTx.blockHash = BlockHash.random();
    expect(await getArgs(request.id, moved)).toBeUndefined();
    const other = { ...inputs, payload: { ...inputs.payload, fixedArgs: Buffer.alloc(64, 7) } };
    expect(await getArgs(request.id, other)).toBeUndefined();
    expect(await getArgs(Fr.random(), inputs)).toBeUndefined();
  });

  it('forgets the arguments of a request when it asks for them again', async () => {
    const lookup = makeLookup();
    await lookups.run(lookup);
    lookUp = () => Promise.reject(new Error('down'));
    await expect(lookups.run(lookup)).resolves.toMatchObject({ status: 'rejected' });
    expect(await getArgs(lookup.request.id, lookup.inputs)).toBeUndefined();
  });

  it('does not blame L1 for a lookup that another one replaced, nor keeps its result', async () => {
    const first = makeLookup();
    const answers = times(2, () => promiseWithResolvers<FoundArgs>());
    const waiting = [...answers];
    lookUp = () => waiting.shift()!.promise;
    const firstResult = lookups.run(first);
    // It ends just when the other one starts.
    answers[0].resolve({ args: Buffer.from([1]) });
    const second = { ...first, inputs: makeInputs() };
    const secondResult = lookups.run(second);
    answers[1].resolve({ args: Buffer.from([2]) });
    await Promise.all([firstResult, secondResult]);
    expect(await getArgs(first.request.id, second.inputs)).toEqual(Buffer.from([2]));

    lookUp = () => new Promise(() => {});
    const replaced = lookups.run(first);
    void lookups.run(second);
    await expect(replaced).resolves.toMatchObject({ rejection: { code: 'lookup-failed' } });
  });

  it('gives up on a lookup that never ends, and frees its place', async () => {
    const timeout = new AbortController();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    lookUp = () => new Promise(() => {});
    const pending = times(32, () => lookups.run(makeLookup()));
    expect(lookups.isBusyFor(Fr.random(), TYPE)).toBe(true);
    timeout.abort();
    for (const result of await Promise.all(pending)) {
      expect(result).toMatchObject({ rejection: { code: 'lookup-failed', retry: 'after-error' } });
    }
    expect(lookups.isBusyFor(Fr.random(), TYPE)).toBe(false);
  });

  it('only returns arguments that are valid on the state of the call', async () => {
    const lookup = makeLookup();
    const { request, inputs } = lookup;
    let isValid = true;
    lookUp = () => Promise.resolve({ args: Buffer.from([1]), isValidOn: () => Promise.resolve(isValid) });
    await lookups.run(lookup);
    expect(await getArgs(request.id, inputs)).toEqual(Buffer.from([1]));
    isValid = false;
    expect(await getArgs(request.id, inputs)).toBeUndefined();
  });

  it('only fails the request whose arguments cannot be checked', async () => {
    const lookup = makeLookup();
    lookUp = () => Promise.resolve({ args: Buffer.from([1]), isValidOn: () => Promise.reject(new Error('down')) });
    await lookups.run(lookup);
    expect(await getArgs(lookup.request.id, lookup.inputs)).toMatchObject({ code: 'unavailable' });
  });

  describe('with early lookups', () => {
    const proof: ExpectedProof = {
      key: 'proof',
      epoch: EpochNumber(1),
      fromCheckpoint: CheckpointNumber(1),
      toCheckpoint: CheckpointNumber(2),
      endArchiveRoot: Fr.random(),
      isPublishing: true,
    };
    let answers: PromiseWithResolvers<FoundArgs>[];
    let received: ArgsLookup[];

    beforeEach(() => {
      answers = [];
      received = [];
      lookups = new ArgsLookups({ [TYPE]: { lookUp: lookup => lookUp(lookup) } }, dateProvider, {
        hasEarlyLookups: true,
      });
      lookUp = lookup => {
        received.push(lookup);
        answers.push(promiseWithResolvers<FoundArgs>());
        return answers.at(-1)!.promise;
      };
    });

    const found = (value: number): FoundArgs => ({ args: Buffer.from([value]) });

    it('finds their arguments with the same inputs and no others, for as long as those of any other', async () => {
      const lookup = makeLookup();
      const { request, inputs } = lookup;
      const early = lookups.runEarly(lookup, proof);
      answers[0].resolve(found(1));
      await expect(early).resolves.toMatchObject({ status: 'ok' });
      expect(received[0].early?.proof).toBe(proof);
      const moved = copyInputs(inputs);
      moved.context.requestTx.blockHash = BlockHash.random();
      expect(await getArgs(request.id, moved)).toBeUndefined();
      dateProvider.advanceTimeMs(59_999);
      expect(await getArgs(request.id, copyInputs(inputs))).toEqual(Buffer.from([1]));
      expect(await getArgs(request.id, inputs)).toEqual(Buffer.from([1]));
      dateProvider.advanceTimeMs(1);
      expect(await getArgs(request.id, inputs)).toBeUndefined();
    });

    it('does not return arguments that are not valid on the state of the call, and asks again', async () => {
      const lookup = makeLookup();
      const early = lookups.runEarly(lookup, proof);
      answers[0].resolve({ ...found(1), isValidOn: () => Promise.resolve(false) });
      await early;
      expect(await getArgs(lookup.request.id, lookup.inputs)).toBeUndefined();
      const canonical = lookups.run(lookup);
      answers[1].resolve(found(2));
      await canonical;
      expect(received[1].early).toBeUndefined();
      expect(await getArgs(lookup.request.id, lookup.inputs)).toEqual(Buffer.from([2]));
    });

    it('returns them for a call right after the proof if they are valid then, and keeps them for later', async () => {
      const lookup = makeLookup();
      const { request, inputs } = lookup;
      const getAfter = async (inputs: LookupInputs) => {
        const result = await lookups.getArgsAfterProof(request.id, inputs, state, proof);
        return result.status === 'ok' ? result.value : result.rejection;
      };
      expect(lookups.hasFound(request.id)).toBe(false);
      const early = lookups.runEarly(lookup, proof);
      expect(lookups.hasFound(request.id)).toBe(false);
      let isValid = true;
      answers[0].resolve({ ...found(1), isValidOn: (_, after) => Promise.resolve(isValid && after === proof) });
      await early;
      expect(lookups.hasFound(request.id)).toBe(true);
      expect(await getAfter(makeInputs())).toBeUndefined();
      expect(await getAfter(copyInputs(inputs))).toEqual(Buffer.from([1]));
      expect(lookups.getEarlyStatus(request.id, inputs)).toEqual('ready');
      isValid = false;
      expect(await getAfter(inputs)).toBeUndefined();
      expect(received).toHaveLength(1);
    });

    it('waits for one with the same inputs instead of asking twice', async () => {
      const lookup = makeLookup();
      const early = lookups.runEarly(lookup, proof);
      expect(received[0].early?.isNeeded()).toBe(false);
      const canonical = lookups.run(lookup);
      expect(received[0].early?.isNeeded()).toBe(true);
      answers[0].resolve(found(1));
      await Promise.all([early, canonical]);
      expect(received).toHaveLength(1);
      expect(await getArgs(lookup.request.id, lookup.inputs)).toEqual(Buffer.from([1]));
    });

    it('asks again if the one that it waited for fails, whatever the reason was', async () => {
      const lookup = makeLookup();
      const early = lookups.runEarly(lookup, proof);
      const canonical = lookups.run(lookup);
      answers[0].reject(new RelayRejectedError('lookup-failed', 'never', 'No'));
      await expect(early).resolves.toMatchObject({ status: 'rejected' });
      await retryFastUntil(() => received.length === 2, 'the other lookup');
      answers[1].resolve(found(2));
      await expect(canonical).resolves.toMatchObject({ status: 'ok' });
      expect(await getArgs(lookup.request.id, lookup.inputs)).toEqual(Buffer.from([2]));
    });

    it('stops one with other inputs, and never uses its result', async () => {
      const lookup = makeLookup();
      const early = lookups.runEarly(lookup, proof);
      const other = { ...lookup, inputs: makeInputs() };
      const canonical = lookups.run(other);
      expect(received[0].signal.aborted).toBe(true);
      answers[0].resolve(found(1));
      answers[1].resolve(found(2));
      await Promise.all([early, canonical]);
      expect(await getArgs(lookup.request.id, lookup.inputs)).toBeUndefined();
      expect(await getArgs(lookup.request.id, other.inputs)).toEqual(Buffer.from([2]));
    });

    it('does not wait for one if the relayer stops', async () => {
      const lookup = makeLookup();
      void lookups.runEarly(lookup, proof);
      const canonical = lookups.run(lookup);
      stopping.abort();
      await expect(canonical).resolves.toMatchObject({ status: 'rejected' });
    });

    it('only uses the places that the others leave, and gives them back when they are needed', async () => {
      const early = times(16, () => lookups.runEarly(makeLookup(), proof));
      expect(lookups.canRunEarly(Fr.random(), TYPE)).toBe(false);
      await expect(lookups.runEarly(makeLookup(), proof)).resolves.toMatchObject({ rejection: { isBusy: true } });

      expect(lookups.isBusyFor(Fr.random(), TYPE)).toBe(false);
      const others = times(32, () => {
        const lookup = makeLookup();
        expect(lookups.canRun(lookup.request.id, lookup.inputs)).toBe(true);
        return lookups.run(lookup);
      });
      expect(received.filter(({ signal }) => !signal.aborted).map(({ early }) => early)).toEqual(
        times(32, () => undefined),
      );
      const waiting = makeLookup();
      expect(lookups.canRun(waiting.request.id, waiting.inputs)).toBe(false);
      expect(lookups.isBusyFor(waiting.request.id, TYPE)).toBe(true);
      answers.forEach(({ resolve }) => resolve(found(1)));
      await Promise.all([...early, ...others]);
      expect(lookups.canRunEarly(Fr.random(), TYPE)).toBe(true);
    });

    it('does not stop one that a request waits for, which counts as one with it', async () => {
      const lookup = makeLookup();
      const all = [lookups.runEarly(lookup, proof), ...times(31, () => lookups.run(makeLookup()))];
      expect(lookups.canRun(lookup.request.id, lookup.inputs)).toBe(true);
      all.push(lookups.run(lookup));
      expect(received[0].signal.aborted).toBe(false);
      expect(lookups.isBusyFor(Fr.random(), TYPE)).toBe(true);
      answers.forEach(({ resolve }) => resolve(found(1)));
      await Promise.all(all);
    });

    it('does not lose one that a request waits for when another proof needs other inputs', async () => {
      const lookup = makeLookup();
      const early = lookups.runEarly(lookup, proof);
      const canonical = lookups.run(lookup);
      const late = lookups.runEarly({ ...lookup, inputs: makeInputs() }, proof);
      await expect(late).resolves.toMatchObject({ rejection: { isBusy: true } });
      answers[0].resolve(found(1));
      await Promise.all([early, canonical]);
      expect(received).toHaveLength(1);
      expect(await getArgs(lookup.request.id, lookup.inputs)).toEqual(Buffer.from([1]));
    });

    it('keeps what it found if there is no place to ask again', async () => {
      const lookup = makeLookup();
      const early = lookups.runEarly(lookup, proof);
      answers[0].resolve(found(1));
      await early;
      const others = times(32, () => lookups.run(makeLookup()));
      const late = lookups.runEarly({ ...lookup, inputs: makeInputs() }, proof);
      await expect(late).resolves.toMatchObject({ rejection: { isBusy: true } });
      expect(await getArgs(lookup.request.id, lookup.inputs)).toEqual(Buffer.from([1]));
      answers.forEach(({ resolve }) => resolve(found(1)));
      await Promise.all(others);
    });

    it('does not ask again if one ends right after somebody looked for its arguments', async () => {
      const lookup = makeLookup();
      const early = lookups.runEarly(lookup, proof);
      const others = times(31, () => lookups.run(makeLookup()));
      expect(await getArgs(lookup.request.id, lookup.inputs)).toBeUndefined();
      answers[0].resolve(found(1));
      await early;
      others.push(lookups.run(makeLookup()));
      expect(lookups.canRun(lookup.request.id, lookup.inputs)).toBe(true);
      await expect(lookups.run(lookup)).resolves.toMatchObject({ status: 'ok' });
      expect(received).toHaveLength(33);
      expect(await getArgs(lookup.request.id, lookup.inputs)).toEqual(Buffer.from([1]));
      answers.forEach(({ resolve }) => resolve(found(1)));
      await Promise.all(others);
    });

    it('is not stopped if whoever waits for it asks again', async () => {
      const lookup = makeLookup();
      const early = lookups.runEarly(lookup, proof);
      const first = lookups.run(lookup);
      const second = lookups.run(lookup);
      await expect(first).resolves.toMatchObject({ status: 'rejected' });
      answers[0].resolve(found(1));
      await expect(second).resolves.toMatchObject({ status: 'ok' });
      await early;
      expect(received).toHaveLength(1);
    });

    it('does not lose the arguments of the others, however many there are', async () => {
      const lookup = makeLookup();
      lookUp = () => Promise.resolve(found(1));
      await lookups.run(lookup);
      for (let i = 0; i < 200; i++) {
        await lookups.runEarly(makeLookup(), proof);
      }
      expect(await getArgs(lookup.request.id, lookup.inputs)).toEqual(Buffer.from([1]));
    });
  });

  describe('with a slow handler', () => {
    const SLOW_TYPE = RelayPayloadType.OXIDE_WITHDRAWAL;
    const limits: ArgsHandlerLimits = { timeoutMs: 100_000, maxArgsAgeMs: 3600_000, maxRunning: 2 };

    const makeSlowLookup = () => {
      const inputs = makeInputs();
      return makeLookup({ ...inputs, payload: { ...inputs.payload, payloadType: SLOW_TYPE } });
    };

    beforeEach(() => {
      const handler = { lookUp: (lookup: ArgsLookup) => lookUp(lookup) };
      lookups = new ArgsLookups({ [TYPE]: handler, [SLOW_TYPE]: { ...handler, limits } }, dateProvider);
    });

    it('keeps the lookups of each one apart', async () => {
      const answer = promiseWithResolvers<FoundArgs>();
      lookUp = () => answer.promise;
      const slow = times(2, () => lookups.run(makeSlowLookup()));
      expect(lookups.isBusyFor(Fr.random(), SLOW_TYPE)).toBe(true);
      expect(lookups.isBusyFor(Fr.random(), TYPE)).toBe(false);
      const others = times(32, () => lookups.run(makeLookup()));
      expect(lookups.isBusyFor(Fr.random(), TYPE)).toBe(true);
      answer.resolve({ args: Buffer.from([1]) });
      await Promise.all([...slow, ...others]);
      expect(lookups.isBusyFor(Fr.random(), SLOW_TYPE)).toBe(false);
    });

    it('uses its arguments for as long as it says', async () => {
      const [slow, other] = [makeSlowLookup(), makeLookup()];
      await Promise.all([lookups.run(slow), lookups.run(other)]);
      dateProvider.advanceTimeMs(limits.maxArgsAgeMs - 1);
      expect(await getArgs(slow.request.id, slow.inputs)).toEqual(Buffer.from([1]));
      expect(await getArgs(other.request.id, other.inputs)).toBeUndefined();
      dateProvider.advanceTimeMs(1);
      expect(await getArgs(slow.request.id, slow.inputs)).toBeUndefined();
    });
  });

  const oxide = DEFAULT_OXIDE_LOOKUP_CONFIG;
  it.each([
    { l1Resolvers: true, appServers: false },
    { l1Resolvers: false, appServers: true },
    { l1Resolvers: false, appServers: false, oxide },
  ])('only handles what the operator allows: %o', config => {
    const lookups = createArgsLookups(
      { ...config, allowedHosts: AllowedHosts.ALL },
      {
        tracker: { requests: { recordLookupAttempt: () => Promise.reject() } },
        chain: new FixtureChain(readOxideFixtures().withdrawals[0]),
        outbox: EthAddress.random(),
        getL1State: () => Promise.resolve(state),
      },
    );
    expect(lookups.canHandle(RelayPayloadType.L1_RESOLVER)).toBe(config.l1Resolvers);
    expect(lookups.canHandle(RelayPayloadType.PLAIN_HTTP)).toBe(config.appServers);
    expect(lookups.canHandle(RelayPayloadType.OXIDE_WITHDRAWAL)).toBe(config.oxide !== undefined);
    expect(lookups.canHandle(RelayPayloadType.VANILLA)).toBe(false);
  });
});

/** Copies the inputs, as when they are made again from the same blocks. */
function copyInputs({ payload, context, messages }: LookupInputs): LookupInputs {
  return { payload: { ...payload }, context: { ...context, requestTx: { ...context.requestTx } }, messages };
}
