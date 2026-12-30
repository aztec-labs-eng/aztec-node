import { OutboxContract } from '@aztec-labs/ethereum/contracts';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { RelayResolverMockAbi, RelayResolverMockBytecode } from '@aztec-labs/l1-contracts.js';
import {
  type ExecutionPayload,
  type LookupInputs,
  type MessageReference,
  RelayFlag,
  RelayPayloadType,
  encodeResolverCalldata,
  encodeServerRequest,
} from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import type { RequestListener } from 'http';
import {
  type Hex,
  RpcRequestError,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeErrorResult,
  parseAbiParameters,
} from 'viem';

import { AllowedHosts } from './allowed-hosts.js';
import type { ArgsHandler, ArgsLookup } from './args-handler.js';
import { createArgsLookups } from './args-lookups.js';
import { RelayCallAssembler } from './call-assembler.js';
import { HttpHandler } from './http-handler.js';
import { CanonicalL1State } from './l1-state.js';
import { DEFAULT_OUTBOUND_LIMITS, OutboundClient } from './outbound-client.js';
import type { OxideHandlerDeps } from './oxide-handler.js';
import { RelayRejectedError, type RelayResult } from './rejection.js';
import type { RelayCandidate } from './request.js';
import { L1ResolverHandler } from './resolver-handler.js';
import { FakeAppServer, createTestConnector } from './test/fake_app_server.js';
import { TestL2Chain } from './test/l2_chain.js';
import { makeExecutionPolicy } from './test/policy.js';
import { makeLongContract, makeRawContract } from './test/raw_contract.js';
import { type RelayL1, startRelayL1 } from './test/relay_l1.js';
import { makeExecutionPayload } from './test/requests.js';

const DAY = 24n * 3600n;
const URL = 'https://app.one.test/quote?pair=a%2Fb';

