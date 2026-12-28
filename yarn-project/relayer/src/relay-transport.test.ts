import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { PROTECT_ENDPOINT_ID } from '@aztec-labs/ethereum/private-bundles';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Hex, keccak256, numberToHex, recoverMessageAddress, stringToHex } from 'viem';

import { PrivateRelayTransport } from './relay-transport.js';
import { FakePrivateEndpoint, type PrivateEndpointBehavior } from './test/fake_private_endpoint.js';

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

  let endpoint: FakePrivateEndpoint;
  let transport: PrivateRelayTransport;

  beforeEach(async () => {
    endpoint = await FakePrivateEndpoint.start();
    transport = makeTransport();
  });

  afterEach(() => endpoint.stop());

  const makeTransport = (fast = false) => new PrivateRelayTransport({ url: new SecretValue(endpoint.url), fast }, 300);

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

  it.each([false, true])('asks for one block and shows only the hash, with the fast mode set to %s', async fast => {
    transport = makeTransport(fast);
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
  });

  it('sends what it signed once, even if it is asked again', async () => {
    const signed = await sign();
    await expect(signed.deliver(signal)).resolves.toEqual({ status: 'accepted' });
    await expect(signed.deliver(signal)).resolves.toMatchObject({ status: 'unknown' });
    expect(endpoint.requests).toHaveLength(1);
  });

  it('signs each request as the endpoint demands, always with the same account', async () => {
    await deliver();
    await deliver(`0x02${'cd'.repeat(300)}`);
    const senders = await Promise.all(
      endpoint.requests.map(async ({ body, headers }) => {
        const [address, signature] = String(headers['x-flashbots-signature']).split(':') as [Hex, Hex];
        const signer = await recoverMessageAddress({ message: keccak256(stringToHex(body)), signature });
        expect(signer).toEqual(address);
        return address;
      }),
    );
    expect(senders[0]).toEqual(senders[1]);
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
    await expect((await sign()).deliver(AbortSignal.abort())).resolves.toMatchObject({ status: 'refused' });
    expect(endpoint.requests).toEqual([]);
  });

  it('does not throw if the endpoint is down', async () => {
    await endpoint.stop();
    await expect(deliver()).resolves.toMatchObject({ status: 'unknown' });
    endpoint = await FakePrivateEndpoint.start();
  });
});
