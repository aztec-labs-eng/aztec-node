import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { FixtureChain, readOxideFixtures } from '@aztec-labs/oxide-relay/test';
import { type LookupInputs, type RelayDeployment, RelayPayloadType } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';

import type { ArgsHandlerLimits, ArgsLookup, FoundArgs } from './args-handler.js';
import { ArgsLookups, createArgsLookups } from './args-lookups.js';
import { CanonicalL1State } from './l1-state.js';
import { DEFAULT_OXIDE_LOOKUP_CONFIG } from './oxide-config.js';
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
    return result.status === 'ok' ? result.value : result.rejection;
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
    const lookups = createArgsLookups(config, {
      tracker: { requests: { recordLookupAttempt: () => Promise.reject() } },
      chain: new FixtureChain(readOxideFixtures().withdrawals[0]),
      outbox: EthAddress.random(),
      getL1State: () => Promise.resolve(state),
    });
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