describe('handlers of arguments', () => {
  let l1: RelayL1;
  let snapshot: Hex;
  let resolver: EthAddress;
  let chain: TestL2Chain;
  let assembler: RelayCallAssembler;
  let deadline: bigint;

  let server: FakeAppServer;
  let attempts: number;
  /** The hosts of the connections, in order. */
  let reachedHosts: string[];
  let client: OutboundClient;
  let stopping: AbortController;

  const getState = () => CanonicalL1State.latest(l1.publicClient, l1.contracts, 12);

  const makePayload = (overrides: Partial<ExecutionPayload> = {}): ExecutionPayload => ({
    ...makeExecutionPayload(),
    payloadType: RelayPayloadType.L1_RESOLVER,
    flags: RelayFlag.RESOLVED_ARGS,
    handlerData: resolver.toBuffer(),
    ...overrides,
  });

  const makeHttpPayload = (url = URL) =>
    makePayload({ payloadType: RelayPayloadType.PLAIN_HTTP, handlerData: Buffer.from(url) });

  const addRequest = (payload = makePayload(), messages: Fr[] = [], maxArgsLen = 4096) =>
    chain.addRequest(l1.deployment, payload, { deadline, maxArgsLen, maxTotalGasLimit: 900_000 }, messages);

  const getInputs = async (candidate: RelayCandidate): Promise<LookupInputs> =>
    getValue(await assembler.prepareLookup(candidate, await getState())).inputs;

  const getValue = <T>(result: RelayResult<T>): T => {
    if (result.status === 'rejected') {
      throw new Error(`Rejected: ${JSON.stringify(result.rejection)}`);
    }
    return result.value;
  };

  const getArgs = async (handler: ArgsHandler, lookup: ArgsLookup): Promise<Buffer> =>
    (await handler.lookUp(lookup)).args;

  const lookUp = async (payload: ExecutionPayload, handler: ArgsHandler): Promise<Buffer> => {
    const candidate = addRequest(payload);
    const state = await getState();
    const { inputs } = getValue(await assembler.prepareLookup(candidate, state));
    return getArgs(handler, { request: candidate.request, inputs, state, signal: stopping.signal });
  };
  const askServer = (url?: string) => lookUp(makeHttpPayload(url), new HttpHandler(client));
  const askResolver = (overrides?: Partial<ExecutionPayload>) =>
    lookUp(makePayload(overrides), new L1ResolverHandler(client));

  const getFailure = async (result: Promise<Buffer>): Promise<RelayRejectedError> => {
    const err = await result.then(
      () => undefined,
      err => err,
    );
    expect(err).toBeInstanceOf(RelayRejectedError);
    return err;
  };

  const respondWith =
    (body: string, status = 200, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
    (_: unknown, res: Parameters<RequestListener>[1]) =>
      res.writeHead(status, headers).end(body);

  const setGateways = async (urls: string[], lookups = 1) => {
    const hash = await l1.client.writeContract({
      address: resolver.toString(),
      abi: RelayResolverMockAbi,
      functionName: 'setGateways',
      args: [urls, BigInt(lookups)],
    });
    await l1.client.waitForTransactionReceipt({ hash });
  };

  /** Replaces the resolver with one that answers every call with the same data. */
  const setResolverCode = (code: Hex) => l1.cheatCodes.etch(resolver, code);

  /** Makes the resolver ask for data in a way that depends on the calldata that it is going to get. */
  const askWithLookup = async (
    makeLookup: (query: Hex) => { sender?: Hex; urls?: string[]; callData?: Hex },
    handler: ArgsHandler = new L1ResolverHandler(client),
  ) => {
    const candidate = addRequest();
    const inputs = await getInputs(candidate);
    const query = encodeResolverCalldata(inputs);
    const { sender = resolver.toString(), urls = [URL], callData = query } = makeLookup(query);
    const error = encodeErrorResult({
      abi: RelayResolverMockAbi,
      errorName: 'OffchainLookup',
      args: [sender, urls, callData, '0x11223344', '0x'],
    });
    await setResolverCode(makeRawContract('failure', error));
    const { request } = candidate;
    return getArgs(handler, { request, inputs, state: await getState(), signal: stopping.signal });
  };

  const decodeResponses = (result: Buffer) =>
    decodeAbiParameters(parseAbiParameters('uint256 blockNumber, bytes responses'), result);

  beforeAll(async () => {
    l1 = await startRelayL1();
    server = await FakeAppServer.start();
  });

  beforeEach(async () => {
    snapshot = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
    const hash = await l1.client.deployContract({ abi: RelayResolverMockAbi, bytecode: RelayResolverMockBytecode });
    const { contractAddress } = await l1.client.waitForTransactionReceipt({ hash });
    resolver = EthAddress.fromString(contractAddress!);
    chain = new TestL2Chain(new OutboxContract(l1.client, l1.contracts.outbox));
    const { deployment, contracts } = l1;
    assembler = new RelayCallAssembler(chain, EthAddress.random(), { ...deployment, rollupAddress: contracts.rollup });
    deadline = (await l1.client.getBlock()).timestamp + DAY;

    server.requests.length = 0;
    server.respond = respondWith('{"data":"0xabcd"}');
    attempts = 0;
    reachedHosts = [];
    stopping = new AbortController();
    client = createClient();
  });

  const getClientDeps = () => ({
    tracker: {
      requests: {
        recordLookupAttempt: (_: Fr, limit: number) => Promise.resolve(attempts < limit ? ++attempts : undefined),
      },
    },
    limits: { ...DEFAULT_OUTBOUND_LIMITS, destinationBurst: 100 },
    connect: createTestConnector(hostname => {
      reachedHosts.push(hostname);
      return server;
    }),
  });

  const createClient = (allowedHosts = AllowedHosts.ALL) => new OutboundClient({ ...getClientDeps(), allowedHosts });

  afterEach(async () => {
    await l1.cheatCodes.rpcCall('evm_revert', [snapshot]);
  });

  afterAll(async () => {
    await server?.stop();
    await l1?.anvil.stop();
  });

  describe('inputs', () => {
    it('say where the request and its messages are', async () => {
      const [own, other] = [Fr.random(), Fr.random()].map(hash => new Fr(hash.toBigInt() >> 8n));
      const otherTx = chain.addTx([new Fr(1), other]);
      const messages: MessageReference[] = [{ hash: own }, { hash: other, txHash: otherTx.data.txHash }];
      const flags = RelayFlag.RESOLVED_ARGS | RelayFlag.WITNESSES | RelayFlag.REQUIRE_PROVEN;
      const candidate = addRequest(makePayload({ flags, messages }), [new Fr(2), own]);
      await chain.prove(l1.rollupCheatCodes);
      await l1.cheatCodes.evmMine();

      const { request, payload } = candidate;
      const { context, ...inputs } = await getInputs(candidate);
      const requestTx = {
        txHash: request.txHash,
        txIndexInBlock: 0,
        blockHash: (await chain.getTxEffect(request.txHash))!.l2BlockHash,
        blockNumber: 2,
        checkpointNumber: 2,
        slot: 2n,
        epoch: 1n,
      };
      expect(context).toEqual({
        relayRequestId: request.id,
        app: request.core.app,
        salt: request.core.salt,
        deadline,
        maxArgsLen: 4096,
        l1ChainId: BigInt(l1.deployment.l1ChainId),
        rollup: l1.contracts.rollup,
        rollupVersion: l1.deployment.rollupVersion,
        executor: EthAddress.fromString(l1.executor),
        requestTx,
      });
      const blockHash = otherTx.l2BlockHash;
      const sourceTx = { txHash: otherTx.data.txHash, blockHash, blockNumber: 1, checkpointNumber: 1 };
      expect(inputs.payload).toEqual(payload);
      // The first message of the transaction of the request is the one of the ledger.
      expect(inputs.messages).toMatchObject([
        { sourceTx: requestTx, messageIndexInTx: 2, witness: { epoch: 3n, numCheckpointsInEpoch: 2n } },
        { sourceTx: { ...sourceTx, txIndexInBlock: 0, slot: 1n, epoch: 0n }, messageIndexInTx: 1 },
      ]);
    });

    it('wait for the blocks that they need', async () => {
      const candidate = addRequest();
      chain.reincludeTx(candidate.request.txHash);
      const result = await assembler.prepareLookup(candidate, await getState());
      expect(result).toMatchObject({ rejection: { code: 'stale', retry: 'new-state' } });

      const message = new Fr(7);
      const flags = RelayFlag.RESOLVED_ARGS | RelayFlag.WITNESSES;
      const unproven = addRequest(makePayload({ flags, messages: [{ hash: message }] }), [message]);
      expect(await assembler.prepareLookup(unproven, await getState())).toMatchObject({
        rejection: { code: 'not-proven', retry: 'when-proven' },
      });
    });

    it('go with a call that has the same witnesses, even if L2 loses a block in the meantime', async () => {
      const message = new Fr(7);
      const flags = RelayFlag.RESOLVED_ARGS | RelayFlag.WITNESSES;
      const candidate = addRequest(makePayload({ flags, messages: [{ hash: message }] }), [message]);
      await chain.prove(l1.rollupCheatCodes);
      await l1.cheatCodes.evmMine();
      const state = await getState();
      const args = Buffer.from([1]);
      const expected = getValue(await assembler.assemble(candidate, state, args));
      const { assemble } = getValue(await assembler.prepareLookup(candidate, state));
      chain.prune(0);
      expect(getValue(await assemble(args))).toEqual(expected);
    });

    it('are not collected if not even empty arguments fit with the witnesses', async () => {
      const message = new Fr(7);
      const flags = RelayFlag.RESOLVED_ARGS | RelayFlag.WITNESSES;
      // Enough for a witness of the least depth, but the one of this message is deeper.
      const candidate = addRequest(makePayload({ flags, messages: [{ hash: message }] }), [message], 32 * 16);
      for (let i = 0; i < 20; i++) {
        chain.addTx([new Fr(100 + i)]);
      }
      await chain.prove(l1.rollupCheatCodes);
      await l1.cheatCodes.evmMine();
      const result = await assembler.prepareLookup(candidate, await getState());
      expect(result).toMatchObject({ rejection: { code: 'invalid-request', reason: 'args_too_long' } });
    });
  });

  describe('with a list of hosts', () => {
    const allow = (...hosts: string[]) => {
      client = createClient(AllowedHosts.fromSetting('RELAYER_ALLOWED_HTTP_HOSTS', hosts));
    };

    it('gives up on a server that is not in it, without an attempt', async () => {
      allow('other.one.test');
      expect(await getFailure(askServer('https://app.one.test/'))).toMatchObject({
        code: 'lookup-failed',
        retry: 'never',
      });
      expect([reachedHosts, attempts]).toEqual([[], 0]);
      await expect(askServer('https://other.one.test/')).resolves.toEqual(Buffer.from('abcd', 'hex'));
    });

    it('skips the gateways that are not in it, and asks the next one', async () => {
      allow('listed.two.test');
      const others = [
        'https://first.one.test/',
        'https://x.listed.two.test/{sender}/{data}',
        'https://LISTED.one.test/',
      ];
      await setGateways([...others, 'https://Listed.two.test/', 'https://last.one.test/']);
      const [, responses] = decodeResponses(await askResolver());
      expect(responses).toBe('0xabcd');
      expect([reachedHosts, attempts]).toEqual([['listed.two.test'], 1]);
    });

    it('waits for other gateways if none is in it, since the contract can change them', async () => {
      allow('listed.two.test');
      await setGateways(['https://first.one.test/', 'https://second.one.test/']);
      const { code, retry, message } = await getFailure(askResolver());
      expect([code, retry]).toEqual(['lookup-failed', 'new-state']);
      expect(message).not.toContain('one.test');
      expect([reachedHosts, attempts]).toEqual([[], 0]);
    });

    it('waits for the gateway that is in it if that one can answer later', async () => {
      allow('listed.two.test');
      server.respond = respondWith('', 503);
      await setGateways(['https://listed.two.test/', 'https://second.one.test/']);
      expect(await getFailure(askResolver())).toMatchObject({ code: 'lookup-failed', retry: 'after-error' });
      expect(reachedHosts).toEqual(['listed.two.test']);
    });
  });

  describe('with some places turned off', () => {
    /** Returns the hosts that get a request from the lookups for a server and for a resolver that needs a gateway. */
    const getReached = async (config: { gateways: boolean; appServers: boolean }) => {
      await setGateways(['https://gateway.two.test/']);
      const lookups = createArgsLookups(
        { l1Resolvers: true, allowedHosts: AllowedHosts.ALL, ...config },
        {
          ...getClientDeps(),
          policy: makeExecutionPolicy(),
          chain: {} as OxideHandlerDeps['chain'],
          outbox: l1.contracts.outbox,
          getL1State: getState,
        },
      );
      for (const payload of [makeHttpPayload('https://app.one.test/'), makePayload()]) {
        const candidate = addRequest(payload);
        const state = await getState();
        const { inputs } = getValue(await assembler.prepareLookup(candidate, state));
        await lookups.run({ request: candidate.request, inputs, state, signal: stopping.signal });
      }
      return reachedHosts;
    };

    it.each([
      { gateways: true, appServers: true, reached: ['app.one.test', 'gateway.two.test'] },
      { gateways: true, appServers: false, reached: ['gateway.two.test'] },
      { gateways: false, appServers: true, reached: ['app.one.test'] },
      { gateways: false, appServers: false, reached: [] },
    ])('only reaches the others: $reached', async ({ reached, ...config }) => {
      await expect(getReached(config)).resolves.toEqual(reached);
    });
  });

  describe('of a server', () => {
    it('sends the inputs once and returns the bytes of the response', async () => {
      const candidate = addRequest(makeHttpPayload());
      const inputs = await getInputs(candidate);
      const lookup = { request: candidate.request, inputs, state: await getState(), signal: stopping.signal };
      await expect(getArgs(new HttpHandler(client), lookup)).resolves.toEqual(Buffer.from('abcd', 'hex'));
      expect(server.requests).toMatchObject([
        { method: 'POST', url: '/quote?pair=a%2Fb', body: encodeServerRequest(inputs) },
      ]);
      expect(server.requests[0].headers['content-type']).toBe('application/json');
    });

    it('accepts empty arguments and parameters in the content type', async () => {
      server.respond = respondWith('{"data":"0x"}', 200, { 'content-type': 'Application/JSON; charset=utf-8' });
      await expect(askServer()).resolves.toHaveLength(0);
    });

    it.each([
      ['a status other than 200', respondWith('{"data":"0x"}', 201)],
      ['no content type', respondWith('{"data":"0x"}', 200, {})],
      ['another content type', respondWith('{"data":"0x"}', 200, { 'content-type': 'text/html' })],
      ['a similar content type', respondWith('{"data":"0x"}', 200, { 'content-type': 'application/jsonp' })],
      ['something that is not JSON', respondWith('0xabcd')],
      ['half a byte', respondWith('{"data":"0xabc"}')],
      ['a redirect', respondWith('', 307, { location: 'https://app.two.test/' })],
      ['a client error', respondWith('{"data":"0x"}', 404)],
      ['more than the request accepts', respondWith(`{"data":"0x${'00'.repeat(4096)}"}`)],
      ['too much', respondWith(`{"data":"0x${'00'.repeat(200_000)}"}`)],
    ])('gives up after %s', async (_, respond) => {
      server.respond = respond;
      expect(await getFailure(askServer())).toMatchObject({ code: 'lookup-failed', retry: 'never' });
      expect(server.requests).toHaveLength(1);
    });

    it.each<Record<string, string>>([{}, { 'content-encoding': 'gzip' }])(
      'waits for a server that does not work, with headers %o',
      async headers => {
        server.respond = respondWith('', 503, { ...headers, 'retry-after': '60' });
        expect(await getFailure(askServer())).toMatchObject({
          code: 'lookup-failed',
          retry: 'after-error',
          details: { retryAfterMs: 60_000 },
        });
      },
    );
  });

  describe('of a resolver', () => {
    it('returns what the contract returns, for the block of the state', async () => {
      const candidate = addRequest();
      const state = await getState();
      const inputs = await getInputs(candidate);
      await l1.cheatCodes.evmMine();
      const { request } = candidate;
      const result = await getArgs(new L1ResolverHandler(client), {
        request,
        inputs,
        state,
        signal: stopping.signal,
      });
      const types = parseAbiParameters('uint256, bytes32, bytes32, bytes, uint256');
      expect(decodeAbiParameters(types, result)).toEqual([
        state.block.number,
        request.id.toString(),
        request.inclusion.blockHash,
        resolver.toString().toLowerCase(),
        0n,
      ]);
      expect(server.requests).toHaveLength(0);
    });

    it('does not let the contract use the gas of a whole block', async () => {
      // Returns the gas that it has left, as bytes.
      await setResolverCode('0x60205f5260206020525a60405260605ff3');
      const { gasLimit } = await l1.client.getBlock();
      expect(BigInt(bufferToHex(await askResolver()))).toBeLessThan((gasLimit * 2n) / 3n);
    });

    it('makes all the calls of a resolution on the same block', async () => {
      await setGateways([URL], 4);
      server.respond = (req, res) => {
        void l1.cheatCodes.evmMine().then(() => respondWith(`{"data":"0x0${server.requests.length}"}`)(req, res));
      };
      const blockNumber = await l1.client.getBlockNumber({ cacheTime: 0 });
      expect(decodeResponses(await askResolver())).toEqual([blockNumber, '0x01020304']);
      expect(await l1.client.getBlockNumber({ cacheTime: 0 })).toBe(blockNumber + 4n);

      // Every gateway gets the calldata of the first call.
      const { data, sender } = JSON.parse(server.requests[0].body);
      expect(data).toMatch(/^0x56a6691e/);
      expect(sender).toBe(resolver.toString());
      expect(server.requests.map(({ body }) => JSON.parse(body))).toEqual(Array(4).fill({ data, sender }));
      expect(server.requests[0]).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' } });
    });

    it('does not ask for data more than four times', async () => {
      await setGateways([URL], 5);
      expect(await getFailure(askResolver())).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
      expect(server.requests).toHaveLength(4);
    });

    it('puts the data in the URL if it has a place for it', async () => {
      await setGateways(['https://app.one.test/{sender}/{data}']);
      expect(decodeResponses(await askResolver())[1]).toBe('0xabcd');
      const [{ method, url, body }] = server.requests;
      expect(method).toBe('GET');
      expect(url.startsWith(`/${resolver}/0x56a6691e`)).toBe(true);
      expect(body).toBe('');
    });

    it('goes on with the next gateway after an error of the server', async () => {
      await setGateways(['https://app.one.test/1', 'http://not-https.one.test', 'https://app.one.test/2']);
      server.respond = (req, res) =>
        req.url === '/1' ? respondWith('', 500)(req, res) : respondWith('{"data":"0x02"}')(req, res);
      expect(decodeResponses(await askResolver())[1]).toBe('0x02');
    });

    it('goes on with the next gateway after a response that is not valid', async () => {
      await setGateways(['https://app.one.test/1', 'https://app.one.test/2', 'https://app.one.test/3']);
      server.respond = (req, res) =>
        ({
          '/1': respondWith('{"data":"0xabc"}'),
          '/2': respondWith('{"data":"0x02"}', 200, { 'content-type': 'text/plain' }),
          '/3': respondWith('{"data":"0x03"}'),
        })[req.url!]!(req, res);
      expect(decodeResponses(await askResolver())[1]).toBe('0x03');
    });

    it('does not go on for long with gateways that cannot be reached', async () => {
      await setGateways([...Array(8).fill('http://not-https.one.test'), URL]);
      expect(await getFailure(askResolver())).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
      expect(server.requests).toEqual([]);
    });

    it('stops after a client error of a gateway', async () => {
      await setGateways(['https://app.one.test/1', 'https://app.one.test/2']);
      server.respond = respondWith('{"message":"no"}', 400);
      expect(await getFailure(askResolver())).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
      expect(server.requests).toHaveLength(1);
    });

    it.each<Record<string, string>>([{}, { 'content-encoding': 'gzip' }])(
      'waits as long as the gateways ask for, with headers %o',
      async headers => {
        await setGateways([URL]);
        server.respond = respondWith('', 503, { ...headers, 'retry-after': '60' });
        expect(await getFailure(askResolver())).toMatchObject({
          retry: 'after-error',
          details: { retryAfterMs: 60_000 },
        });
      },
    );

    it('stops for good without attempts left, also between gateways', async () => {
      await setGateways(Array(8).fill(URL));
      attempts = DEFAULT_OUTBOUND_LIMITS.maxAttempts - 2;
      server.respond = respondWith('', 500);
      expect(await getFailure(askResolver())).toMatchObject({ code: 'lookup-failed', retry: 'never' });
      expect(server.requests).toHaveLength(2);
    });

    it('sends nothing to the gateway of a lookup that is not for its call', async () => {
      const wrongSender = await getFailure(askWithLookup(() => ({ sender: EthAddress.fromNumber(1).toString() })));
      expect(wrongSender).toMatchObject({ code: 'lookup-failed', details: { reason: 'lookup_mismatch' } });
      const longer = await getFailure(askWithLookup(query => ({ callData: `${query}00` })));
      expect(longer).toMatchObject({ code: 'lookup-failed', details: { reason: 'lookup_mismatch' } });
      const changed = await getFailure(askWithLookup(query => ({ callData: `0x00${query.slice(4)}` })));
      expect(changed).toMatchObject({ code: 'lookup-failed', details: { reason: 'lookup_mismatch' } });
      expect(server.requests).toHaveLength(0);
    });

    it('sends nothing to gateways without a client for them', async () => {
      await setGateways([URL]);
      const handler = new L1ResolverHandler(undefined);
      expect(await getFailure(lookUp(makePayload(), handler))).toMatchObject({
        code: 'lookup-failed',
        retry: 'new-state',
      });
      await setGateways([], 0);
      await expect(lookUp(makePayload(), handler)).resolves.not.toHaveLength(0);
    });

    it.each<[string, Hex]>([
      ['has no code', '0x'],
      ['returns nothing', makeRawContract('success', '0x')],
      ['returns something else', makeRawContract('success', '0x1234')],
      ['returns too much', makeLongContract('success', 300_000)],
      ['reverts', makeRawContract('failure', '0x08c379a0')],
      ['reverts with nothing', makeRawContract('failure', '0x')],
      ['reverts with too much', makeLongContract('failure', 300_000)],
      ['reverts with half a lookup', makeRawContract('failure', '0x556f1830')],
      // JUMPDEST, PUSH0, JUMP.
      ['uses all the gas', '0x5b5f56'],
    ])('fails if the contract %s', async (_, code) => {
      await setResolverCode(code);
      expect(await getFailure(askResolver())).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
      expect(server.requests).toHaveLength(0);
    });

    it('takes empty arguments', async () => {
      await setResolverCode(makeRawContract('success', encodeAbiParameters(parseAbiParameters('bytes'), ['0x'])));
      await expect(askResolver()).resolves.toEqual(hexToBuffer('0x'));
    });

    it('stops between calls if the relayer stops', async () => {
      await setGateways([URL], 1);
      const stopsAfterResponse: Pick<OutboundClient, 'send'> = {
        send: async (...args) => {
          const response = await client.send(...args);
          stopping.abort();
          return response;
        },
      };
      await expect(lookUp(makePayload(), new L1ResolverHandler(stopsAfterResponse))).rejects.toThrow('aborted');
      expect(server.requests).toHaveLength(1);
    });

    it('does not take arguments that are longer than the request accepts', async () => {
      const args = `0x${'00'.repeat(4096)}` as const;
      await setResolverCode(makeRawContract('success', encodeAbiParameters(parseAbiParameters('bytes'), [args])));
      expect(await getFailure(askResolver())).toMatchObject({ code: 'lookup-failed', retry: 'new-state' });
    });

    it.each([
      ['does not answer', new Error('L1 is down')],
      ['answers with an error of its own', makeRpcError(-32603, 'Internal error')],
    ])('does not blame the contract if L1 %s', async (_, error) => {
      const candidate = addRequest();
      const inputs = await getInputs(candidate);
      const state = await getState();
      const request = jest.spyOn(l1.publicClient, 'request').mockRejectedValue(error);
      try {
        const lookup = { request: candidate.request, inputs, state, signal: stopping.signal };
        await expect(new L1ResolverHandler(client).lookUp(lookup)).rejects.toBe(error);
      } finally {
        request.mockRestore();
      }
    });

    it('does not blame the contract if its block is no longer in L1', async () => {
      const candidate = addRequest();
      const inputs = await getInputs(candidate);
      const before = await l1.cheatCodes.rpcCall<Hex>('evm_snapshot', []);
      await l1.cheatCodes.evmMine();
      const state = await getState();
      await l1.cheatCodes.rpcCall('evm_revert', [before]);
      const lookup = { request: candidate.request, inputs, state, signal: stopping.signal };
      const failure = await new L1ResolverHandler(client).lookUp(lookup).catch(err => err);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(RelayRejectedError);
    });
  });
});

function makeRpcError(code: number, message: string) {
  return new RpcRequestError({ body: {}, url: 'http://l1', error: { code, message } });
}
