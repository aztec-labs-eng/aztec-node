import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import {
  type OfferDelivery,
  PROTECT_ENDPOINT_ID,
  type PrivateTransport,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import {
  FakeBundleBuilder,
  FakePrivateEndpoint,
  type PrivateEndpointBehavior,
  recoverEndpointSigner,
} from '@aztec-labs/ethereum/test';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { type Hex, keccak256, numberToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import {
  MempoolTransport,
  PrivateRelayTransport,
  type RelayTransport,
  createProtectRelayTransport,
  createRelayTransport,
} from './relay-transport.js';
import type { RelayRoute } from './sender-config.js';

describe('createRelayTransport', () => {
  const deps = { client: {} as ViemPublicClient, slotDurationS: 12, dateProvider: new ManualDateProvider() };

  it('sends in public only if the route says so', () => {
    expect(createRelayTransport({ type: 'public' }, deps)).toBeInstanceOf(MempoolTransport);
    const url = new SecretValue('https://private.example');
    const route = { type: 'protect' as const, url, fast: true, maxBlocks: 1 };
    expect(createRelayTransport(route, deps)).toBeInstanceOf(PrivateRelayTransport);
  });

  it.each([undefined, 'none', 'Private'])('does not send anywhere with the route %s', type => {
    const route: RelayRoute = Object.assign({ type: 'public' as const }, { type });
    expect(() => createRelayTransport(route, deps)).toThrow(/route/);
  });
});

const serializedTransaction: Hex = `0x02${'ab'.repeat(300)}`;
const attempt: L1Attempt = {
  hash: keccak256(serializedTransaction),
  sender: EthAddress.random(),
  payee: EthAddress.random(),
  l1ChainId: 1,
  nonce: 0,
  deployment: { rollupVersion: 1, ledger: '0x01', vault: EthAddress.random() },
  route: { type: 'private', endpointIds: [PROTECT_ENDPOINT_ID] },
  target: { blockNumber: 1234n },
  role: 'execution',
  work: [],
  gasLimit: 1n,
  maxFeePerGas: 1n,
  maxPriorityFeePerGas: 1n,
  maxSpend: 1n,
  generation: 1,
  state: { type: 'live' },
};
const nextBlock = { number: 1234n, timestamp: 1_000_000n, baseFee: 1n };
const { signal } = new AbortController();

/** Signs with an account whose journal has what it signs. */
const sign = (transport: RelayTransport, bytes = serializedTransaction) => {
  const lease: Parameters<RelayTransport['sign']>[0] = {
    signPrivate: ({ endpointIds }) =>
      Promise.resolve({
        attempt: { ...attempt, hash: keccak256(bytes), route: { type: 'private', endpointIds } },
        serializedTransaction: bytes,
      }),
    signForMempool: () => Promise.reject(new Error('This is not for the mempool')),
  };
  return transport.sign(lease, { ...attempt, to: '0x' }, { nextBlock });
};

describe('createProtectRelayTransport', () => {
  const identity = privateKeyToAccount(generatePrivateKey());

  let endpoint: FakePrivateEndpoint;
  let transport: PrivateRelayTransport;

  beforeEach(async () => {
    endpoint = await FakePrivateEndpoint.start();
    transport = makeTransport();
  });

  afterEach(() => endpoint.stop());

  const makeTransport = (overrides: Partial<Parameters<typeof createProtectRelayTransport>[0]> = {}) =>
    createProtectRelayTransport({ url: new SecretValue(endpoint.url), fast: false, ...overrides }, () => identity, 300);

  const deliver = async (bytes?: Hex) => (await sign(transport, bytes)).deliver(signal);

  it.each([false, true])(
    'asks for its last block and shows only the hash, with the fast mode set to %s',
    async fast => {
      transport = makeTransport({ fast });
      await expect(deliver()).resolves.toEqual({ status: 'accepted' });
      expect(endpoint.requests).toMatchObject([
        {
          method: 'eth_sendPrivateTransaction',
          params: [
            {
              tx: serializedTransaction,
              maxBlockNumber: numberToHex(1234),
              preferences: { fast, privacy: { hints: ['hash'] } },
            },
          ],
        },
      ]);
      // Other endpoints may not take it.
      expect(endpoint.requests[0].params[0].preferences).not.toHaveProperty('validity');
    },
  );

  it.each([
    [false, 90],
    [true, 50],
  ])(
    'asks Flashbots for its own share of the MEV refunds for the payee, with the fast mode set to %s',
    async (fast, percent) => {
      const payee = EthAddress.random();
      transport = makeTransport({ fast, mevRefundRecipient: payee });
      await expect(deliver()).resolves.toEqual({ status: 'accepted' });
      expect(endpoint.requests[0].params[0].preferences).toEqual({
        fast,
        privacy: { hints: ['hash'] },
        validity: { refund: [{ address: payee.toChecksumString(), percent }] },
      });
    },
  );

  it('sends what it signed once, even if it is asked again', async () => {
    const signed = await sign(transport);
    await expect(signed.deliver(signal)).resolves.toEqual({ status: 'accepted' });
    await expect(signed.deliver(signal)).resolves.toMatchObject({ status: 'unknown' });
    expect(endpoint.requests).toHaveLength(1);
  });

  it('signs the requests with its identity, whichever account sends the transaction', async () => {
    const publishers = [1, 2].map(() => privateKeyToAccount(generatePrivateKey()));
    for (const publisher of publishers) {
      await deliver(
        await publisher.signTransaction({ chainId: 1, type: 'eip1559', to: publisher.address, gas: 21_000n }),
      );
    }
    expect(endpoint.requests).toHaveLength(2);
    for (const { body, headers } of endpoint.requests) {
      expect(String(headers['x-flashbots-signature'])).toMatch(new RegExp(`^${identity.address}:`));
      await expect(recoverEndpointSigner(body, headers)).resolves.toEqual(identity.address);
    }
  });

  it.each<[PrivateEndpointBehavior, string]>([
    ['refuses', 'refused'],
    ['fails', 'unknown'],
    ['includes-without-answer', 'unknown'],
  ])(
    'offers a transaction only once if the endpoint %s, and does not reveal it or the URL',
    async (behavior, status) => {
      endpoint.behavior = behavior;
      const delivery = await deliver();
      expect(delivery.status).toEqual(status);
      expect(JSON.stringify(delivery).toLowerCase()).not.toMatch(/abab|private-api-key|127\.0\.0\.1/);
      expect(endpoint.requests).toHaveLength(1);
    },
  );

  it('does not follow the endpoint to another server', async () => {
    const other = await FakePrivateEndpoint.start();
    endpoint.behavior = 'redirects';
    endpoint.redirectUrl = other.url;
    await expect(deliver()).resolves.toMatchObject({ status: 'unknown' });
    expect(other.requests).toEqual([]);
    await other.stop();
  });

  it('does not send anything once the relayer is stopping', async () => {
    await expect((await sign(transport)).deliver(AbortSignal.abort())).resolves.toMatchObject({ status: 'not-sent' });
    expect(endpoint.requests).toEqual([]);
  });

  it('does not throw if the endpoint is down', async () => {
    await endpoint.stop();
    await expect(deliver()).resolves.toMatchObject({ status: 'unknown' });
    endpoint = await FakePrivateEndpoint.start();
  });
});

describe('the route to L1 builders', () => {
  const nextTimeMs = Number(nextBlock.timestamp) * 1000;
  let builders: FakeBundleBuilder[];
  let dateProvider: ManualDateProvider;
  let transport: RelayTransport;

  beforeEach(async () => {
    dateProvider = new ManualDateProvider();
    dateProvider.setTime(nextTimeMs - 10_000);
    builders = await Promise.all([1, 2, 3].map(() => FakeBundleBuilder.start()));
    const [first, second, third] = builders;
    const route: RelayRoute = {
      type: 'builders',
      transport: createPrivateBundleTransport({
        builders: [
          first.getSettings({ id: 'A', uses: ['exit'], droppingTxHashes: false }),
          second.getSettings({ id: 'B', uses: ['exit', 'joint'] }),
          third.getSettings({ id: 'C', uses: ['proof', 'joint', 'proposal'] }),
        ],
        accounts: [attempt.sender],
        l1ChainId: 1337,
        l1RpcUrls: ['http://rpc.example'],
        dateProvider,
      }),
    };
    transport = createRelayTransport(route, { client: {} as ViemPublicClient, slotDurationS: 12, dateProvider });
  });

  afterEach(() => Promise.all(builders.map(builder => builder.stop())));

  it('sends the same transaction alone to all those that can have it, for the next block, and nothing can drop it', async () => {
    const signed = await sign(transport);
    expect(signed.attempt.route).toEqual({ type: 'private', endpointIds: ['A', 'B'] });
    await expect(signed.deliver(signal)).resolves.toMatchObject({ status: 'accepted' });
    await retryFastUntil(() => builders[0].requests.length + builders[1].requests.length === 2, 'both requests');
    const bundle = { txs: [serializedTransaction], blockNumber: numberToHex(1234) };
    expect(builders.map(({ bundles }) => bundles)).toEqual([[bundle], [bundle], []]);
    expect(builders.flatMap(({ requests }) => requests.map(({ method }) => method))).toEqual([
      'eth_sendBundle',
      'eth_sendBundle',
    ]);
  });

  it('goes on with the others if one refuses it', async () => {
    builders[0].answer = ({ id }) => ({ body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'no' } } });
    await expect((await sign(transport)).deliver(signal)).resolves.toMatchObject({ status: 'accepted' });
    builders[1].answer = builders[0].answer;
    await expect((await sign(transport)).deliver(signal)).resolves.toMatchObject({ status: 'refused' });
  });

  it('does not take the lack of an answer for a refusal', async () => {
    builders[0].answer = ({ id }) => ({ body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'no' } } });
    builders[1].answer = () => ({ status: 503, body: 'busy' });
    await expect((await sign(transport)).deliver(signal)).resolves.toMatchObject({ status: 'unknown' });
  });

  it.each([
    ['the next slot is too close', -100],
    ['the next slot was missed', 5_000],
    ['several slots were missed', 100_000],
  ])('still sends it if %s, for the first block that comes', async (_, sinceMs) => {
    dateProvider.setTime(nextTimeMs + sinceMs);
    await expect((await sign(transport)).deliver(signal)).resolves.toMatchObject({ status: 'accepted' });
  });

  it('signs nothing if no builder takes a call as large as that', async () => {
    const signPrivate = () => Promise.reject(new Error('This must not be signed'));
    const lease = { signPrivate, signForMempool: signPrivate };
    const tx = { ...attempt, to: '0x' as const, data: `0x${'00'.repeat(600_000)}` as const };
    await expect(transport.sign(lease, tx, { nextBlock })).rejects.toThrow(/600000 bytes/);
    expect(builders.flatMap(({ requests }) => requests)).toEqual([]);
  });

  it('sends nothing once the relayer is stopping', async () => {
    const signed = await sign(transport);
    await expect(signed.deliver(AbortSignal.abort())).resolves.toMatchObject({ status: 'not-sent' });
    expect(builders.flatMap(({ requests }) => requests)).toEqual([]);
  });
});

describe('PrivateRelayTransport delivery stages', () => {
  const deliverWith = async (delivery: OfferDelivery) => {
    const stub: PrivateTransport = {
      getEndpointsFor: () => ['TEST'],
      submit: () => Promise.resolve(delivery),
    };
    const transport = new PrivateRelayTransport(stub, () => Infinity);
    return (await sign(transport)).deliver(signal);
  };

  it.each<[string, OfferDelivery, string]>([
    ['bytes were untouched', { status: 'refused', stage: 'untouched', endpoints: [] }, 'not-sent'],
    [
      'bytes were taken without starting a write',
      { status: 'refused', stage: 'taken-not-sent', endpoints: [] },
      'not-sent',
    ],
    ['an endpoint refused after a write began', { status: 'refused', stage: 'maybe-sent', endpoints: [] }, 'refused'],
    ['stage is omitted on a refusal', { status: 'refused', endpoints: [] }, 'refused'],
    ['the offer was already offered', { status: 'unknown', stage: 'maybe-sent', endpoints: [] }, 'unknown'],
  ])('maps delivery when %s', async (_, delivery, expected) => {
    await expect(deliverWith(delivery)).resolves.toMatchObject({ status: expected });
  });
});
