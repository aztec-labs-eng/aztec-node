import { OutboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { ROUTER_ERROR_HEADER, TEE_ID_HEADER } from '@aztec-labs/oxide-relay';
import { FakeEnclave, type FinalizationRequest } from '@aztec-labs/oxide-relay/test';
import {
  type ExecutionPayload,
  OXIDE_RESOLVED_ARGS_LENGTH,
  type OxideWithdrawal,
  RELAY_EXECUTOR_ABI,
  assembleTargetArgs,
  decodeOxideWithdrawal,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxEffect } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import type { RequestListener } from 'http';
import { type Hex, concat, decodeFunctionData, numberToHex } from 'viem';

import { AllowedHosts } from './allowed-hosts.js';
import type { ArgsLookup, FoundArgs } from './args-handler.js';
import { RelayCallAssembler } from './call-assembler.js';
import { createExpectedProof } from './expected-proofs.js';
import { CanonicalL1State } from './l1-state.js';
import { MessageWitnessFinder } from './message-witnesses.js';
import { DEFAULT_OUTBOUND_LIMITS, OutboundClient } from './outbound-client.js';
import { DEFAULT_OXIDE_LOOKUP_CONFIG } from './oxide-config.js';
import { OxideHandler, type OxideHandlerDeps } from './oxide-handler.js';
import { ProjectedWitnessFinder } from './projected-witnesses.js';
import { RelayRejectedError, unwrapRelayResult } from './rejection.js';
import type { RelayCandidate } from './request.js';
import { FakeAppServer, createTestConnector } from './test/fake_app_server.js';
import { TestL2Chain } from './test/l2_chain.js';
import { TestOxideChain, TestOxideDeployment, deployOxideAdapter } from './test/oxide_deployment.js';
import { type RelayL1, startRelayL1 } from './test/relay_l1.js';

const DAY = 24n * 3600n;
const EPOCH = 3n;
const FLEET_URL = 'https://fleet.one.test/v1';
const OTHER_FLEET_URL = 'https://fleet.two.test/';

describe('withdrawals from Oxide', () => {
  jest.setTimeout(60_000);

  let l1: RelayL1;
  let snapshot: Hex;
  let oxide: TestOxideDeployment;
  let other: TestOxideDeployment;

  let chain: TestL2Chain;
  let oxideChain: TestOxideChain;
  let assembler: RelayCallAssembler;
  let deadline: bigint;

  let server: FakeAppServer;
  let otherServer: FakeAppServer;
  let attempts: number;
  let dateProvider: ManualDateProvider;
  let stopping: AbortController;
  let handler: OxideHandler;

  const getState = () => CanonicalL1State.latest(l1.publicClient, l1.contracts, 12);

  const createHandler = (overrides: Partial<OxideHandlerDeps> = {}, allowedHosts = AllowedHosts.ALL) => {
    const client = new OutboundClient({
      tracker: {
        requests: {
          recordLookupAttempt: (_, limit) => Promise.resolve(attempts < limit ? ++attempts : undefined),
        },
      },
      allowedHosts,
      limits: { ...DEFAULT_OUTBOUND_LIMITS, destinationBurst: 100 },
      connect: createTestConnector(hostname => (hostname === new URL(FLEET_URL).hostname ? server : otherServer)),
    });
    return new OxideHandler({
      client,
      chain: oxideChain,
      outbox: l1.contracts.outbox,
      getL1State: getState,
      config: DEFAULT_OXIDE_LOOKUP_CONFIG,
      archiveCheckIntervalMs: 20,
      dateProvider,
      ...overrides,
    });
  };

  /** Adds a transaction that makes a request and the withdrawal that it is for. */
  const addWithdrawal = async (
    deployment = oxide,
    url = FLEET_URL,
    overrides: Partial<OxideWithdrawal> = {},
    payloadOverrides: Partial<ExecutionPayload> = {},
    maxArgsLen = 4096,
  ): Promise<RelayCandidate> => {
    const { messageHash, payload } = deployment.makeWithdrawal(url, overrides);
    const terms = { deadline, maxArgsLen, maxTotalGasLimit: 2_000_000 };
    const candidate = chain.addRequest(l1.deployment, { ...payload, ...payloadOverrides }, terms, [messageHash]);
    await deployment.authorize(chain, candidate.request.txHash, messageHash);
    return candidate;
  };

  const prepare = async (candidate: RelayCandidate): Promise<ArgsLookup> => {
    const state = await getState();
    const result = await assembler.prepareLookup(candidate, state);
    if (result.status === 'rejected') {
      throw new Error(`Rejected: ${JSON.stringify(result.rejection)}`);
    }
    return { request: candidate.request, inputs: result.value.inputs, state, signal: stopping.signal };
  };

  const lookUp = async (candidate: RelayCandidate): Promise<FoundArgs> => handler.lookUp(await prepare(candidate));

  const addAndLookUp = async (...args: Parameters<typeof addWithdrawal>): Promise<FoundArgs> => {
    const candidate = await addWithdrawal(...args);
    await oxideChain.prove(l1);
    return lookUp(candidate);
  };

  const getFailure = async (result: Promise<unknown>): Promise<RelayRejectedError> => {
    const err = await result.then(
      () => undefined,
      err => err,
    );
    expect(err).toBeInstanceOf(RelayRejectedError);
    return err;
  };

  /** Calls the adapter with some arguments, as the executor would. Fails if the portal does not pay. */
  const withdraw = async (candidate: RelayCandidate, args: Buffer) => {
    const { inputs } = await prepare(candidate);
    const { payload, messages, context } = inputs;
    const { flags, fixedArgs } = payload;
    const witnesses = messages.map(({ witness }) => witness);
    const targetArgs = assembleTargetArgs(
      flags,
      fixedArgs,
      { witnesses, relayerResolvedArgs: args },
      context.maxArgsLen,
    );
    const to = payload.target.toString();
    const data = concat([numberToHex(payload.selector, { size: 4 }), bufferToHex(targetArgs)]);
    const hash = await l1.client.sendTransaction({ to, data, gas: 2_000_000n });
    await l1.client.waitForTransactionReceipt({ hash });
    await expect(l1.publicClient.getTransactionReceipt({ hash })).resolves.toMatchObject({ status: 'success' });
  };

  /** Names of what the requests to a server ask for. */
  const getMethods = ({ requests } = server) =>
    requests.map(({ headers }) => (headers[TEE_ID_HEADER] ? 'finalize' : 'attest'));

  /** Changes how the fleet answers the requests to finalize. */
  const respondToFinalization = (respond: RequestListener) => {
    const respondAsFleet = oxide.createResponder(server);
    server.respond = (req, res) => (req.headers[TEE_ID_HEADER] ? respond(req, res) : respondAsFleet(req, res));
  };

  const respondInEnclave = (respond: (request: FinalizationRequest) => string) =>
    respondToFinalization(
      (_, res) => void oxide.enclave.handle(server.requests.at(-1)!.bytes, respond).then(body => res.end(body)),
    );

  const respondAsRouter =
    (status: number, error: string): RequestListener =>
    (_, res) =>
      res.writeHead(status, { [ROUTER_ERROR_HEADER]: error }).end();

  beforeAll(async () => {
    l1 = await startRelayL1();
    await deployOxideAdapter(l1);
    oxide = await TestOxideDeployment.deploy(l1);
    other = await TestOxideDeployment.deploy(l1);
    [server, otherServer] = await timesAsync(2, () => FakeAppServer.start());
  });

  beforeEach(async () => {
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
    chain = new TestL2Chain(new OutboxContract(l1.client, l1.contracts.outbox));
    oxideChain = new TestOxideChain(chain);
    const { deployment, contracts } = l1;
    assembler = new RelayCallAssembler(chain, EthAddress.random(), { ...deployment, rollupAddress: contracts.rollup });
    deadline = (await l1.client.getBlock()).timestamp + DAY;

    server.requests.length = 0;
    otherServer.requests.length = 0;
    server.respond = oxide.createResponder(server);
    otherServer.respond = other.createResponder(otherServer);
    attempts = 0;
    dateProvider = new ManualDateProvider();
    stopping = new AbortController();
    handler = createHandler();
  });

  afterEach(async () => {
    stopping.abort();
    await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
  });

  afterAll(async () => {
    await server?.stop();
    await otherServer?.stop();
    await l1?.anvil.stop();
  });

  it('are paid by any portal, with the signature of its own fleet', async () => {
    const own = await addWithdrawal();
    const others = await addWithdrawal(other, OTHER_FLEET_URL);
    await oxideChain.prove(l1);
    for (const candidate of [own, others]) {
      const { args } = await lookUp(candidate);
      await withdraw(candidate, args);
    }
    expect(getMethods()).toEqual(['attest', 'finalize']);
    expect(getMethods(otherServer)).toEqual(['attest', 'finalize']);
    expect(server.requests[1].headers[TEE_ID_HEADER]).toBe(oxide.enclave.address.toString());
    expect(attempts).toBe(4);
  });

  it('only have a call with the withdrawal that the request commits to, which is also in the payload of the call', async () => {
    const [own, others] = [await addWithdrawal(), await addWithdrawal(other, OTHER_FLEET_URL)];
    await oxideChain.prove(l1);
    const state = await getState();
    const resolvedArgs = Buffer.alloc(OXIDE_RESOLVED_ARGS_LENGTH);
    const { data, payload } = unwrapRelayResult(await assembler.assemble(own, state, resolvedArgs));
    const { functionName, args } = decodeFunctionData({ abi: RELAY_EXECUTOR_ABI, data });
    if (functionName !== 'execute') {
      throw new Error(`Unexpected call to ${functionName}`);
    }
    const [{ fixedArgs }] = args;
    expect(decodeOxideWithdrawal(payload).portal).toEqual(oxide.domain.l1Portal);
    expect(decodeOxideWithdrawal({ ...payload, fixedArgs: hexToBuffer(fixedArgs) }).portal).toEqual(
      oxide.domain.l1Portal,
    );

    const swapped = { ...own, payload: { ...others.payload, messages: own.payload.messages } };
    await expect(assembler.assemble(swapped, state, resolvedArgs)).resolves.toMatchObject({
      status: 'rejected',
      rejection: { code: 'invalid-request', retry: 'never', reason: 'payload_hash_mismatch' },
    });
  });

  describe('send nothing to a fleet', () => {
    afterEach(() => {
      expect(server.requests).toEqual([]);
      expect(otherServer.requests).toEqual([]);
    });

    it.each([
      ['rollup', { rollup: EthAddress.fromNumber(1) }],
      ['version', { rollupVersion: 1n }],
      ['Outbox', { outbox: EthAddress.fromNumber(1) }],
    ])('if the portal is of another %s', async (_, overrides) => {
      const wrong = await TestOxideDeployment.deploy(l1, overrides);
      expect(await getFailure(addAndLookUp(wrong))).toMatchObject({ code: 'lookup-failed', retry: 'never' });
    });

    it('if the operator does not allow its host', async () => {
      const connections = server.connectionCount;
      handler = createHandler({}, AllowedHosts.fromSetting('RELAYER_ALLOWED_HTTP_HOSTS', ['fleet.two.test']));
      expect(await getFailure(addAndLookUp())).toMatchObject({ code: 'lookup-failed', retry: 'never' });
      expect([server.connectionCount, attempts]).toEqual([connections, 0]);
    });

    it('if there is no portal', async () => {
      const failure = await getFailure(addAndLookUp(oxide, FLEET_URL, { portal: EthAddress.fromNumber(1) }));
      expect(failure).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
    });

    it('if another token authorized the withdrawal', async () => {
      const candidate = await addWithdrawal();
      await other.authorize(chain, candidate.request.txHash, candidate.payload.messages[0].hash);
      await oxideChain.prove(l1);
      expect(await getFailure(lookUp(candidate))).toMatchObject({ code: 'lookup-failed', retry: 'never' });
    });

    it('if the transaction sent the message, but the token did not authorize it', async () => {
      const candidate = await addWithdrawal();
      await oxide.authorize(chain, candidate.request.txHash, Fr.random());
      await oxideChain.prove(l1);
      expect(await getFailure(lookUp(candidate))).toMatchObject({ code: 'lookup-failed', retry: 'never' });
    });

    it('if the message is of another withdrawal of the same transaction', async () => {
      const [first, second] = times(2, () => oxide.makeWithdrawal(FLEET_URL));
      const hashes = [first.messageHash, second.messageHash];
      const payload = { ...first.payload, messages: second.payload.messages };
      const terms = { deadline, maxArgsLen: 4096, maxTotalGasLimit: 2_000_000 };
      const candidate = chain.addRequest(l1.deployment, payload, terms, hashes);
      await oxide.authorize(chain, candidate.request.txHash, ...hashes);
      await oxideChain.prove(l1);
      expect(await getFailure(lookUp(candidate))).toMatchObject({ code: 'lookup-failed', retry: 'never' });
    });

    it('if the call is to another contract', async () => {
      const candidate = await addWithdrawal(oxide, FLEET_URL, {}, { target: EthAddress.random() });
      await oxideChain.prove(l1);
      await expect(lookUp(candidate)).rejects.toMatchObject({ reason: 'invalid_target' });
    });

    it('if the call cannot have the arguments', async () => {
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      const lookup = await prepare(candidate);
      const context = { ...lookup.inputs.context, maxArgsLen: 512 };
      const result = handler.lookUp({ ...lookup, inputs: { ...lookup.inputs, context } });
      await expect(result).rejects.toMatchObject({ reason: 'args_too_long' });
    });

    it('if the portal has already paid', async () => {
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      const { args } = await lookUp(candidate);
      const lookup = await prepare(candidate);
      await withdraw(candidate, args);
      server.requests.length = 0;
      const failure = await getFailure(handler.lookUp({ ...lookup, state: await getState() }));
      expect(failure).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
    });

    it('if the transaction moved to another block', async () => {
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      const lookup = await prepare(candidate);
      chain.reincludeTx(candidate.request.txHash);
      expect(await getFailure(handler.lookUp(lookup))).toMatchObject({ code: 'stale', retry: 'new-state' });
    });

    it('if the node does not have the archive', async () => {
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      oxideChain.archives.length = 0;
      await expect(lookUp(candidate)).rejects.toThrow('does not have archive');
    });
  });

  describe('of a frozen portal', () => {
    it('are paid at its last archive, whatever is proven later', async () => {
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      await oxide.freeze(1, EPOCH, 1n);
      const lookup = await prepare(candidate);
      chain.addTx([]);
      await oxideChain.prove(l1);
      const { args } = await handler.lookUp({ ...lookup, state: await getState() });
      expect(BigInt(bufferToHex(args.subarray(0, 32)))).toBe(1n);
    });

    it('are not paid if they came later', async () => {
      chain.addTx([]);
      await oxideChain.prove(l1);
      await oxide.freeze(1, EPOCH, 1n);
      expect(await getFailure(addAndLookUp())).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
      expect(server.requests).toEqual([]);
    });

    it('are not paid if the rollup has another archive', async () => {
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      await oxide.freeze(1, EPOCH, 1n);
      await oxideChain.replaceArchive(l1);
      expect(await getFailure(lookUp(candidate))).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
      expect(server.requests).toEqual([]);
    });
  });

  describe('with a signature', () => {
    let candidate: RelayCandidate;
    let found: FoundArgs;

    const isValid = async () => found.isValidOn!(await getState());

    beforeEach(async () => {
      candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      found = await lookUp(candidate);
      await expect(isValid()).resolves.toBe(true);
    });

    it('can use it after more blocks are proven', async () => {
      chain.addTx([]);
      await oxideChain.prove(l1);
      await expect(isValid()).resolves.toBe(true);
      await withdraw(candidate, found.args);
    });

    it('need another one if the archive changes', async () => {
      await oxideChain.replaceArchive(l1);
      await expect(isValid()).resolves.toBe(false);
      found = await lookUp(candidate);
      await expect(isValid()).resolves.toBe(true);
      await withdraw(candidate, found.args);
    });

    it('need another one if the enclave is removed from the registry', async () => {
      await oxide.register(oxide.enclave.keys, false);
      await expect(isValid()).resolves.toBe(false);
    });

    it('need another one if the portal is frozen at an earlier checkpoint', async () => {
      await oxide.freeze(0, EPOCH, 1n);
      await expect(isValid()).resolves.toBe(false);
    });
  });

  describe('before their proof', () => {
    let candidate: RelayCandidate;

    const makeProof = () =>
      createExpectedProof({
        epoch: EpochNumber(Number(EPOCH)),
        fromCheckpoint: CheckpointNumber(1),
        toCheckpoint: CheckpointNumber(chain.length),
        endArchiveRoot: chain.getArchiveRoot(chain.length),
        status: 'awaiting-root',
      });

    /** Puts the checkpoints of all the blocks on L1, and looks up a signature for when they are proven. */
    const lookUpEarly = async (endArchiveRoot = chain.getArchiveRoot(chain.length)): Promise<FoundArgs> => {
      const rollup = new RollupContract(l1.publicClient, l1.contracts.rollup.toString());
      await chain.checkpoint(l1.rollupCheatCodes, rollup);
      await oxideChain.replaceArchive(l1, endArchiveRoot);
      const proof = makeProof();
      const state = await getState();
      const finder = new ProjectedWitnessFinder(chain, new MessageWitnessFinder(chain));
      const result = await assembler.prepareEarlyLookup(candidate, state, () => finder.find(candidate, [proof], state));
      if (result.status === 'rejected') {
        throw new Error(`Rejected: ${JSON.stringify(result.rejection)}`);
      }
      const { inputs } = result.value;
      const early = { proof, isNeeded: () => false };
      return handler.lookUp({ request: candidate.request, inputs, state, signal: stopping.signal, early });
    };

    beforeEach(async () => {
      candidate = await addWithdrawal();
    });

    it('get a signature that the portal only takes after it', async () => {
      const { args, isValidOn } = await lookUpEarly();
      await expect(isValidOn!(await getState())).resolves.toBe(false);
      // A call right after the proof can use it, without waiting for L1 to have it.
      await expect(isValidOn!(await getState(), makeProof())).resolves.toBe(true);
      await oxideChain.prove(l1, chain.getArchiveRoot(chain.length));
      await expect(isValidOn!(await getState())).resolves.toBe(true);
      await withdraw(candidate, args);
    });

    it('get one that is of no use if the proof is of another archive', async () => {
      const { isValidOn } = await lookUpEarly();
      await oxideChain.prove(l1);
      await expect(isValidOn!(await getState())).resolves.toBe(false);
    });

    it('send nothing if L1 has another archive than the one that is being proven', async () => {
      expect(await getFailure(lookUpEarly(Fr.random()))).toMatchObject({ code: 'stale' });
      expect(server.requests).toEqual([]);
    });

    it('send nothing if the portal was frozen without them', async () => {
      await oxide.freeze(0, EPOCH, 0n);
      expect(await getFailure(lookUpEarly())).toMatchObject({ code: 'lookup-failed' });
      expect(server.requests).toEqual([]);
    });

    it('leave two attempts for after it', async () => {
      attempts = DEFAULT_OUTBOUND_LIMITS.maxAttempts - 3;
      expect((await getFailure(lookUpEarly())).message).toMatch(/no-attempts-left/);
      expect(getMethods()).toEqual(['attest']);
      await oxideChain.prove(l1);
      const { args } = await lookUp(candidate);
      await withdraw(candidate, args);
    });
  });

  describe('of an archive that L1 replaces', () => {
    it('stop waiting for the enclave, and ask it to sign the new one', async () => {
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      respondToFinalization(() => {});
      const result = getFailure(lookUp(candidate));
      await retryFastUntil(() => getMethods().includes('finalize'), 'the request');
      await oxideChain.replaceArchive(l1);
      expect(await result).toMatchObject({ code: 'lookup-failed', retry: 'after-error' });
      await server.waitUntilUnused();

      server.respond = oxide.createResponder(server);
      const { args } = await lookUp(candidate);
      await withdraw(candidate, args);
    });

    it('do not use a signature that arrives at the same time', async () => {
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      const respondAsFleet = oxide.createResponder(server);
      respondToFinalization((req, res) => void oxideChain.replaceArchive(l1).then(() => respondAsFleet(req, res)));
      // L1 does not answer in time to stop the request.
      handler = createHandler({ getL1State: () => new Promise(() => {}) });
      const { isValidOn } = await lookUp(candidate);
      await expect(isValidOn!(await getState())).resolves.toBe(false);
    });
  });

  describe('with a fleet that cannot be trusted', () => {
    it('do not send it anything sealed if it is not the one of the portal', async () => {
      const failure = await getFailure(addAndLookUp(oxide, OTHER_FLEET_URL));
      expect(failure).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
      expect(getMethods(otherServer)).toEqual(['attest']);
      expect(attempts).toBe(1);
    });

    it('do not send it anything sealed if its encryption key is not the registered one', async () => {
      const { encPubKeyX, encPubKeyY } = (await FakeEnclave.create()).keys;
      const userData = Object.fromEntries(
        Object.entries({ ...oxide.enclave.keys, encPubKeyX, encPubKeyY }).map(([name, key]) => [name, key.toString()]),
      );
      server.respond = (_, res) => res.end(frame({ ok: true, result: { attestation: '', userData } }));
      expect(await getFailure(addAndLookUp())).toMatchObject({ code: 'lookup-failed' });
      expect(getMethods()).toEqual(['attest']);
    });

    it.each([
      ['nothing', ''],
      ['text', '<html></html>'],
      ['a length without the rest', '\xff\xff\xff\xff'],
      ['JSON', '{"ok":true}'],
    ])('wait if it answers with %s', async (_, body) => {
      server.respond = (_, res) => res.end(body);
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      expect(await getFailure(lookUp(candidate))).toMatchObject({ code: 'lookup-failed', retry: 'after-error' });
      respondToFinalization((_, res) => res.end(body));
      expect(await getFailure(lookUp(candidate))).toMatchObject({ code: 'lookup-failed', retry: 'after-error' });
      expect(attempts).toBe(3);
    });

    it('do not use the signature of another enclave', async () => {
      const impostor = await FakeEnclave.create();
      respondInEnclave(request => impostor.signFinalization(request));
      expect(await getFailure(addAndLookUp())).toMatchObject({ code: 'lookup-failed', retry: 'after-error' });
    });

    it('do not use the signature of another withdrawal', async () => {
      respondInEnclave(request =>
        oxide.enclave.signFinalization({
          ...request,
          params: { ...request.params, messageHash: Fr.random().toString() },
        }),
      );
      expect(await getFailure(addAndLookUp())).toMatchObject({ code: 'lookup-failed', retry: 'after-error' });
    });

    it('do not log what an enclave chose without cleaning it', async () => {
      respondInEnclave(() => jsonStringify({ ok: false, error: 'no\n\u001b[31mfunds' }));
      const { message } = await getFailure(addAndLookUp());
      expect(message).toMatch(/no\?\?\[31mfunds$/);
    });

    it('ask for its keys each time if they cannot encrypt', async () => {
      const encPubKeyX = Buffer32.ZERO;
      const keys = { ...oxide.enclave.keys, encPubKeyX };
      await oxide.register(keys);
      const userData = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, key.toString()]));
      server.respond = (_, res) => res.end(frame({ ok: true, result: { attestation: '', userData } }));
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      for (let i = 0; i < 2; i++) {
        expect(await getFailure(lookUp(candidate))).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
      }
      expect(getMethods()).toEqual(['attest', 'attest']);
    });

    it.each<[string, RequestListener]>([
      ['a status that is not of its router', (_, res) => res.writeHead(404).end()],
      ['a redirect', (_, res) => res.writeHead(302, { location: 'https://fleet.two.test/' }).end()],
      ['a compressed answer', (_, res) => res.writeHead(200, { 'content-encoding': 'gzip' }).end('x')],
    ])('try again later after %s', async (_, respond) => {
      server.respond = respond;
      const { retry, details } = await getFailure(addAndLookUp());
      expect(retry).toBe('after-error');
      expect(details.retryAfterMs).toBeGreaterThanOrEqual(60_000);
    });

    it('do nothing else once the lookup ends', async () => {
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      const getL1State = jest.fn(getState);
      handler = createHandler({ getL1State });
      const lookup = await prepare(candidate);
      stopping.abort(new Error('stopped'));
      await expect(handler.lookUp(lookup)).rejects.toThrow('stopped');
      expect(getL1State).not.toHaveBeenCalled();
      expect(server.requests).toEqual([]);
    });

    it('wait at most as long as the operator says', async () => {
      const config = { attestationTimeoutMs: 1000, finalizationTimeoutMs: 1000 };
      handler = createHandler({ config });
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      server.respond = () => {};
      const timeout = { code: 'lookup-failed', retry: 'after-error', message: expect.stringContaining('timeout') };
      expect(await getFailure(lookUp(candidate))).toMatchObject(timeout);
      respondToFinalization(() => {});
      expect(await getFailure(lookUp(candidate))).toMatchObject(timeout);
      expect(getMethods()).toEqual(['attest', 'attest', 'finalize']);
    });

    it('stop once they have no attempts left', async () => {
      attempts = DEFAULT_OUTBOUND_LIMITS.maxAttempts - 1;
      const candidate = await addWithdrawal();
      await oxideChain.prove(l1);
      expect(await getFailure(lookUp(candidate))).toMatchObject({ code: 'lookup-failed', retry: 'never' });
      expect(getMethods()).toEqual(['attest']);
    });

    it('leave places for other fleets', async () => {
      const slow = await timesAsync(3, () => addWithdrawal());
      const fast = await addWithdrawal(other, OTHER_FLEET_URL);
      await oxideChain.prove(l1);
      server.respond = () => {};
      const lookUpFrom = async (app: number, candidate: RelayCandidate) => {
        const { request, ...lookup } = await prepare(candidate);
        const core = { ...request.core, app: AztecAddress.fromNumberUnsafe(app) };
        return handler.lookUp({ ...lookup, request: { ...request, core } });
      };
      const waiting = [slow[0], slow[1]].map((candidate, app) => lookUpFrom(app, candidate).catch(err => err));
      await retryFastUntil(() => server.requests.length === 2, 'the requests');
      const busy = { message: expect.stringContaining('busy'), retry: 'after-error' };
      expect(await getFailure(lookUpFrom(2, slow[2]))).toMatchObject(busy);
      await lookUpFrom(2, fast);
      stopping.abort();
      await Promise.all(waiting);
    });
  });

  describe('with an enclave that worked before', () => {
    let next: RelayCandidate;

    const respondOnce = (respond: RequestListener) => {
      const respondAsFleet = oxide.createResponder(server);
      respondToFinalization((req, res) => {
        server.respond = respondAsFleet;
        respond(req, res);
      });
    };

    beforeEach(async () => {
      const first = await addWithdrawal();
      next = await addWithdrawal();
      await oxideChain.prove(l1);
      await lookUp(first);
      server.requests.length = 0;
    });

    it('do not ask for its keys again', async () => {
      await lookUp(next);
      expect(getMethods()).toEqual(['finalize']);
    });

    it('ask for them after a while', async () => {
      dateProvider.advanceTime(3600);
      await lookUp(next);
      expect(getMethods()).toEqual(['attest', 'finalize']);
    });

    it('do not forget it because of a portal of a stranger at the same URL', async () => {
      const candidate = await addWithdrawal(other);
      await oxideChain.prove(l1);
      expect(await getFailure(lookUp(candidate))).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
      await lookUp(next);
      expect(getMethods()).toEqual(['attest', 'finalize']);
    });

    it('do not use it once the registry does not have it', async () => {
      await oxide.register(oxide.enclave.keys, false);
      expect(await getFailure(lookUp(next))).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
      expect(getMethods()).toEqual(['attest']);
    });

    it('try another one if the fleet no longer has it', async () => {
      respondOnce(respondAsRouter(404, 'tee-unknown'));
      expect(await getFailure(lookUp(next))).toMatchObject({ code: 'lookup-failed', retry: 'after-error' });
      await lookUp(next);
      expect(getMethods()).toEqual(['finalize', 'attest', 'finalize']);
    });

    it('try it again if it did not answer, and then another one', async () => {
      respondToFinalization(respondAsRouter(502, 'tee-unreachable'));
      await getFailure(lookUp(next));
      await getFailure(lookUp(next));
      await getFailure(lookUp(next));
      expect(getMethods()).toEqual(['finalize', 'finalize', 'attest', 'finalize']);
    });

    it('try another one if it refuses to sign', async () => {
      const respondAsFleet = oxide.createResponder(server);
      respondInEnclave(() => jsonStringify({ ok: false, error: 'exhausted' }));
      expect(await getFailure(lookUp(next))).toMatchObject({ code: 'lookup-failed', retry: 'after-error' });
      server.respond = respondAsFleet;
      await lookUp(next);
      expect(getMethods()).toEqual(['finalize', 'attest', 'finalize']);
    });

    it('wait for a fleet that has none', async () => {
      respondOnce(respondAsRouter(503, 'no-tee-routable'));
      const { retry, details } = await getFailure(lookUp(next));
      expect(retry).toBe('after-error');
      expect(details).toMatchObject({ retryAfterMs: expect.any(Number) });
      expect(details.retryAfterMs).toBeGreaterThanOrEqual(60_000);
    });
  });

  it('can be in the transaction with the most effects', async () => {
    const candidate = await addWithdrawal();
    const tx = chain.getTx(BlockNumber(1));
    const { txHash, l2ToL1Msgs, privateLogs } = tx.data;
    const full = await TxEffect.random({ maxEffects: Number.MAX_SAFE_INTEGER });
    tx.data = TxEffect.from({
      ...full,
      txHash,
      l2ToL1Msgs: [...l2ToL1Msgs, ...full.l2ToL1Msgs.slice(l2ToL1Msgs.length)],
      privateLogs: [...privateLogs, ...full.privateLogs.slice(privateLogs.length)],
    });
    await oxideChain.prove(l1);
    const { args } = await lookUp(candidate);
    await withdraw(candidate, args);
    // Every value that depends on the transaction is as long as it can be, so no request is much larger.
    expect(server.requests[1].bytes.length).toBeLessThan(512 * 1024);
  });
});

/** Encodes a message as fleets do. */
function frame(message: object): Buffer {
  const body = Buffer.from(jsonStringify(message));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}
