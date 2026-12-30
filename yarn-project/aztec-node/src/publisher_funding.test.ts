import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { type EthPrivateKey, type KeyStore, KeystoreManager } from '@aztec-labs/node-keystore';
import { RelayerConfigError } from '@aztec-labs/relayer';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { jest } from '@jest/globals';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { resolvePublisherFunding } from './publisher_funding.js';

const randomKey = () => generatePrivateKey() as EthPrivateKey;

describe('resolvePublisherFunding', () => {
  const log = createLogger('aztec-node:test:publisher-funding');
  const fundingAccount = randomKey();
  const amounts = { publisherFundingThreshold: 1n, publisherFundingAmount: 2n };
  const roles = { disableValidator: true, enableProverNode: true };
  let error: jest.SpiedFunction<typeof log.error>;

  type Config = Partial<Parameters<typeof resolvePublisherFunding>[0]>;

  beforeEach(() => {
    error = jest.spyOn(log, 'error');
    error.mockClear();
  });

  const resolve = (config: Config, keyStore: Partial<KeyStore> | undefined, hasRelayer: boolean) =>
    resolvePublisherFunding(
      { ...roles, ...config },
      keyStore && new KeystoreManager({ schemaVersion: 1, ...keyStore }),
      { hasRelayer, log },
    );

  it.each([true, false])('uses the funding account and both amounts, with a relayer: %s', hasRelayer => {
    const funding = resolve(amounts, { fundingAccount }, hasRelayer);
    expect(funding?.signer.address).toEqual(EthAddress.fromString(privateKeyToAddress(fundingAccount)));
    expect(funding?.amounts).toEqual({ threshold: 1n, amount: 2n });
    expect(error).not.toHaveBeenCalled();
  });

  it('has no amounts if the operator set none', () => {
    expect(resolve({}, { fundingAccount }, true)).toMatchObject({ amounts: undefined });
    expect(resolve({}, undefined, true)).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
  });

  it('needs nothing on a node without roles', () => {
    expect(resolve({ ...amounts, enableProverNode: false }, undefined, false)).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
  });

  const feeRecipient = AztecAddress.fromNumberUnsafe(1);
  it.each<[string, Config, Partial<KeyStore> | undefined, RegExp]>([
    ['only the threshold', { publisherFundingThreshold: 1n }, { fundingAccount }, /_THRESHOLD also needs .*_AMOUNT/],
    ['only the amount', { publisherFundingAmount: 1n }, { fundingAccount }, /_AMOUNT also needs .*_THRESHOLD/],
    [
      'a threshold of 0',
      { ...amounts, publisherFundingThreshold: 0n },
      { fundingAccount },
      /_THRESHOLD has to be more/,
    ],
    ['a negative amount', { ...amounts, publisherFundingAmount: -1n }, { fundingAccount }, /_AMOUNT has to be more/],
    ['no key store', amounts, undefined, /need a 'fundingAccount'.*KEY_STORE_DIRECTORY/],
    ['no funding account', amounts, { prover: randomKey() }, /need a 'fundingAccount'/],
    ['an account without a signer', amounts, { fundingAccount: EthAddress.random() }, /cannot load 'fundingAccount'/],
    [
      'a role whose accounts cannot be loaded',
      amounts,
      { fundingAccount, prover: { path: '/missing.json', password: '' } },
      /missing\.json/,
    ],
    ['the account of the prover', amounts, { fundingAccount, prover: fundingAccount }, /publisher of the prover/],
    [
      'an account of the relayer',
      amounts,
      { fundingAccount, relayer: { publisher: [randomKey(), fundingAccount] } },
      /publisher of the relayer/,
    ],
    [
      'an account of a validator, although there are no amounts',
      {},
      { fundingAccount, validators: [{ attester: randomKey(), publisher: fundingAccount, feeRecipient }] },
      /publisher of a validator/,
    ],
  ])('with %s, stops a node with a relayer, and turns the top-ups off in others', (_, config, keyStore, message) => {
    expect(() => resolve(config, keyStore, true)).toThrow(RelayerConfigError);
    expect(() => resolve(config, keyStore, true)).toThrow(message);
    expect(() => resolve(config, keyStore, true)).not.toThrow(fundingAccount);
    expect(error).not.toHaveBeenCalled();
    expect(resolve(config, keyStore, false)).toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringMatching(message));
  });
});
