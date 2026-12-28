import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { Timer } from '@aztec-labs/foundation/timer';
import {
  type BuiltRelayRequest,
  type LookupInputs,
  decodeLookupResponse,
  encodeResolverCalldata,
  encodeServerRequest,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import { mock } from 'jest-mock-extended';
import { type Socket, connect } from 'net';

import { computeAnswer } from '../answers.js';
import { buildResolverAnswerRequest, buildServerAnswerRequest } from '../requests.js';
import { type ServerScenario, encodeServerScenario } from '../scenarios.js';
import { RelayTestServer, type RelayTestServerLimits } from './server.js';

const RESOLVER = EthAddress.fromNumber(9);

describe('server of test relay requests', () => {
  const question = Fr.random();
  const answer = computeAnswer(question.toString());
  let server: RelayTestServer;
  let log: ReturnType<typeof mock<Logger>>;
  let port: number;
  let sockets: Socket[];

  const start = async (limits?: Partial<RelayTestServerLimits>) => {
    await server?.stop();
    log = mock<Logger>();
    server = new RelayTestServer({ port: 0, host: '127.0.0.1' }, log, limits);
    port = await server.start();
  };

  beforeEach(async () => {
    sockets = [];
    await start();
  });

  afterEach(async () => {
    sockets.forEach(socket => socket.destroy());
    await server.stop();
  });

  /** Returns what relayers send for a question, as the server of the request or as the gateway of its resolver. */
  const makeBody = (type: 'server' | 'gateway' = 'server', salt = Fr.random()): string => {
    const context = {
      deployment: {
        l1ChainId: 1,
        rollupVersion: 6,
        ledger: AztecAddress.fromBigIntUnsafe(3n),
        vault: EthAddress.fromNumber(2),
      },
      app: AztecAddress.fromBigIntUnsafe(4n),
      salt,
      anchorTimestamp: 1000n,
    };
    const terms = { maxAztecPerGas: 10n, maxPriorityAztecPerGas: 1n, relayTip: 200n, deadline: 2000n };
    const params = { answers: EthAddress.fromNumber(8), question, scenario: 'ok' } as const;
    if (type === 'server') {
      const request = buildServerAnswerRequest(context, { ...params, serverHost: 'relay.test' }, terms);
      return encodeServerRequest(makeInputs(request));
    }
    const request = buildResolverAnswerRequest(context, { ...params, resolver: RESOLVER }, terms);
    return JSON.stringify({ data: encodeResolverCalldata(makeInputs(request)), sender: RESOLVER.toString() });
  };

  const makeInputs = ({ payload, core, id, terms }: BuiltRelayRequest): LookupInputs => ({
    payload: payload!,
    context: {
      relayRequestId: id,
      app: core.app,
      salt: core.salt,
      deadline: terms.deadline,
      maxArgsLen: terms.maxArgsLen,
      l1ChainId: 1n,
      rollup: EthAddress.fromNumber(5),
      rollupVersion: 6,
      executor: EthAddress.fromNumber(7),
      requestTx: {
        txHash: TxHash.random(),
        txIndexInBlock: 0,
        blockHash: BlockHash.random(),
        blockNumber: 1,
        checkpointNumber: 1,
        slot: 1n,
        epoch: 0n,
      },
    },
    messages: [],
  });

  const post = (path: string, body: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      ...init,
    });
  const ask = (scenario: ServerScenario, body = makeBody()) => post(`/${encodeServerScenario(scenario)}`, body);
  const readAnswer = async (response: Response) =>
    bufferToHex(decodeLookupResponse(Buffer.from(await response.arrayBuffer())));

  /** Sends bytes as they are, and returns what the server answers until it closes the connection. */
  const sendRaw = async (text: string): Promise<string> => {
    const socket = connect(port, '127.0.0.1');
    sockets.push(socket);
    socket.write(text);
    const chunks: Buffer[] = [];
    for await (const chunk of socket) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString();
  };

  it.each(['server', 'gateway'] as const)('answers the question of a request as its %s', async type => {
    const response = await ask('ok', makeBody(type));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await readAnswer(response)).toBe(answer);
  });

  it('ignores the zeros that make a URL long enough', async () => {
    expect(await readAnswer(await post(`/${'0'.repeat(70)}/${encodeServerScenario('ok')}`, makeBody()))).toBe(answer);
  });

  it('answers after a delay', async () => {
    const timer = new Timer();
    expect(await readAnswer(await ask('delay-300'))).toBe(answer);
    expect(timer.ms()).toBeGreaterThan(280);
  });

  it.each(['server', 'gateway'] as const)(
    'fails as many times as it is told as the %s, for each request',
    async type => {
      const [first, second] = times(2, () => makeBody(type));
      const getStatus = async (body: string) => (await ask('fail-2', body)).status;
      expect(await getStatus(first)).toBe(503);
      expect(await getStatus(second)).toBe(503);
      expect(await getStatus(first)).toBe(503);
      expect(await readAnswer(await ask('fail-2', first))).toBe(answer);
      expect(await readAnswer(await ask('fail-2', first))).toBe(answer);
      expect(await getStatus(second)).toBe(503);
      expect((await ask('fail-1', first)).status).toBe(503);
    },
  );

  it('only remembers the failures of the last requests', async () => {
    await start({ maxTrackedRequests: 2 });
    const [first, ...others] = times(3, () => makeBody());
    expect((await ask('fail-1', first)).status).toBe(503);
    expect((await ask('fail-1', first)).status).toBe(200);
    for (const body of others) {
      expect((await ask('fail-1', body)).status).toBe(503);
    }
    expect((await ask('fail-1', first)).status).toBe(503);
  });

  it.each([
    ['another method', 'GET', '/ok', undefined, 405],
    ['no scenario', 'POST', '/', '{}', 404],
    ['an unknown scenario', 'POST', '/unknown', '{}', 404],
    ['too many failures', 'POST', '/fail-11', '{}', 404],
    ['another directory', 'POST', '/a/ok', '{}', 404],
    ['a longer path', 'POST', '//ok/ok', '{}', 404],
    ['a long URL', 'POST', `/ok?${'0'.repeat(300)}`, '{}', 414],
    ['no body', 'POST', '/ok', '', 400],
    ['a body that is not JSON', 'POST', '/ok', '{', 400],
    ['no calldata', 'POST', '/ok', '{"data":"0x","sender":"0x"}', 400],
    ['calldata of another function', 'POST', '/ok', `{"data":"0x${'ab'.repeat(100_000)}","sender":"0x"}`, 400],
    ['no question', 'POST', '/ok', '{"version":1,"payload":{"fixedArgs":"0x"},"context":{"relayRequestId":"0x"}}', 400],
  ])('rejects a request with %s', async (_, method, path, body, status) => {
    const response = await post(path, body ?? '', { method, body });
    expect(response.status).toBe(status);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('only takes JSON', async () => {
    const response = await post('/ok', makeBody(), { headers: { 'content-type': 'text/plain' } });
    expect(response.status).toBe(415);
  });

  it('rejects a body over the limit before it has all of it', async () => {
    const head = 'POST /ok HTTP/1.1\r\nhost: a\r\ncontent-type: application/json\r\n';
    expect(await sendRaw(`${head}content-length: 262145\r\n\r\n`)).toMatch(/^HTTP\/1.1 413 /);
    const chunk = `40000\r\n${'0'.repeat(0x40000)}\r\n`;
    expect(await sendRaw(`${head}transfer-encoding: chunked\r\n\r\n${chunk}1\r\n0\r\n`)).toMatch(/^HTTP\/1.1 413 /);
  });

  it('does not wait for a client that stops sending', async () => {
    await start({ requestTimeoutMs: 200 });
    const head = 'POST /ok HTTP/1.1\r\nhost: a\r\ncontent-type: application/json\r\ncontent-length: 10\r\n\r\n';
    expect(await sendRaw(`${head}123`)).toMatch(/^HTTP\/1.1 408 /);
    expect(await sendRaw('POST /ok HTTP/1.1\r\n')).toMatch(/^HTTP\/1.1 408 /);
  });

  it('takes a limited number of requests at once, and always says that it is healthy', async () => {
    await start({ maxConcurrentRequests: 2 });
    const leaving = new AbortController();
    const waiting = times(2, () =>
      post('/delay-10000', makeBody(), { signal: leaving.signal }).then(
        () => 'answered',
        () => 'left',
      ),
    );
    await retryFastUntil(async () => (await ask('ok')).status === 503, 'server is busy');
    expect((await post('/health', '', { method: 'GET', body: undefined })).status).toBe(200);

    leaving.abort();
    expect(await Promise.all(waiting)).toEqual(['left', 'left']);
    await retryFastUntil(async () => (await ask('ok')).status === 200, 'server is free');
    expect(log.error).not.toHaveBeenCalled();
  });

  it('stops without waiting for a delay', async () => {
    const waiting = ask('delay-10000').catch(() => 'closed');
    await retryFastUntil(async () => (await ask('ok')).status === 200, 'server answers');
    const timer = new Timer();
    await server.stop();
    expect(await waiting).toBe('closed');
    expect(timer.ms()).toBeLessThan(5000);
  });

  it('does not log what clients send', async () => {
    const secret = 'do-not-log-this';
    await post(`/ok?${secret}`, makeBody().replace('"version"', `"${secret}":1,"version"`));
    await post(`/${secret}`, makeBody());
    await post('/ok', secret);
    await retryFastUntil(() => log.info.mock.calls.length > 1, 'request logged');
    const lines = [log.error, log.warn, log.info, log.verbose, log.debug].flatMap(({ mock }) => mock.calls);
    expect(lines.length).toBeGreaterThan(1);
    expect(JSON.stringify(lines)).not.toContain(secret);
    expect(JSON.stringify(lines)).not.toContain(question.toString().slice(2));
  });
});
