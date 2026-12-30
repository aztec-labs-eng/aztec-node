import { times } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { KeystoreManager, keystoreSchema, mergeKeystores } from '@aztec-labs/node-keystore';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import type { AztecNodeConfig } from './config.js';
import { validateKeystoreSettings } from './keystore_config.js';

describe('file keystores with explicit node settings', () => {
  const attester = generatePrivateKey();
  const publisher = generatePrivateKey();
  const prover = generatePrivateKey();
  const coinbase = EthAddress.random();
  const feeRecipient = AztecAddress.ZERO;
  const file = {
    schemaVersion: 2,
    validators: [{ attester }],
    publisher,
    prover,
    coinbase: coinbase.toString(),
    feeRecipient: feeRecipient.toString(),
  };
  const remoteSigner = 'https://signer.example.invalid';

  function validate(files: unknown[], settings: Partial<AztecNodeConfig>) {
    const manager = new KeystoreManager(mergeKeystores(files.map(f => keystoreSchema.parse(f))));
    const roles = { validators: !settings.disableValidator, prover: settings.enableProverNode ?? true };
    const accounts = manager.createPublisherAccounts(roles);
    validateKeystoreSettings(settings, manager, accounts, roles);
  }

  it('accepts identical local keys and rewards and leaves funding controls independent', () => {
    validate([file], {
      validatorPrivateKeys: new SecretValue([attester]),
      sequencerPublisherPrivateKeys: [new SecretValue(publisher)],
      proverPublisherPrivateKeys: [new SecretValue(prover)],
      coinbase,
      feeRecipient,
      publisherFundingThreshold: 2n,
      publisherFundingAmount: 3n,
    });
  });

  it('accepts the same remote addresses across files in any order, including repeated publisher defaults', () => {
    const [a, b, p, q] = times(4, () => EthAddress.random());
    const files = [a, b].map(address => ({
      ...file,
      remoteSigner,
      validators: [{ attester: address.toString() }],
      publisher: p.toString(),
      prover: undefined,
    }));
    const proof = { schemaVersion: 1, remoteSigner: { remoteSignerUrl: remoteSigner }, prover: q.toString() };
    validate([...files, proof], {
      validatorAddresses: [b, a],
      sequencerPublisherAddresses: [p],
      proverPublisherAddresses: [q],
      web3SignerUrl: remoteSigner,
    });
    expect(() => validate(files, { validatorAddresses: [a] })).toThrow(/VALIDATOR_ADDRESSES/);
    expect(() => validate(files, { sequencerPublisherAddresses: [p, q] })).toThrow(/SEQ_PUBLISHER_ADDRESSES/);
  });

  it('accepts an identical signer default even when all keys are local', () => {
    validate([{ ...file, remoteSigner }], { web3SignerUrl: remoteSigner });
    expect(() => validate([file], { web3SignerUrl: remoteSigner })).toThrow(/WEB3_SIGNER_URL/);
  });

  it('does not expose malformed private keys in conflict messages', () => {
    const invalid = '0xbaddef';
    const check = () => validate([file], { proverPublisherPrivateKeys: [new SecretValue(invalid)] });
    expect(check).toThrow(/PROVER_PUBLISHER_PRIVATE_KEYS/);
    expect(check).not.toThrow(invalid);
  });

  it('rejects a different signing method for the same address', () => {
    const address = EthAddress.fromString(privateKeyToAddress(prover));
    expect(() => validate([file], { proverPublisherAddresses: [address] })).toThrow(/PROVER_PUBLISHER_ADDRESSES/);
    expect(() =>
      validate([{ ...file, remoteSigner, prover: address.toString() }], {
        proverPublisherPrivateKeys: [new SecretValue(prover)],
      }),
    ).toThrow(/PROVER_PUBLISHER_PRIVATE_KEYS/);
  });

  it('reports all conflicts without disclosing keys or URLs', () => {
    const secret = generatePrivateKey();
    const url = 'https://user:dummy-secret@example.invalid';
    const settings = {
      validatorPrivateKeys: new SecretValue([secret]),
      sequencerPublisherPrivateKeys: [new SecretValue(secret)],
      proverPublisherPrivateKeys: [new SecretValue(secret)],
      web3SignerUrl: url,
      coinbase: EthAddress.random(),
      feeRecipient: AztecAddress.fromNumberUnsafe(1),
    };
    expect.assertions(8);
    try {
      validate([file], settings);
    } catch (error) {
      for (const name of [
        'VALIDATOR_PRIVATE_KEYS',
        'SEQ_PUBLISHER_PRIVATE_KEYS',
        'PROVER_PUBLISHER_PRIVATE_KEYS',
        'WEB3_SIGNER_URL',
        'COINBASE',
        'FEE_RECIPIENT',
      ]) {
        expect(String(error)).toContain(name);
      }
      expect(String(error)).not.toContain(secret);
      expect(String(error)).not.toContain('dummy-secret');
    }
  });

  it('rejects missing declarations even where the fallback address happens to match', () => {
    const missing = { ...file, publisher: undefined, coinbase: undefined, prover: undefined };
    expect(() => validate([missing], { sequencerPublisherPrivateKeys: [new SecretValue(attester)] })).toThrow(
      /SEQ_PUBLISHER_PRIVATE_KEYS.*publisher/,
    );
    expect(() => validate([missing], { coinbase: EthAddress.fromString(privateKeyToAddress(attester)) })).toThrow(
      /COINBASE/,
    );
    expect(() => validate([missing], { proverPublisherPrivateKeys: [new SecretValue(prover)] })).toThrow(
      /PROVER_PUBLISHER_PRIVATE_KEYS.*prover.publisher/,
    );
  });

  it('checks block overrides and remote endpoints across files', () => {
    const override = {
      ...file,
      prover: undefined,
      validators: [
        {
          attester: EthAddress.random().toString(),
          remoteSigner,
          coinbase: EthAddress.random().toString(),
          feeRecipient: AztecAddress.fromNumberUnsafe(1).toString(),
        },
      ],
    };
    expect(() => validate([file, override], { coinbase })).toThrow(/COINBASE/);
    expect(() => validate([file, override], { feeRecipient })).toThrow(/FEE_RECIPIENT/);
    expect(() => validate([file, override], { web3SignerUrl: 'https://other.example.invalid' })).toThrow(
      /WEB3_SIGNER_URL/,
    );
  });

  it('ignores inputs for inactive roles and empty defaults', () => {
    validate([file], {
      disableValidator: true,
      validatorPrivateKeys: new SecretValue([generatePrivateKey()]),
      coinbase: EthAddress.random(),
      proverPublisherPrivateKeys: [],
    });
    validate([file], {
      enableProverNode: false,
      proverPublisherPrivateKeys: [new SecretValue(generatePrivateKey())],
      validatorPrivateKeys: new SecretValue([]),
    });
  });
});
