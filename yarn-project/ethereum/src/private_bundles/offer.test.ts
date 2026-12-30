import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import type { L1Attempt } from '../l1_attempts/attempt.js';
import { TEST_EXIT_DATA, signBundleTransaction } from '../test/bundle_transactions.js';
import { FakeBundleBuilder } from '../test/fake_bundle_builder.js';
import { RecordedOffer, toExitOffer } from './offer.js';
import { PROTECT_ENDPOINT_ID, ProtectTransport } from './protect_transport.js';

describe('offers of an exit alone', () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const sender = EthAddress.fromString(account.address);

  let signed: { hash: Hex; serializedTransaction: Hex };
  let attempt: L1Attempt;

  beforeEach(async () => {
    signed = await signBundleTransaction(account, { data: TEST_EXIT_DATA, nonce: 0 });
    attempt = {
      hash: signed.hash,
      sender,
      payee: EthAddress.random(),
      l1ChainId: 1,
      nonce: 0,
      deployment: { rollupVersion: 1, ledger: '0x01', vault: EthAddress.random() },
      route: { type: 'private', endpointIds: [PROTECT_ENDPOINT_ID] },
      target: { blockNumber: 12n },
      role: 'execution',
      work: [],
      gasLimit: 1n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      maxSpend: 1n,
      generation: 1,
      state: { type: 'live' },
    };
  });

  it('have the target and the endpoints of the journal', () => {
    const recorded = toExitOffer(attempt, signed.serializedTransaction);
    expect(recorded.offer).toEqual({
      type: 'exit',
      id: signed.hash,
      endpointIds: [PROTECT_ENDPOINT_ID],
      targetBlockNumber: 12n,
      transactions: [{ role: 'exit', hash: signed.hash, sender }],
    });
  });

  it('are not made for a transaction that the journal does not have, or that is not private', async () => {
    const other = await signBundleTransaction(account, { data: TEST_EXIT_DATA, nonce: 1 });
    expect(() => toExitOffer(attempt, other.serializedTransaction)).toThrow(/not the recorded one/);
    const route = { type: 'ordinary' as const, kind: 'initial' as const };
    expect(() => toExitOffer({ ...attempt, route }, signed.serializedTransaction)).toThrow(/private endpoint/);
  });

  describe('through a private RPC', () => {
    let server: FakeBundleBuilder;
    let transport: ProtectTransport;
    let clock: ManualDateProvider;

    beforeEach(async () => {
      server = await FakeBundleBuilder.start();
      server.answer = ({ id }) => ({ body: { jsonrpc: '2.0', id, result: signed.hash } });
      clock = new ManualDateProvider();
      transport = new ProtectTransport({ url: new SecretValue(server.url), fast: false }, undefined, clock);
    });

    afterEach(() => server.stop());

    it('are sent once', async () => {
      const recorded = toExitOffer(attempt, signed.serializedTransaction);
      await expect(transport.submit(recorded, {})).resolves.toMatchObject({ status: 'accepted', stage: 'maybe-sent' });
      await expect(transport.submit(recorded, {})).resolves.toMatchObject({ status: 'unknown', stage: 'maybe-sent' });
      expect(server.requests).toHaveLength(1);
    });

    it.each([
      ['if there is 1 ms left', 1, 1],
      ['if there is 1 ms left once the request is signed', 800, 1],
    ])('are sent %s', async (_, beforeMs, afterMs) => {
      const targetTimeMs = clock.now() + beforeMs;
      const submitting = transport.submit(toExitOffer(attempt, signed.serializedTransaction), { targetTimeMs });
      clock.setTime(targetTimeMs - afterMs);
      await expect(submitting).resolves.toMatchObject({ status: 'accepted' });
      expect(server.requests).toHaveLength(1);
    });

    it.each<[string, (targetTimeMs: number, stopping: AbortController) => void]>([
      ['the time of their target block comes', targetTimeMs => clock.setTime(targetTimeMs)],
      ['the sender stops', (_, stopping) => stopping.abort()],
    ])('are not sent if %s while the request is signed', async (_, change) => {
      const targetTimeMs = clock.now() + 200;
      const stopping = new AbortController();
      const recorded = toExitOffer(attempt, signed.serializedTransaction);
      const submitting = transport.submit(recorded, { targetTimeMs, signal: stopping.signal });
      change(targetTimeMs, stopping);
      await expect(submitting).resolves.toMatchObject({ status: 'refused', stage: 'taken-not-sent', endpoints: [] });
      expect(recorded.wasOffered).toBe(true);
      await expect(transport.submit(recorded, {})).resolves.toMatchObject({ status: 'unknown', stage: 'maybe-sent' });
      expect(server.requests).toEqual([]);
    });

    it('are refused with what the endpoint did not like', async () => {
      server.answer = ({ id }) => ({
        body: { jsonrpc: '2.0', id, error: { code: -32000, message: 'replacement transaction underpriced' } },
      });
      const recorded = toExitOffer(attempt, signed.serializedTransaction);
      await expect(transport.submit(recorded, { targetTimeMs: clock.now() + 200 })).resolves.toMatchObject({
        status: 'refused',
        stage: 'maybe-sent',
        endpoints: [{ cause: 'replacement-fee' }],
      });
    });

    it('are not sent if they are for others, late, or have more than one transaction', async () => {
      const { offer } = toExitOffer(attempt, signed.serializedTransaction);
      const refusals = [
        { offer: { ...offer, endpointIds: ['A'] } },
        { offer: { ...offer, targetBlockNumber: 0n } },
        { offer: { ...offer, transactions: [offer.transactions[0], offer.transactions[0]] } },
        { offer, targetTimeMs: clock.now() },
      ];
      for (const { offer, targetTimeMs } of refusals) {
        const recorded = new RecordedOffer(offer, [signed.serializedTransaction]);
        await expect(transport.submit(recorded, { targetTimeMs })).resolves.toMatchObject({
          status: 'refused',
          stage: 'untouched',
        });
        expect(recorded.wasOffered).toBe(false);
      }
      expect(server.requests).toEqual([]);
      expect(transport.getEndpointsFor({ type: 'proof', hasExits: true, dataBytes: 1 })).toEqual([]);
    });
  });
});
