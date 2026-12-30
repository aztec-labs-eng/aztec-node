import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { inspect } from '@aztec-labs/foundation/inspect';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { type Hex, keccak256, numberToHex, recoverMessageAddress, stringToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { TEST_EXIT_DATA, TEST_PROOF_DATA, signBundleTransaction, signProposal } from '../test/bundle_transactions.js';
import { type BuilderAnswer, type BundleRequest, FakeBundleBuilder } from '../test/fake_bundle_builder.js';
import type { L1Builder } from './builder_settings.js';
import { BuildersTransport } from './builders_transport.js';
import { type PrivateOffer, RecordedOffer } from './offer.js';
import type { IL1BuilderMetrics, OfferShape } from './transport.js';

const NOW_MS = 1_700_000_000_000;
/** Ends the requests that a builder never answers. */
const REQUEST_TIMEOUT_MS = 1000;

describe('BuildersTransport', () => {
  const authKey = generatePrivateKey();
  const accountKeys = [1, 2, 3].map(() => generatePrivateKey());
  const accounts = accountKeys.map(key => privateKeyToAccount(key));

  let builder: FakeBundleBuilder;
  let transport: BuildersTransport;
  let clock: ManualDateProvider;
  let signed: { hash: Hex; serializedTransaction: Hex }[];

  beforeEach(async () => {
    builder = await FakeBundleBuilder.start();
    clock = new ManualDateProvider(NOW_MS);
    transport = makeTransport(builder.getSettings({ authKey: new SecretValue(authKey) }));
    signed = await Promise.all(
      accounts.map((account, i) =>
        signBundleTransaction(account, { data: i === 0 ? TEST_PROOF_DATA : TEST_EXIT_DATA, nonce: i }),
      ),
    );
  });

  afterEach(() => builder.stop());

  const makeTransport = (...builders: L1Builder[]) =>
    new BuildersTransport(builders, { dateProvider: clock, timeoutMs: REQUEST_TIMEOUT_MS });

  /** @param extraBytes - Makes the last transaction longer. */
  const makeOffer = (overrides: Partial<PrivateOffer> = {}, extraBytes = 0) =>
    new RecordedOffer(
      {
        type: 'proof',
        id: 'bundle',
        endpointIds: ['TEST'],
        targetBlockNumber: 0x1361bd3n,
        transactions: signed.map(({ hash }, i) => ({
          role: i === 0 ? 'proof' : 'exit',
          hash,
          sender: EthAddress.fromString(accounts[i].address),
        })),
        ...overrides,
      },
      signed.map(
        ({ serializedTransaction }, i): Hex =>
          i === signed.length - 1 ? `${serializedTransaction}${'00'.repeat(extraBytes)}` : serializedTransaction,
      ),
    );

  const submit = (timeLeftMs = 12_000, signal?: AbortSignal) =>
    transport.submit(makeOffer(), { targetTimeMs: NOW_MS + timeLeftMs, signal });

  it('asks for one block, with the exits as the only ones that can be dropped and none that can revert', async () => {
    const [proof, ...exits] = signed;
    const delivery = await submit();
    const bundleHash = keccak256(stringToHex(builder.requests[0].body));
    const times = { sentAtMs: NOW_MS, answeredAtMs: NOW_MS };
    expect(delivery).toEqual({
      status: 'accepted',
      stage: 'maybe-sent',
      endpoints: [{ endpointId: 'TEST', status: 'accepted', bundleHash, ...times }],
    });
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

  describe('with refunds', () => {
    let other: FakeBundleBuilder;

    beforeEach(async () => {
      other = await FakeBundleBuilder.start();
    });

    afterEach(() => other.stop());

    /** Offers the same bundle to a builder that takes `refundIdentity` and to one that does not say so. */
    const offerToBoth = async (refundRecipient?: EthAddress) => {
      const settings = [
        builder.getSettings({ id: 'WITH_REFUNDS', refundIdentity: true }),
        other.getSettings({ id: 'OTHER' }),
      ];
      transport = new BuildersTransport(settings, { refundRecipient, dateProvider: clock });
      const offer = makeOffer({ endpointIds: ['WITH_REFUNDS', 'OTHER'] });
      await expect(transport.submit(offer, { targetTimeMs: NOW_MS + 12_000 })).resolves.toMatchObject({
        status: 'accepted',
      });
      await retryFastUntil(() => builder.requests.length + other.requests.length === 2, 'both requests');
      return settings;
    };

    it('asks for them only the builders that can send them to someone else, with a signature of each request', async () => {
      const payee = EthAddress.random();
      const settings = await offerToBoth(payee);
      const [{ refundIdentity, ...bundle }] = builder.bundles;
      expect(EthAddress.fromString(refundIdentity!)).toEqual(payee);
      expect(other.bundles).toEqual([bundle]);
      for (const [i, { body, headers }] of [builder.requests[0], other.requests[0]].entries()) {
        const [address, signature] = String(headers['x-flashbots-signature']).split(':') as [Hex, Hex];
        expect(address).toEqual(privateKeyToAccount(settings[i].authKey.getValue()).address);
        await expect(recoverMessageAddress({ message: keccak256(stringToHex(body)), signature })).resolves.toBe(
          address,
        );
      }
    });

    it('leaves them to the key of the requests if nobody else gets them', async () => {
      await offerToBoth();
      expect(builder.bundles).toEqual(other.bundles);
      expect(builder.bundles[0]).not.toHaveProperty('refundIdentity');
    });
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
    await expect(submit()).resolves.toMatchObject({ status: 'refused', stage: 'maybe-sent' });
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

  it.each([
    ['replacement transaction underpriced', 'replacement-fee'],
    ['Nonce too low', 'nonce'],
    ['no', 'other'],
    [{ data: 'replacement' }, 'other'],
  ])('tells what an endpoint did not like from the message %j', async (message, cause) => {
    for (const status of [400, 500]) {
      builder.answer = ({ id }) => ({ status, body: { jsonrpc: '2.0', id, error: { code: -32602, message } } });
      await expect(submit()).resolves.toMatchObject({ endpoints: [{ cause }] });
    }
  });

  describe('with little time left before the target block', () => {
    it.each([749, 249, 1])('sends the bundle with %i ms left', async timeLeftMs => {
      await expect(submit(timeLeftMs)).resolves.toMatchObject({ status: 'accepted' });
      expect(builder.requests).toHaveLength(1);
    });

    it.each([700, 200, 1])('sends the bundle if there are %i ms left once its request is signed', async timeLeftMs => {
      const submitting = submit(800);
      clock.setTime(NOW_MS + 800 - timeLeftMs);
      await expect(submitting).resolves.toMatchObject({
        status: 'accepted',
        endpoints: [{ sentAtMs: NOW_MS + 800 - timeLeftMs }],
      });
      expect(builder.requests).toHaveLength(1);
    });

    it.each([0, -1])(
      'does not send the bundle if there are %i ms left once its request is signed',
      async timeLeftMs => {
        const offer = makeOffer();
        const submitting = transport.submit(offer, { targetTimeMs: NOW_MS + 800 });
        clock.setTime(NOW_MS + 800 - timeLeftMs);
        await expect(submitting).resolves.toMatchObject({ status: 'refused', stage: 'taken-not-sent', endpoints: [] });
        expect(offer.wasOffered).toBe(true);
        await expect(transport.submit(offer, { targetTimeMs: NOW_MS + 12_000 })).resolves.toMatchObject({
          status: 'unknown',
          stage: 'maybe-sent',
        });
        expect(builder.requests).toEqual([]);
      },
    );

    it('does not send the bundle if it is told to stop while its request is signed', async () => {
      const stopping = new AbortController();
      const submitting = submit(200, stopping.signal);
      stopping.abort();
      await expect(submitting).resolves.toMatchObject({ status: 'refused', stage: 'taken-not-sent', endpoints: [] });
      expect(builder.requests).toEqual([]);
    });

    it('is unknown if there is no answer, since the endpoint may have it', async () => {
      builder.answer = () => undefined;
      await expect(submit(1)).resolves.toMatchObject({ status: 'unknown', endpoints: [{ sentAtMs: NOW_MS }] });
      expect(builder.requests).toHaveLength(1);
    });

    it('still reads an answer that comes after the time of the target block', async () => {
      builder.answer = () => {
        clock.setTime(NOW_MS + 100);
        return error(-32602, 400);
      };
      await expect(submit(1)).resolves.toMatchObject({
        status: 'refused',
        endpoints: [{ sentAtMs: NOW_MS, answeredAtMs: NOW_MS + 100 }],
      });
    });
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
    await expect(submit(0)).resolves.toMatchObject({ status: 'refused', stage: 'untouched' });
    await expect(submit(NaN)).resolves.toMatchObject({ status: 'refused', stage: 'untouched' });
    await expect(submit(-1)).resolves.toMatchObject({ status: 'refused', stage: 'untouched' });
    await expect(submit(12_000, AbortSignal.abort())).resolves.toMatchObject({ status: 'refused', stage: 'untouched' });
    await expect(transport.submit(makeOffer({}, 600_000), { targetTimeMs: NOW_MS + 12_000 })).resolves.toMatchObject({
      status: 'refused',
      stage: 'taken-not-sent',
    });
    expect(builder.requests).toEqual([]);
  });

  it('does not send a bundle without a target block, which could be valid for any block', async () => {
    const missing = makeOffer();
    Reflect.deleteProperty(missing.offer, 'targetBlockNumber');
    for (const bundle of [makeOffer({ targetBlockNumber: 0n }), makeOffer({ targetBlockNumber: -1n }), missing]) {
      await expect(transport.submit(bundle, { targetTimeMs: NOW_MS + 12_000 })).resolves.toMatchObject({
        status: 'refused',
      });
    }
    expect(builder.requests).toEqual([]);
  });

  it('does not send a bundle if the key that signs requests is of one of its accounts', async () => {
    const own = makeTransport(builder.getSettings({ authKey: new SecretValue(accountKeys[1]) }));
    await expect(own.submit(makeOffer(), { targetTimeMs: NOW_MS + 12_000 })).resolves.toMatchObject({
      status: 'refused',
    });
    expect(builder.requests).toEqual([]);
  });

  it('offers a bundle only once, and never says that a second offer was refused', async () => {
    builder.answer = () => undefined;
    const bundle = makeOffer();
    const first = transport.submit(bundle, { targetTimeMs: NOW_MS + 12_000 });
    const during = transport.submit(bundle, { targetTimeMs: NOW_MS + 12_000 });
    await expect(Promise.all([first, during])).resolves.toMatchObject([{ status: 'unknown' }, { status: 'unknown' }]);
    // The endpoint may have the bundle from the first offer.
    for (const timeLeftMs of [12_000, 0]) {
      await expect(transport.submit(bundle, { targetTimeMs: NOW_MS + timeLeftMs })).resolves.toMatchObject({
        status: 'unknown',
      });
    }
    expect(builder.requests).toHaveLength(1);
  });

  describe('with several builders', () => {
    let others: FakeBundleBuilder[];

    beforeEach(async () => {
      others = [await FakeBundleBuilder.start(), await FakeBundleBuilder.start()];
      const [b, c] = others;
      transport = makeTransport(
        builder.getSettings({ id: 'A' }),
        b.getSettings({ id: 'B' }),
        c.getSettings({ id: 'C' }),
      );
    });

    afterEach(() => Promise.all(others.map(other => other.stop())));

    const offerToAll = (offer = makeOffer({ endpointIds: ['A', 'B', 'C'] })) =>
      transport.submit(offer, { targetTimeMs: NOW_MS + 12_000 });
    const refuse = ({ id }: BundleRequest) => ({ status: 400, body: { jsonrpc: '2.0', id, error: { code: -32602 } } });

    it('gives the same bytes to all, each signed with the key for that builder', async () => {
      await offerToAll();
      await retryFastUntil(() => [builder, ...others].every(({ requests }) => requests.length === 1), 'all requests');
      const bodies = [builder, ...others].map(({ requests }) => requests[0].body);
      expect(new Set(bodies).size).toEqual(1);
      const signatures = [builder, ...others].map(({ requests }) => requests[0].headers['x-flashbots-signature']);
      expect(new Set(signatures).size).toEqual(3);
    });

    it('only asks the endpoints that the journal has', async () => {
      const delivery = await offerToAll(makeOffer({ endpointIds: ['B', 'GONE'] }));
      expect(delivery).toMatchObject({ status: 'accepted', endpoints: [{ endpointId: 'B' }, { status: 'skipped' }] });
      expect(builder.requests).toEqual([]);
      expect(others[1].requests).toEqual([]);
    });

    it('starts all the requests at once, and does not wait for the rest after one accepts', async () => {
      builder.answer = () => undefined;
      others[0].answer = async request => {
        // Never happens if the requests go one after another.
        await retryFastUntil(() => builder.requests.length + others[1].requests.length === 2, 'the other requests');
        return { body: { jsonrpc: '2.0', id: request.id, result: { bundleHash } } };
      };
      others[1].answer = refuse;
      const { status, endpoints } = await offerToAll();
      expect(status).toEqual('accepted');
      expect(endpoints).toMatchObject([{ status: 'unknown' }, { status: 'accepted' }, { status: 'refused' }]);
      expect(endpoints[0]).not.toHaveProperty('answeredAtMs');
    });

    it('counts each answer once by its builder, also one that comes after another builder accepted', async () => {
      const answers: [string, string][] = [];
      const metrics: IL1BuilderMetrics = { recordAnswer: (id, status) => answers.push([id, status]) };
      const settings = [builder, ...others].map((each, i) => each.getSettings({ id: 'ABC'[i] }));
      transport = new BuildersTransport(settings, { dateProvider: clock, metrics, timeoutMs: REQUEST_TIMEOUT_MS });
      const late = promiseWithResolvers<void>();
      builder.answer = async ({ id }) => {
        await late.promise;
        return { body: { jsonrpc: '2.0', id, result: { bundleHash } } };
      };
      others[1].answer = () => undefined;
      await expect(offerToAll()).resolves.toMatchObject({ status: 'accepted' });
      expect(answers).toEqual([['B', 'accepted']]);
      late.resolve();
      await retryFastUntil(() => answers.length === 3, 'the other answers');
      expect(Object.fromEntries(answers)).toEqual({ A: 'accepted', B: 'accepted', C: 'unknown' });
    });

    it('is unknown if none accepts and one may have it, and refused only if none has it', async () => {
      builder.answer = refuse;
      others[0].answer = refuse;
      others[1].answer = () => undefined;
      await expect(offerToAll()).resolves.toMatchObject({
        status: 'unknown',
        endpoints: [{ status: 'refused' }, { status: 'refused' }, { status: 'unknown' }],
      });
      others[1].answer = refuse;
      await expect(offerToAll()).resolves.toMatchObject({ status: 'refused' });
      const requests = [builder, ...others].map(({ requests }) => requests.length);
      expect(requests).toEqual([2, 2, 2]);
    });

    it('sends nothing to anyone if nobody can have it, and can still be offered', async () => {
      transport = makeTransport(builder.getSettings({ id: 'A', uses: ['proof'] }));
      const offer = makeOffer({ endpointIds: ['A', 'B'] });
      await expect(offerToAll(offer)).resolves.toMatchObject({
        status: 'refused',
        stage: 'untouched',
        endpoints: [{ status: 'skipped' }, { status: 'skipped' }],
      });
      expect(offer.wasOffered).toBe(false);
      expect(builder.requests).toEqual([]);
    });

    it('takes offers at the same time', async () => {
      builder.answer = () => undefined;
      const slow = offerToAll(makeOffer({ endpointIds: ['A'] }));
      await expect(offerToAll(makeOffer({ endpointIds: ['B'] }))).resolves.toMatchObject({ status: 'accepted' });
      await expect(slow).resolves.toMatchObject({ status: 'unknown' });
    });
  });

  it('lets a builder drop the proposal and the exits, and never the proof or an exit alone', async () => {
    const proposal = await signProposal(privateKeyToAccount(generatePrivateKey()));
    const [proof, ...exits] = signed;
    const { transactions } = makeOffer().offer;
    const joint = new RecordedOffer(
      {
        ...makeOffer().offer,
        transactions: [{ role: 'proposal', hash: proposal.hash, sender: EthAddress.random() }, ...transactions],
      },
      [proposal, proof, ...exits].map(({ serializedTransaction }) => serializedTransaction),
    );
    const exit = new RecordedOffer({ ...makeOffer().offer, type: 'exit', transactions: [transactions[1]] }, [
      exits[0].serializedTransaction,
    ]);
    const proofAlone = new RecordedOffer({ ...makeOffer().offer, transactions: [transactions[0]] }, [
      proof.serializedTransaction,
    ]);
    for (const offer of [joint, exit, proofAlone]) {
      await expect(transport.submit(offer, { targetTimeMs: NOW_MS + 12_000 })).resolves.toMatchObject({
        status: 'accepted',
      });
    }
    const [first, ...alone] = builder.bundles;
    // The hash that L1 gives to a blob transaction does not cover its blobs, which the bytes have.
    expect(first.droppingTxHashes).toEqual([proposal, ...exits].map(({ hash }) => hash));
    expect(first.txs[0]).toEqual(proposal.serializedTransaction);
    alone.forEach(bundle => expect(bundle).not.toHaveProperty('droppingTxHashes'));
    builder.bundles.forEach(bundle => expect(bundle).not.toHaveProperty('revertingTxHashes'));
  });

  it('never lets a builder drop the check of a proof that depends on its exits', async () => {
    transport = makeTransport(builder.getSettings({ uses: ['guarded'] }));
    const { transactions } = makeOffer().offer;
    const roles = ['proof', 'exit', 'check'] as const;
    const offer = makeOffer({ transactions: transactions.map((tx, i) => ({ ...tx, role: roles[i] })) });
    await expect(transport.submit(offer, { targetTimeMs: NOW_MS + 12_000 })).resolves.toMatchObject({
      status: 'accepted',
    });
    expect(builder.bundles[0].droppingTxHashes).toEqual([signed[1].hash]);
    expect(builder.bundles[0]).not.toHaveProperty('revertingTxHashes');
  });

  describe('choosing the endpoints', () => {
    const proof: OfferShape = { type: 'proof', dataBytes: 100 };

    it.each<[string, Partial<OfferShape>, string[]]>([
      ['a proof', {}, ['PROOF', 'ALL', 'NO_BLOBS']],
      ['an exit', { type: 'exit' }, ['EXIT', 'ALL', 'NO_BLOBS']],
      ['a proof with exits', { hasExits: true }, ['JOINT', 'ALL', 'NO_BLOBS']],
      ['a proof that depends on its exits', { hasExits: true, isGuarded: true }, ['GUARDED']],
      ['a proposal with a proof', { hasProposal: true }, ['ALL']],
      ['a proposal with a proof and exits', { hasProposal: true, hasExits: true }, ['ALL']],
      ['a proof that is too large', { dataBytes: 520_000 }, []],
      ['a proof of that size with blobs', { dataBytes: 520_000, hasProposal: true }, ['ALL']],
    ])('gives %s only to those that can have it', (_name, shape, expected) => {
      const make = (id: string, overrides: Partial<L1Builder> = {}) => builder.getSettings({ id, ...overrides });
      transport = makeTransport(
        make('PROOF', { uses: ['proof'], droppingTxHashes: false }),
        make('EXIT', { uses: ['exit'], droppingTxHashes: false }),
        make('JOINT', { uses: ['joint'] }),
        make('ALL'),
        make('GUARDED', { uses: ['guarded'] }),
        make('CANNOT_DROP', { uses: ['joint', 'proposal'], droppingTxHashes: false }),
        make('NO_BLOBS', { blobs: false }),
      );
      expect(transport.getEndpointsFor({ ...proof, ...shape })).toEqual(expected);
    });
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
