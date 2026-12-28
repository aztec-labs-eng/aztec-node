import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { PROTECT_ENDPOINT_ID } from '@aztec-labs/ethereum/private-bundles';
import { FakePrivateEndpoint, type PrivateEndpointBehavior, recoverEndpointSigner } from '@aztec-labs/ethereum/test';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Hex, keccak256, numberToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { MempoolTransport, PrivateRelayTransport, createRelayTransport } from './relay-transport.js';
import type { RelayRoute } from './sender-config.js';

describe('createRelayTransport', () => {
  const client = {} as ViemPublicClient;

  it('sends in public only if the route says so', () => {
    expect(createRelayTransport({ type: 'ordinary' }, client)).toBeInstanceOf(MempoolTransport);
    const url = new SecretValue('https://private.example');
    const route = { type: 'private' as const, url, fast: true, maxBlocks: 1 };
    expect(createRelayTransport(route, client)).toBeInstanceOf(PrivateRelayTransport);
  });

  it.each([undefined, 'none', 'Private'])('does not send anywhere with the route %s', type => {
    const route: RelayRoute = Object.assign({ type: 'ordinary' as const }, { type });
    expect(() => createRelayTransport(route, client)).toThrow(/route/);
  });
});

describe('PrivateRelayTransport', () => {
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
  const { signal } = new AbortController();
  const identity = privateKeyToAccount(generatePrivateKey());

  let endpoint: FakePrivateEndpoint;
  let transport: PrivateRelayTransport;

  beforeEach(async () => {
    endpoint = await FakePrivateEndpoint.start();
    transport = makeTransport();
  });

  afterEach(() => endpoint.stop());

  const makeTransport = (overrides: Partial<ConstructorParameters<typeof PrivateRelayTransport>[0]> = {}) =>
    new PrivateRelayTransport({ url: new SecretValue(endpoint.url), fast: false, ...overrides }, () => identity, 300);

  /** Signs with an account whose journal has what it signs. */
  const sign = (bytes = serializedTransaction) => {
    const signed = { attempt: { ...attempt, hash: keccak256(bytes) }, serializedTransaction: bytes };
    const lease = {
      signPrivate: () => Promise.resolve(signed),
      signForMempool: () => Promise.reject(new Error('This is not for the mempool')),
    };
    return transport.sign(lease, { ...attempt, to: '0x' });
  };
  const deliver = async (bytes?: Hex) => (await sign(bytes)).deliver(signal);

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
      transport = makeTransport({ fast, refunds: { recipient: payee } });
      await expect(deliver()).resolves.toEqual({ status: 'accepted' });
      expect(endpoint.requests[0].params[0].preferences).toEqual({
        fast,
        privacy: { hints: ['hash'] },
        validity: { refund: [{ address: payee.toChecksumString(), percent }] },
      });
    },
  );

  it('sends what it signed once, even if it is asked again', async () => {
    const signed = await sign();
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
    await expect((await sign()).deliver(AbortSignal.abort())).resolves.toMatchObject({ status: 'not-sent' });
    expect(endpoint.requests).toEqual([]);
  });

  it('does not throw if the endpoint is down', async () => {
    await endpoint.stop();
    await expect(deliver()).resolves.toMatchObject({ status: 'unknown' });
    endpoint = await FakePrivateEndpoint.start();
  });
});
