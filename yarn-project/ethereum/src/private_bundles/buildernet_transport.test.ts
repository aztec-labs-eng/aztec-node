import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { inspect } from '@aztec-labs/foundation/inspect';
import { ManualDateProvider, elapsed } from '@aztec-labs/foundation/timer';
import { type Hex, keccak256, numberToHex, recoverMessageAddress, stringToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { TEST_EXIT_DATA, TEST_PROOF_DATA, signBundleTransaction } from '../test/bundle_transactions.js';
import { type BuilderAnswer, type BundleRequest, FakeBundleBuilder } from '../test/fake_bundle_builder.js';
import { BuilderNetTransport } from './buildernet_transport.js';
import type { BundledTransaction } from './bundle.js';
import { RecordedL1Bundle } from './l1_bundle_journal.js';

const NOW_MS = 1_700_000_000_000;

describe('BuilderNetTransport', () => {
  const authKey = generatePrivateKey();
  const accountKeys = [1, 2, 3].map(() => generatePrivateKey());
  const accounts = accountKeys.map(key => privateKeyToAccount(key));

  let builder: FakeBundleBuilder;
  let transport: BuilderNetTransport;
  let signed: { hash: Hex; serializedTransaction: Hex }[];

  beforeEach(async () => {
    builder = await FakeBundleBuilder.start();
    transport = makeTransport(builder.url);
    signed = await Promise.all(
      accounts.map((account, i) =>
        signBundleTransaction(account, { data: i === 0 ? TEST_PROOF_DATA : TEST_EXIT_DATA, nonce: i }),
      ),
    );
  });

  afterEach(() => builder.stop());

  const makeTransport = (url: string) =>
    new BuilderNetTransport({
      url: new SecretValue(url),
      authKey: new SecretValue(authKey),
      dateProvider: new ManualDateProvider(NOW_MS),
    });

  /** @param extraBytes - Makes the last transaction longer. */
  const makeBundle = (extraBytes = 0, targetBlockNumber = 0x1361bd3n) =>
    new RecordedL1Bundle(
      {
        id: 'bundle',
        l1ChainId: 1,
        provider: 'test',
        targetBlockNumber,
        transactions: signed.map(
          ({ hash }, i): BundledTransaction => ({
            role: i === 0 ? 'proof' : 'exit',
            hash,
            sender: EthAddress.fromString(accounts[i].address),
            nonce: i,
            gasLimit: 1n,
            maxFeePerGas: 1n,
            maxPriorityFeePerGas: 1n,
            maxSpend: 1n,
            state: { type: 'pending' },
          }),
        ),
      },
      signed.map(
        ({ serializedTransaction }, i): Hex =>
          i === signed.length - 1 ? `${serializedTransaction}${'00'.repeat(extraBytes)}` : serializedTransaction,
      ),
    );

  const submit = (timeLeftMs = 12_000, signal?: AbortSignal) =>
    transport.submit(makeBundle(), { targetTimeMs: NOW_MS + timeLeftMs, signal });

  it('asks for one block, with the exits as the only ones that can be dropped and none that can revert', async () => {
    const [proof, ...exits] = signed;
    const delivery = await submit();
    expect(delivery).toEqual({ status: 'accepted', bundleHash: keccak256(stringToHex(builder.requests[0].body)) });
    expect(JSON.parse(builder.requests[0].body)).toEqual({
      jsonrpc: '2.0',
      id: expect.any(Number),
      method: 'eth_sendBundle',
      params: [
        {
          txs: [proof, ...exits].map(tx => tx.serializedTransaction),
          blockNumber: '0x1361bd3',
          droppingTxHashes: exits.map(({ hash }) => hash),
        },
      ],
    });
  });

  it('signs each request with its own key', async () => {
    await submit();
    await submit();
    expect(builder.requests).toHaveLength(2);
    for (const { body, headers } of builder.requests) {
      const [address, signature] = String(headers['x-flashbots-signature']).split(':') as [Hex, Hex];
      expect(address).toEqual(privateKeyToAccount(authKey).address);
      await expect(recoverMessageAddress({ message: keccak256(stringToHex(body)), signature })).resolves.toBe(address);
    }
  });

  const error = (code: number, status: number) => ({
    status,
    body: { jsonrpc: '2.0', id: 1, error: { code, message: 'no' } },
  });
  const bundleHash = numberToHex(7, { size: 32 });

  it.each<[string, BuilderAnswer]>([
    ['does not have the method', error(-32601, 404)],
    ['is an ordinary RPC', error(-32601, 200)],
    ['finds the parameters not valid', error(-32602, 400)],
    ['cannot read the request', { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700 } } }],
    ['does not accept the signature', error(-32603, 400)],
    ['filters the bundle', error(-32603, 403)],
  ])('is refused if the endpoint %s', async (_name, answer) => {
    builder.answer = () => answer;
    await expect(submit()).resolves.toMatchObject({ status: 'refused' });
    expect(builder.requests).toHaveLength(1);
  });

  it.each<[string, BuilderAnswer]>([
    ['has a fault', error(-32603, 500)],
    ['has a fault without its status', error(-32603, 200)],
    ['fails behind a proxy that repeats an error', error(-32602, 502)],
    ['has an error of its own', error(-32000, 200)],
    ['has too many requests', error(-32603, 429)],
    ['has too many requests and repeats an error', error(-32602, 429)],
    ['has too many requests and answers with text', { status: 429, body: 'slow down' }],
    ['is not found', { status: 404, body: '<html>' }],
    ['answers for another request', { body: { id: 1000, result: { bundleHash } } }],
    ['refuses another request', { body: { id: 1000, error: { code: -32602, message: '' } } }],
    ['answers with a failure and a hash', { status: 500, body: { id: 1, result: { bundleHash } } }],
    ['answers without a hash', { body: { id: 1, result: null } }],
    ['answers with something else', { body: { id: 1, result: { bundleHash: '0x12' } } }],
    ['answers both', { body: { id: 1, result: { bundleHash }, error: { code: -32602, message: '' } } }],
    ['answers with a list', { body: [{ id: 1, result: { bundleHash } }] }],
    ['answers too much', { body: { id: 1, result: { bundleHash, padding: 'x'.repeat(100_000) } } }],
  ])('is unknown if the endpoint %s', async (_name, answer) => {
    builder.answer = () => answer;
    await expect(submit()).resolves.toMatchObject({ status: 'unknown' });
    expect(builder.requests).toHaveLength(1);
  });

  it('is unknown if there is no answer shortly before the target block', async () => {
    builder.answer = () => undefined;
    const [ms, delivery] = await elapsed(() => submit(1000));
    expect(delivery.status).toEqual('unknown');
    expect(ms).toBeLessThan(1000);
    expect(builder.requests).toHaveLength(1);
  });

  it('is unknown if it cannot connect, or is told to stop during the request', async () => {
    const stopping = new AbortController();
    builder.answer = () => {
      stopping.abort();
      return undefined;
    };
    await expect(submit(12_000, stopping.signal)).resolves.toMatchObject({ status: 'unknown' });
    await builder.stop();
    await expect(submit()).resolves.toMatchObject({ status: 'unknown' });
    builder = await FakeBundleBuilder.start();
  });

  it('sends nothing to another server that the endpoint points to', async () => {
    const elsewhere = await FakeBundleBuilder.start();
    builder.answer = () => ({ status: 307, headers: { location: elsewhere.url }, body: '' });
    await expect(submit()).resolves.toMatchObject({ status: 'unknown' });
    expect(elsewhere.requests).toEqual([]);
    await elsewhere.stop();
  });

  it('does not send a bundle that is late, too large, or stopped', async () => {
    await expect(submit(600)).resolves.toMatchObject({ status: 'refused' });
    await expect(submit(NaN)).resolves.toMatchObject({ status: 'refused' });
    await expect(submit(-1)).resolves.toMatchObject({ status: 'refused' });
    await expect(submit(12_000, AbortSignal.abort())).resolves.toMatchObject({ status: 'refused' });
    await expect(transport.submit(makeBundle(600_000), { targetTimeMs: NOW_MS + 12_000 })).resolves.toMatchObject({
      status: 'refused',
    });
    expect(builder.requests).toEqual([]);
  });

  it('does not send a bundle without a target block, which could be valid for any block', async () => {
    const missing = makeBundle();
    Reflect.deleteProperty(missing.bundle, 'targetBlockNumber');
    for (const bundle of [makeBundle(0, 0n), makeBundle(0, -1n), missing]) {
      await expect(transport.submit(bundle, { targetTimeMs: NOW_MS + 12_000 })).resolves.toEqual({
        status: 'refused',
        reason: 'not sent, since it has no target block',
      });
    }
    expect(builder.requests).toEqual([]);
  });

  it('does not send a bundle if the key that signs requests is of one of its accounts, or signing takes too long', async () => {
    const own = new BuilderNetTransport({
      url: new SecretValue(builder.url),
      authKey: new SecretValue(accountKeys[1]),
    });
    const late = { targetTimeMs: Date.now() + 12_000 };
    await expect(own.submit(makeBundle(), late)).resolves.toMatchObject({ status: 'refused' });

    const dateProvider = new ManualDateProvider(NOW_MS);
    const slow = new BuilderNetTransport({
      url: new SecretValue(builder.url),
      authKey: new SecretValue(authKey),
      dateProvider,
    });
    const submitting = slow.submit(makeBundle(), { targetTimeMs: NOW_MS + 12_000 });
    dateProvider.setTime(NOW_MS + 11_900);
    await expect(submitting).resolves.toMatchObject({ status: 'refused' });
    expect(builder.requests).toEqual([]);
  });

  it('offers a bundle only once, and never says that a second offer was refused', async () => {
    builder.answer = () => undefined;
    const bundle = makeBundle();
    const first = transport.submit(bundle, { targetTimeMs: NOW_MS + 1000 });
    const during = transport.submit(bundle, { targetTimeMs: NOW_MS + 1000 });
    await expect(Promise.all([first, during])).resolves.toMatchObject([{ status: 'unknown' }, { status: 'unknown' }]);
    // The endpoint may have the bundle from the first offer.
    for (const timeLeftMs of [12_000, 0]) {
      await expect(transport.submit(bundle, { targetTimeMs: NOW_MS + timeLeftMs })).resolves.toMatchObject({
        status: 'unknown',
      });
    }
    expect(builder.requests).toHaveLength(1);
  });

  it('has one request at a time', async () => {
    const [first, second] = await Promise.all([submit(), submit()]);
    expect([first.status, second.status]).toEqual(['accepted', 'refused']);
    expect(builder.requests).toHaveLength(1);
    await expect(submit()).resolves.toMatchObject({ status: 'accepted' });
  });

  it('does not reveal the bundle, the URL or its credentials if the endpoint repeats them', async () => {
    const echoes: ((request: BundleRequest) => string)[] = [
      ({ body }) => body,
      ({ params }) => params[0].txs[1].toUpperCase(),
      ({ headers }) => String(headers['x-flashbots-signature']),
      () => `cannot POST ${new URL(builder.url).pathname.toUpperCase()}`,
      () => builder.url,
      // In parts, or in another form.
      ({ params }) =>
        params[0].txs[1]
          .slice(2)
          .match(/.{1,40}/g)!
          .join(' '),
      ({ headers }) => String(headers['x-flashbots-signature']).split(':')[1].slice(2, 66),
      () => FakeBundleBuilder.API_KEY.replaceAll('-', '%2D'),
    ];
    for (const echo of echoes) {
      for (const status of [400, 500]) {
        builder.answer = request => ({
          status,
          body: { jsonrpc: '2.0', id: request.id, error: { code: -32602, message: echo(request) } },
        });
        const shown = inspect([await submit(), transport]).toLowerCase();
        const { headers } = builder.requests.at(-1)!;
        const secrets = [
          ...signed.map(tx => tx.serializedTransaction.slice(2, 40)),
          String(headers['x-flashbots-signature']).split(':')[1].slice(2, 40),
          FakeBundleBuilder.API_KEY,
          FakeBundleBuilder.API_KEY.replaceAll('-', '%2D'),
          authKey.slice(2),
          '127.0.0.1',
        ];
        secrets.forEach(secret => expect(shown).not.toContain(secret.toLowerCase()));
      }
    }
  });
});
