/* eslint-disable camelcase */
import { times } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { inspect } from '@aztec-labs/foundation/inspect';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { ServerResponse } from 'http';

import {
  ScreeningService,
  type ScreeningServiceConfig,
  ScreeningServiceError,
  type ScreeningServiceLimits,
} from './screening-service.js';
import { FakeScreeningService } from './test/fake_screening_service.js';

const randomAddresses = (count: number) => times(count, () => EthAddress.random().toString());

describe('ScreeningService', () => {
  let server: FakeScreeningService;
  let dateProvider: ManualDateProvider;

  beforeEach(async () => {
    server = await FakeScreeningService.start();
    dateProvider = new ManualDateProvider();
  });

  afterEach(async () => {
    await server.stop();
  });

  const makeService = (config: Partial<ScreeningServiceConfig> = {}, limits: Partial<ScreeningServiceLimits> = {}) =>
    new ScreeningService({ url: new SecretValue(server.url), ...config }, dateProvider, {
      maxAnswersPerRequest: 1000,
      retryDelayMs: 1,
      ...limits,
    });

  /** Returns the error, after looking for secrets in all that can be printed of it. */
  const getError = async (result: Promise<unknown>): Promise<ScreeningServiceError> => {
    const err = await result.then(
      () => undefined,
      err => err,
    );
    expect(err).toBeInstanceOf(ScreeningServiceError);
    const { URL_SECRET, API_KEY } = FakeScreeningService;
    expect(`${inspect(err)} ${err.stack} ${JSON.stringify(err)}`).not.toMatch(
      new RegExp(`${URL_SECRET}|${API_KEY}|127\\.0\\.0\\.1`),
    );
    return err;
  };

  it('asks about each address with a request to the URL as it is', async () => {
    const addresses = randomAddresses(10);
    expect(await makeService().screen('a', addresses)).toMatchObject({ status: 'accepted' });
    expect(server.requests).toHaveLength(10);
    expect([...server.asked].sort()).toEqual([...addresses].sort());
    const { pathname, search } = new URL(server.url);
    for (const { method, path, body, headers } of server.requests) {
      expect({ method, path, fields: Object.keys(body) }).toEqual({
        method: 'POST',
        path: pathname + search,
        fields: ['from'],
      });
      expect(headers).not.toHaveProperty('x-api-key');
    }
  });

  it('sends the key and the other fields if they are set', async () => {
    const [address] = randomAddresses(1);
    const config = { apiKey: new SecretValue(FakeScreeningService.API_KEY), chain: '1', verificationHash: 'x-hash' };
    await makeService(config).screen('a', [address]);
    const [{ body, headers }] = server.requests;
    expect(body).toEqual({ from: address, chain: '1', verification_hash: 'x-hash' });
    expect(headers['x-api-key']).toEqual(FakeScreeningService.API_KEY);
  });

  it('says which address is refused, and does not ask about all the others', async () => {
    const addresses = randomAddresses(50);
    server.refused.add(addresses[3]);
    expect(await makeService().screen('a', addresses)).toEqual({ status: 'refused', address: addresses[3] });
    expect(server.requests.length).toBeLessThan(20);
  });

  it('takes any status 2xx', async () => {
    server.respond = res => server.answer(res, true, 201);
    expect(await makeService().screen('a', randomAddresses(1))).toMatchObject({ status: 'accepted' });
  });

  it.each<{ name: string; respond: (res: ServerResponse) => unknown; requests: number }>([
    { name: 'the text "true"', respond: res => server.answer(res, 'true'), requests: 1 },
    { name: 'the number 1', respond: res => server.answer(res, 1), requests: 1 },
    { name: 'null', respond: res => server.answer(res, null), requests: 1 },
    { name: 'no field', respond: res => res.end('{}'), requests: 1 },
    { name: 'a list', respond: res => res.end('[{"is_compliant":true}]'), requests: 1 },
    { name: 'a prototype', respond: res => res.end('{"__proto__":{"is_compliant":true}}'), requests: 1 },
    { name: 'something that is not JSON', respond: res => res.end('is_compliant: true'), requests: 1 },
    { name: 'nothing', respond: res => res.end(), requests: 1 },
    {
      name: 'too much',
      respond: res => res.end(JSON.stringify({ is_compliant: true, more: 'x'.repeat(1_000_000) })),
      requests: 1,
    },
    { name: 'status 403', respond: res => server.answer(res, true, 403), requests: 1 },
    { name: 'status 500', respond: res => server.answer(res, true, 500), requests: 2 },
    { name: 'status 429', respond: res => server.answer(res, true, 429), requests: 2 },
    { name: 'a closed connection', respond: res => res.destroy(), requests: 2 },
    { name: 'no end', respond: res => res.write('{"is_compliant":true'), requests: 2 },
  ])('does not clear an address with $name', async ({ respond, requests }) => {
    server.respond = respond;
    const config = { apiKey: new SecretValue(FakeScreeningService.API_KEY) };
    await getError(makeService(config, { requestTimeoutMs: 200 }).screen('a', randomAddresses(1)));
    expect(server.requests).toHaveLength(requests);
  });

  it('does not follow a redirect, whatever its body says', async () => {
    const other = await FakeScreeningService.start();
    try {
      server.respond = res => {
        res.setHeader('location', other.url);
        server.answer(res, true, 307);
      };
      await getError(makeService().screen('a', randomAddresses(1)));
      expect(other.requests).toEqual([]);
    } finally {
      await other.stop();
    }
  });

  it('asks again once after a failure', async () => {
    server.respond = res => {
      server.respond = undefined;
      res.destroy();
    };
    expect(await makeService().screen('a', randomAddresses(1))).toMatchObject({ status: 'accepted' });
  });

  it('is not enough that it clears all the addresses except one that it does not answer', async () => {
    const addresses = randomAddresses(20);
    server.respond = (res, { body }) => (body.from === addresses[10] ? res.destroy() : server.answer(res, true));
    await getError(makeService().screen('a', addresses));
  });

  it('has a limit for the whole call, and stops when it is told to', async () => {
    server.respond = () => {};
    const err = await getError(makeService({}, { callTimeoutMs: 100 }).screen('a', randomAddresses(3)));
    expect(err.message).toContain('100ms');

    const stopping = new AbortController();
    server.respond = () => stopping.abort(new Error('Stopping'));
    await expect(makeService().screen('a', randomAddresses(3), stopping.signal)).rejects.toThrow('Stopping');
  });

  it('limits how much it asks at once', async () => {
    server.respond = res => setTimeout(() => server.answer(res, true), 5);
    await makeService({}, { concurrency: 3 }).screen('a', randomAddresses(30));
    expect(server.requests).toHaveLength(30);
    expect(server.maxOpen).toBeLessThanOrEqual(3);
  });

  it('uses an answer for some time, whichever it is', async () => {
    const [good, bad] = randomAddresses(2);
    server.refused.add(bad);
    const service = makeService({}, { answerTtlMs: 60_000 });
    const screenBoth = async () => [await service.screen('a', [good]), await service.screen('b', [bad])];
    const expected = [
      { status: 'accepted', expiresAtMs: dateProvider.now() + 60_000 },
      { status: 'refused', address: bad },
    ];
    expect(await screenBoth()).toEqual(expected);
    dateProvider.advanceTime(59);
    expect(await screenBoth()).toEqual(expected);
    expect(server.requests).toHaveLength(2);

    server.refused.add(good);
    dateProvider.advanceTime(1);
    expect(await service.screen('a', [good])).toEqual({ status: 'refused', address: good });
  });

  it('does not count the answers for a settlement against any execution, and shares them', async () => {
    const service = makeService({}, { maxAnswersPerRequest: 10 });
    const addresses = randomAddresses(10);
    for (let i = 0; i < 3; i++) {
      expect(await service.screen(undefined, randomAddresses(10))).toMatchObject({ status: 'accepted' });
    }
    expect(await service.screen(undefined, addresses)).toMatchObject({ status: 'accepted' });
    const { length } = server.requests;
    expect(await service.screen('a', addresses)).toMatchObject({ status: 'accepted' });
    expect(server.requests).toHaveLength(length);
    expect(await service.screen('a', randomAddresses(10))).toMatchObject({ status: 'accepted' });
  });

  it('tells what it refused, while the answer is good', async () => {
    const service = makeService();
    const [refused, accepted, unknown] = randomAddresses(3);
    server.refused.add(refused);
    await service.screen('a', [accepted]);
    await service.screen('a', [refused]);
    expect([refused, accepted, unknown].map(address => service.isRefused(address))).toEqual([true, false, false]);
    dateProvider.advanceTime(3600);
    expect(service.isRefused(refused)).toBe(false);
  });

  it('does not remember a failure', async () => {
    const [address] = randomAddresses(1);
    const service = makeService();
    server.respond = res => res.end('{}');
    await getError(service.screen('a', [address]));
    server.respond = undefined;
    expect(await service.screen('a', [address])).toMatchObject({ status: 'accepted' });
  });

  it('does not let a relay request use up the service', async () => {
    const service = makeService({}, { maxAnswersPerRequest: 10 });
    expect(await service.screen('a', randomAddresses(8))).toMatchObject({ status: 'accepted' });
    expect(await service.screen('a', randomAddresses(3))).toEqual({ status: 'too-many' });
    expect(server.requests).toHaveLength(8);
    expect(await service.screen('b', randomAddresses(3))).toMatchObject({ status: 'accepted' });
  });

  it('does not count its own failures against a relay request', async () => {
    const service = makeService({}, { maxAnswersPerRequest: 3 });
    server.respond = res => res.end('{}');
    for (let i = 0; i < 5; i++) {
      await getError(service.screen('a', randomAddresses(3)));
    }
    server.respond = undefined;
    expect(await service.screen('a', randomAddresses(3))).toMatchObject({ status: 'accepted' });
  });
});
