import { times } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { BadRequestError } from '@aztec-labs/foundation/json-rpc';
import { createLogger } from '@aztec-labs/foundation/log';
import {
  type EthPrivateKey,
  KeystoreManager,
  RemoteSigner,
  keystoreSchema,
  mergeKeystores,
} from '@aztec-labs/node-keystore';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { jest } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import type { AztecNodeConfig } from './config.js';
import { type NodeKeystore, prepareKeystoreReload, validateKeystoreSettings } from './keystore_config.js';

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

  describe('relayer settings in directory mode', () => {
    const relayerPayee = EthAddress.random();

    function validateWithRelayer(files: unknown[], settings: Partial<AztecNodeConfig>) {
      const manager = new KeystoreManager(mergeKeystores(files.map(f => keystoreSchema.parse(f))));
      const roles = {
        validators: !settings.disableValidator,
        prover: settings.enableProverNode ?? false,
        relayer: settings.relayerMode !== undefined && settings.relayerMode !== 'off',
      };
      const accounts = manager.createPublisherAccounts(roles);
      validateKeystoreSettings(settings, manager, accounts, roles);
    }

    it('checks WEB3_SIGNER_URL against active relayer remoteSigner and ignores disabled relayer settings', () => {
      const remoteAddr = EthAddress.random();
      const relayerRemoteFile = {
        schemaVersion: 1,
        remoteSigner,
        relayer: { payee: relayerPayee.toString(), publisher: remoteAddr.toString() },
      };

      validateWithRelayer([relayerRemoteFile], {
        disableValidator: true,
        relayerMode: 'execute',
        web3SignerUrl: remoteSigner,
      });
      expect(() =>
        validateWithRelayer([relayerRemoteFile], {
          disableValidator: true,
          relayerMode: 'execute',
          web3SignerUrl: 'https://other.example.invalid',
        }),
      ).toThrow(/WEB3_SIGNER_URL/);

      // Disabled relayer ignores all relayer env vars, missing relayer block, and relayer remoteSigner.
      const validatorOnlyFile = {
        ...file,
        prover: undefined,
        remoteSigner: 'https://validator-signer.example.invalid',
      };
      validateWithRelayer([validatorOnlyFile, relayerRemoteFile], {
        relayerMode: 'off',
        relayerPublisherPrivateKeys: [new SecretValue(generatePrivateKey() as EthPrivateKey)],
        relayerPublisherAddresses: [EthAddress.random()],
        relayerPayeeAddress: EthAddress.random(),
        web3SignerUrl: 'https://validator-signer.example.invalid',
      });
    });
  });

  describe('prepareKeystoreReload with relayer', () => {
    const log = createLogger('aztec-node:keystore-config-test');
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'keystore-reload-relayer-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    function writeFiles(files: Record<string, unknown>) {
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(dir, name), JSON.stringify(content));
      }
    }

    function createStartupKeystore(
      files: unknown[],
      roles: { validators: boolean; prover: boolean; relayer: boolean },
    ): NodeKeystore {
      const manager = new KeystoreManager(mergeKeystores(files.map(f => keystoreSchema.parse(f))));
      return { manager, startup: manager.createPublisherAccounts(roles).snapshot };
    }

    it('rejects any change to active relayer publishers, funding, or signing on reload', async () => {
      const valAtt = generatePrivateKey();
      const valPub = generatePrivateKey();
      const relayerPub1 = generatePrivateKey();
      const relayerPub2 = generatePrivateKey();
      const relayerPayee = EthAddress.random();
      const relayerFunder = generatePrivateKey();

      const validatorFile = {
        schemaVersion: 1,
        validators: [{ attester: valAtt, publisher: valPub, feeRecipient: feeRecipient.toString() }],
      };
      const relayerFile = {
        schemaVersion: 1,
        fundingAccount: relayerFunder,
        relayer: { payee: relayerPayee.toString(), publisher: relayerPub1 },
      };
      const current = createStartupKeystore([validatorFile, relayerFile], {
        validators: true,
        prover: false,
        relayer: true,
      });
      const config: Partial<AztecNodeConfig> = { keyStoreDirectory: dir, relayerMode: 'execute' };

      // Changing active relayer publisher is rejected.
      writeFiles({
        'a.json': validatorFile,
        'b.json': {
          ...relayerFile,
          relayer: { payee: relayerPayee.toString(), publisher: [relayerPub1, relayerPub2] },
        },
      });
      await expect(prepareKeystoreReload(config, current, { sequencer: true, prover: false }, log)).rejects.toThrow(
        /relayer publisher.*restart/i,
      );

      // Removing relayer block is rejected.
      writeFiles({ 'a.json': validatorFile });
      rmSync(join(dir, 'b.json'));
      await expect(prepareKeystoreReload(config, current, { sequencer: true, prover: false }, log)).rejects.toThrow(
        BadRequestError,
      );

      // Removing or replacing relayer funding (including moving fundingAccount to another file) is rejected.
      writeFiles({
        'a.json': { ...validatorFile, fundingAccount: relayerFunder },
        'b.json': { schemaVersion: 1, relayer: { payee: relayerPayee.toString(), publisher: relayerPub1 } },
      });
      await expect(prepareKeystoreReload(config, current, { sequencer: true, prover: false }, log)).rejects.toThrow(
        /funding.*restart/i,
      );

      writeFiles({
        'a.json': validatorFile,
        'b.json': { ...relayerFile, fundingAccount: generatePrivateKey() },
      });
      await expect(prepareKeystoreReload(config, current, { sequencer: true, prover: false }, log)).rejects.toThrow(
        /funding.*restart/i,
      );

      // Changing relayer remote signer settings is rejected without leaking secrets.
      const remoteRelayerPub = EthAddress.random();
      const remoteInitial = {
        schemaVersion: 1,
        remoteSigner: { remoteSignerUrl: 'https://relayer-1.test', certPath: '/c1', certPass: 'relayer-secret-1' },
        relayer: { payee: relayerPayee.toString(), publisher: remoteRelayerPub.toString() },
      };
      const remoteCurrent = createStartupKeystore([validatorFile, remoteInitial], {
        validators: true,
        prover: false,
        relayer: true,
      });
      writeFiles({
        'a.json': validatorFile,
        'b.json': {
          schemaVersion: 1,
          remoteSigner: { remoteSignerUrl: 'https://relayer-2.test', certPath: '/c2', certPass: 'relayer-secret-2' },
          relayer: { payee: relayerPayee.toString(), publisher: remoteRelayerPub.toString() },
        },
      });
      const validateSpy = jest.spyOn(RemoteSigner, 'validateAccess').mockResolvedValue(undefined);
      try {
        const err = await prepareKeystoreReload(config, remoteCurrent, { sequencer: true, prover: false }, log).catch(
          e => e,
        );
        expect(err).toBeInstanceOf(BadRequestError);
        expect(err.message).toMatch(/signing settings changed.*restart/i);
        expect(err.message).not.toContain('relayer-secret-1');
        expect(err.message).not.toContain('relayer-secret-2');
        expect(err.message).not.toContain('relayer-2.test');
      } finally {
        validateSpy.mockRestore();
      }
    });

    it('validates active relayer remote signers on reload and skips relayer changes when disabled', async () => {
      const valAtt = generatePrivateKey();
      const valPub = generatePrivateKey();
      const remoteRelayerPub = EthAddress.random();
      const relayerPayee = EthAddress.random();

      const validatorFile = {
        schemaVersion: 1,
        validators: [{ attester: valAtt, publisher: valPub, feeRecipient: feeRecipient.toString() }],
      };
      const remoteRelayerFile = {
        schemaVersion: 1,
        remoteSigner,
        relayer: { payee: relayerPayee.toString(), publisher: remoteRelayerPub.toString() },
      };

      // Active relayer validates remote signers during reload.
      const activeCurrent = createStartupKeystore([validatorFile, remoteRelayerFile], {
        validators: true,
        prover: false,
        relayer: true,
      });
      writeFiles({ 'a.json': validatorFile, 'b.json': remoteRelayerFile });
      const validateSpy = jest.spyOn(RemoteSigner, 'validateAccess').mockResolvedValue(undefined);
      try {
        await prepareKeystoreReload(
          { keyStoreDirectory: dir, relayerMode: 'execute' },
          activeCurrent,
          { sequencer: true, prover: false },
          log,
        );
        expect(validateSpy).toHaveBeenCalledWith(remoteSigner, [remoteRelayerPub.toString()]);
      } finally {
        validateSpy.mockRestore();
      }

      // Disabled relayer skips relayer changes, unreadable relayer files, and remote signers on reload.
      const disabledCurrent = createStartupKeystore([validatorFile], {
        validators: true,
        prover: false,
        relayer: false,
      });
      writeFiles({
        'a.json': validatorFile,
        'b.json': {
          schemaVersion: 1,
          relayer: { publisher: { path: '/nonexistent/disabled-relayer.json' } },
        },
      });
      await expect(
        prepareKeystoreReload(
          { keyStoreDirectory: dir, relayerMode: 'off' },
          disabledCurrent,
          { sequencer: true, prover: false },
          log,
        ),
      ).resolves.toBeDefined();
    });
  });
});
