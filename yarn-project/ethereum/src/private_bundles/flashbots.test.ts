import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry, mainnet, sepolia } from 'viem/chains';

import { FakePrivateEndpoint, type RefundDelegationBehavior } from '../test/fake_private_endpoint.js';
import { delegateGasRefunds, getFlashbotsRelayUrl, isFlashbotsRelay } from './flashbots.js';

describe('the relay of Flashbots', () => {
  it('is known by its host, whatever the rest of the URL is', () => {
    for (const { id } of [mainnet, sepolia]) {
      expect(isFlashbotsRelay(getFlashbotsRelayUrl(id)!)).toBe(true);
    }
    expect(isFlashbotsRelay('https://RELAY.flashbots.net./some/path?key=1')).toBe(true);
    expect(getFlashbotsRelayUrl(foundry.id)).toBeUndefined();
  });

  it.each([
    'https://private.example/relay.flashbots.net',
    'https://relay.flashbots.net.example',
    'https://other.relay.flashbots.net',
    'https://relay.flashbots.net:8443',
    'not a URL',
  ])('is not at %s', url => {
    expect(isFlashbotsRelay(url)).toBe(false);
  });

  describe('delegating gas refunds', () => {
    const identity = privateKeyToAccount(generatePrivateKey());
    const recipient = EthAddress.random();
    let endpoint: FakePrivateEndpoint;

    beforeEach(async () => {
      endpoint = await FakePrivateEndpoint.start();
    });

    afterEach(() => endpoint.stop());

    const delegate = (timeoutMs = 5000) =>
      delegateGasRefunds({ url: new SecretValue(endpoint.url), identity, recipient }, { timeoutMs });

    it('is signed by the identity, for the recipient', async () => {
      await delegate();
      expect([...endpoint.refundRecipients]).toEqual([[identity.address.toLowerCase(), recipient.toChecksumString()]]);
    });

    it.each<[RefundDelegationBehavior, RegExp]>([
      ['confirms-another', /confirmed another delegation/],
      ['lacks-method', /-32601/],
      ['does-not-answer', /./],
    ])('fails if the relay %s, without saying its URL', async (behavior, message) => {
      endpoint.delegationBehavior = behavior;
      const error = await delegate(200).catch(err => err);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(message);
      expect(error.message).not.toMatch(new RegExp(`${FakePrivateEndpoint.API_KEY}|127\\.0\\.0\\.1`));
      expect(endpoint.refundRecipients.size).toEqual(0);
    });
  });
});
