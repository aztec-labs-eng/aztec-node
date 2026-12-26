import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { type LookupInputs, type RelayDeployment, RelayPayloadType } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';

import type { ArgsLookup } from './args-handler.js';
import { ArgsLookups, createArgsLookups } from './args-lookups.js';
import { CanonicalL1State } from './l1-state.js';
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
  let lookUp: (lookup: ArgsLookup) => Promise<Buffer>;
  let stopping: AbortController;

  beforeEach(async () => {
    const l1 = new FakeL1(deployment, 1_800_000_000n);
    state = await CanonicalL1State.latest(l1.client, l1.contracts, 12);
    dateProvider = new ManualDateProvider();
    lookUp = () => Promise.resolve(Buffer.from([1]));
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

  it('only returns arguments for the inputs that they were asked with', async () => {
    const lookup = makeLookup();
    const { request, inputs } = lookup;
    await expect(lookups.run(lookup)).resolves.toMatchObject({ status: 'ok' });
    expect(lookups.getArgs(request.id, copyInputs(inputs))).toEqual(Buffer.from([1]));

    const moved = copyInputs(inputs);
    moved.context.requestTx.blockHash = BlockHash.random();
    expect(lookups.getArgs(request.id, moved)).toBeUndefined();
    const other = { ...inputs, payload: { ...inputs.payload, fixedArgs: Buffer.alloc(64, 7) } };
    expect(lookups.getArgs(request.id, other)).toBeUndefined();
    expect(lookups.getArgs(Fr.random(), inputs)).toBeUndefined();
  });

  it('forgets the arguments of a request when it asks for them again', async () => {
    const lookup = makeLookup();
    await lookups.run(lookup);
    lookUp = () => Promise.reject(new Error('down'));
    await expect(lookups.run(lookup)).resolves.toMatchObject({ status: 'rejected' });
    expect(lookups.getArgs(lookup.request.id, lookup.inputs)).toBeUndefined();
  });

  it('does not blame L1 for a lookup that another one replaced, nor keeps its result', async () => {
    const first = makeLookup();
    const answers = times(2, () => promiseWithResolvers<Buffer>());
    const waiting = [...answers];
    lookUp = () => waiting.shift()!.promise;
    const firstResult = lookups.run(first);
    // It ends just when the other one starts.
    answers[0].resolve(Buffer.from([1]));
    const second = { ...first, inputs: makeInputs() };
    const secondResult = lookups.run(second);
    answers[1].resolve(Buffer.from([2]));
    await Promise.all([firstResult, secondResult]);
    expect(lookups.getArgs(first.request.id, second.inputs)).toEqual(Buffer.from([2]));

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
    expect(lookups.isBusyFor(Fr.random())).toBe(true);
    timeout.abort();
    for (const result of await Promise.all(pending)) {
      expect(result).toMatchObject({ rejection: { code: 'lookup-failed', retry: 'after-error' } });
    }
    expect(lookups.isBusyFor(Fr.random())).toBe(false);
  });

  it.each([
    { l1Resolvers: true, appServers: false },
    { l1Resolvers: false, appServers: true },
  ])('only handles what the operator allows: %o', config => {
    const lookups = createArgsLookups(config, {
      tracker: { requests: { recordLookupAttempt: () => Promise.reject() } },
    });
    expect(lookups.canHandle(RelayPayloadType.L1_RESOLVER)).toBe(config.l1Resolvers);
    expect(lookups.canHandle(RelayPayloadType.PLAIN_HTTP)).toBe(config.appServers);
    expect(lookups.canHandle(RelayPayloadType.VANILLA)).toBe(false);
  });
});

/** Copies the inputs, as when they are made again from the same blocks. */
function copyInputs({ payload, context, messages }: LookupInputs): LookupInputs {
  return { payload: { ...payload }, context: { ...context, requestTx: { ...context.requestTx } }, messages };
}
