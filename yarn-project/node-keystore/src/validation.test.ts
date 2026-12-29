/**
 * Tests for keystore duplication check logic and validation integration
 */
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { KeystoreError, KeystoreManager } from '../src/keystore_manager.js';
import { KeyStoreLoadError, loadKeystoreFile, loadKeystores, mergeKeystores } from '../src/loader.js';
import type { KeyStore, ProverKeyStoreWithId } from '../src/types.js';
import { blsPrivateKeySchema, ethPrivateKeySchema, keystoreSchema } from './schemas.js';

// Enable logger output in tests by setting LOG_LEVEL
const logger = createLogger('node-keystore:validation-test');

describe('Keystore Duplication Validation', () => {
  const feeRecipient = AztecAddress.fromStringUnsafe(
    '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
  );

  it('should reject duplicate attester addresses across keystores', () => {
    logger.info('Testing duplicate attester validation');

    const privateKey = generatePrivateKey();
    const address = privateKeyToAddress(privateKey).toString();

    const keystore1 = keystoreSchema.parse({
      schemaVersion: 1,
      validators: [
        {
          attester: privateKey,
          feeRecipient: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
        },
      ],
    });

    const keystore2 = keystoreSchema.parse({
      schemaVersion: 1,
      validators: [
        {
          attester: address,
          feeRecipient: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
        },
      ],
    });

    expect(() => mergeKeystores([keystore1, keystore2])).toThrow(KeyStoreLoadError);
    expect(() => mergeKeystores([keystore1, keystore2])).toThrow(/Duplicate attester address/);
    expect(() => mergeKeystores([keystore1, keystore2])).toThrow(address.toLowerCase());
    expect(() => mergeKeystores([keystore1, keystore2])).not.toThrow(privateKey);
  });

  it('should reject multiple prover configurations across keystores', () => {
    logger.info('Testing multiple prover validation');

    const keystore1: KeyStore = {
      schemaVersion: 1,
      prover: ethPrivateKeySchema.parse('0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef'),
    };

    const keystore2: KeyStore = {
      schemaVersion: 1,
      prover: ethPrivateKeySchema.parse('0x9999999999999999999999999999999999999999999999999999999999999999'),
    };

    expect(() => mergeKeystores([keystore1, keystore2])).toThrow(KeyStoreLoadError);
    expect(() => mergeKeystores([keystore1, keystore2])).toThrow(/Multiple prover configurations found/);
    expect(() => mergeKeystores([keystore1, keystore2])).not.toThrow(keystore1.prover!);
    expect(() => mergeKeystores([keystore1, keystore2])).not.toThrow(keystore2.prover!);
  });

  it('should merge the relayer of one keystore with the roles of others', () => {
    const relayer = { payee: EthAddress.random(), publisher: [EthAddress.random()] };
    const prover = EthAddress.random();
    const merged = mergeKeystores([
      { schemaVersion: 1, prover },
      { schemaVersion: 1, relayer },
    ]);
    expect(merged).toMatchObject({ prover, relayer });
  });

  it('should reject multiple relayer configurations across keystores', () => {
    const publisher = ethPrivateKeySchema.parse('0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef');
    const keystore: KeyStore = { schemaVersion: 1, relayer: { payee: EthAddress.random(), publisher } };

    expect(() => mergeKeystores([keystore, keystore])).toThrow(KeyStoreLoadError);
    expect(() => mergeKeystores([keystore, keystore])).toThrow(/Multiple relayer configurations found/);
    expect(() => mergeKeystores([keystore, keystore])).not.toThrow(publisher);
  });

  describe('funding account in several files', () => {
    const [key, otherKey] = [generatePrivateKey(), generatePrivateKey()];
    let directory: string;

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'keystore-funding-test-'));
    });

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    /** Loads a file for a prover and another one for a relayer, with something more in each. */
    const load = async (...extras: [object, object]) => {
      const publisher = generatePrivateKey();
      const roles = [{ prover: publisher }, { relayer: { publisher } }];
      await Promise.all(
        roles.map((role, i) =>
          writeFile(join(directory, `${i}.json`), JSON.stringify({ schemaVersion: 1, ...role, ...extras[i] })),
        ),
      );
      return new KeystoreManager(mergeKeystores(loadKeystores(directory))).createFundingSigner();
    };

    it('uses the one of any file, also if others repeat it', async () => {
      const expected = EthAddress.fromString(privateKeyToAddress(key));
      expect((await load({}, { fundingAccount: key }))?.address).toEqual(expected);
      expect((await load({ fundingAccount: key }, {}))?.address).toEqual(expected);
      expect((await load({ fundingAccount: key }, { fundingAccount: key }))?.address).toEqual(expected);
      expect(await load({}, {})).toBeUndefined();
    });

    it('asks the remote signer of its own file to sign for an address', async () => {
      const funder = { fundingAccount: EthAddress.random().toString(), remoteSigner: 'http://funder.example' };
      const signer = await load(funder, { remoteSigner: 'http://other.example' });
      expect(signer).toMatchObject({ config: { remoteSignerUrl: 'http://funder.example' } });
    });

    it('rejects two different ones, with the names of the files but no keys or URLs', async () => {
      const remote = { address: EthAddress.random().toString(), remoteSignerUrl: 'http://user:secret@funder.example' };
      for (const other of [otherKey, remote]) {
        const loading = load({ fundingAccount: key }, { fundingAccount: other });
        await expect(loading).rejects.toThrow(KeyStoreLoadError);
        const message = await loading.then(() => '', String);
        expect(message).toContain(join(directory, '0.json'));
        expect(message).toContain(join(directory, '1.json'));
        expect(message).not.toMatch(/funder\.example|secret/);
        expect(message).not.toContain(key);
        expect(message).not.toContain(otherKey);
      }
    });
  });

  it('should reject duplicate ETH attester across keystores even if BLS differs', () => {
    const eth = ethPrivateKeySchema.parse('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const bls1 = blsPrivateKeySchema.parse('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    const bls2 = blsPrivateKeySchema.parse('0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc');

    const keystore1: KeyStore = {
      schemaVersion: 1,
      validators: [
        {
          attester: { eth, bls: bls1 },
          feeRecipient,
        },
      ],
    };

    const keystore2: KeyStore = {
      schemaVersion: 1,
      validators: [
        {
          attester: { eth, bls: bls2 }, // same eth, different bls
          feeRecipient,
        },
      ],
    };

    expect(() => mergeKeystores([keystore1, keystore2])).toThrow(KeyStoreLoadError);
    expect(() => mergeKeystores([keystore1, keystore2])).toThrow(/Duplicate attester address/);
    expect(() => mergeKeystores([keystore1, keystore2])).not.toThrow(eth);
    expect(() => mergeKeystores([keystore1, keystore2])).not.toThrow(bls1);
    expect(() => mergeKeystores([keystore1, keystore2])).not.toThrow(bls2);
  });

  it('should allow unique attester addresses across keystores', () => {
    logger.info('Testing unique attester addresses');

    const keystore1: KeyStore = {
      schemaVersion: 1,
      validators: [
        {
          attester: EthAddress.fromString('0x1111111111111111111111111111111111111111'),
          feeRecipient,
        },
      ],
    };

    const keystore2: KeyStore = {
      schemaVersion: 1,
      validators: [
        {
          attester: EthAddress.fromString('0x2222222222222222222222222222222222222222'), // Different!
          feeRecipient,
        },
      ],
    };

    expect(() => mergeKeystores([keystore1, keystore2])).not.toThrow();

    const merged = mergeKeystores([keystore1, keystore2]);
    logger.info('Successfully merged keystores with unique attesters');
    expect(merged.validators).toHaveLength(2);
  });

  it('should merge multiple slasher configurations', () => {
    const keystore1: KeyStore = {
      schemaVersion: 1,
      slasher: ethPrivateKeySchema.parse('0x1111111111111111111111111111111111111111111111111111111111111111'),
    };

    const keystore2: KeyStore = {
      schemaVersion: 1,
      slasher: [
        ethPrivateKeySchema.parse('0x2222222222222222222222222222222222222222222222222222222222222222'),
        ethPrivateKeySchema.parse('0x3333333333333333333333333333333333333333333333333333333333333333'),
      ],
    };

    const merged = mergeKeystores([keystore1, keystore2]);

    // Expect merged.slasher to be an array of all entries
    expect(Array.isArray(merged.slasher)).toBe(true);
    const slashers = merged.slasher as unknown[];
    expect(slashers).toHaveLength(3);
    expect(slashers).toEqual([
      '0x1111111111111111111111111111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222222222222222222222222222',
      '0x3333333333333333333333333333333333333333333333333333333333333333',
    ]);

    // Ensure manager expands all slasher accounts into signers
    const manager = new KeystoreManager(merged);
    const signers = manager.createSlasherSigners();
    expect(signers).toHaveLength(3);
  });

  it('should merge multiple top-level publisher configurations', () => {
    const pub1 = ethPrivateKeySchema.parse('0x1111111111111111111111111111111111111111111111111111111111111111');
    const pub2 = ethPrivateKeySchema.parse('0x2222222222222222222222222222222222222222222222222222222222222222');
    const pub3 = ethPrivateKeySchema.parse('0x3333333333333333333333333333333333333333333333333333333333333333');
    const attester1 = ethPrivateKeySchema.parse('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const attester2 = ethPrivateKeySchema.parse('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    const keystore1: KeyStore = {
      schemaVersion: 2,
      publisher: pub1,
      feeRecipient,
      validators: [
        {
          attester: attester1,
        },
      ],
    };

    const keystore2: KeyStore = {
      schemaVersion: 2,
      publisher: [pub2, pub3],
      feeRecipient,
      validators: [
        {
          attester: attester2,
        },
      ],
    };

    const merged = mergeKeystores([keystore1, keystore2]);

    // Expect merged.publisher to be an array of all entries
    expect(Array.isArray(merged.publisher)).toBe(true);
    const publishers = merged.publisher as unknown[];
    expect(publishers).toHaveLength(3);
    expect(publishers).toEqual([pub1, pub2, pub3]);
  });

  it('should throw an error when merging v1 and v2 keystores', () => {
    const v1Keystore: KeyStore = {
      schemaVersion: 1,
      validators: [
        {
          attester: ethPrivateKeySchema.parse('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
          feeRecipient,
        },
      ],
    };

    const v2Keystore: KeyStore = {
      schemaVersion: 2,
      feeRecipient,
      publisher: ethPrivateKeySchema.parse('0x1111111111111111111111111111111111111111111111111111111111111111'),
      validators: [
        {
          attester: ethPrivateKeySchema.parse('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'),
        },
      ],
    };

    expect(() => mergeKeystores([v1Keystore, v2Keystore])).toThrow(KeyStoreLoadError);
    expect(() => mergeKeystores([v1Keystore, v2Keystore])).toThrow(
      /Cannot merge keystores with different schema versions/,
    );
    expect(() => mergeKeystores([v1Keystore, v2Keystore])).toThrow(/keystores\[0\].schemaVersion/);
  });

  it('should use last-one-wins for top-level publisher when mnemonics are involved', () => {
    const publisherKey = ethPrivateKeySchema.parse(
      '0x2222222222222222222222222222222222222222222222222222222222222222',
    );
    const keystore1: KeyStore = {
      schemaVersion: 2,
      publisher: {
        mnemonic: 'test test test test test test test test test test test junk',
        addressCount: 2,
      },
      feeRecipient,
      validators: [
        {
          attester: ethPrivateKeySchema.parse('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
        },
      ],
    };

    const keystore2: KeyStore = {
      schemaVersion: 2,
      publisher: publisherKey,
      feeRecipient,
      validators: [
        {
          attester: ethPrivateKeySchema.parse('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'),
        },
      ],
    };

    const merged = mergeKeystores([keystore1, keystore2]);

    // Should use the second one (last-one-wins when mnemonic is involved)
    expect(merged.publisher).toBe(publisherKey);
  });

  it('should detect duplicate attester addresses across JSON V3 and private key after resolution', async () => {
    // Create a temp directory with one JSON V3 keystore whose address matches a given private key
    const { Wallet } = await import('@ethersproject/wallet');
    const { mkdtempSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');

    const password = 'dup-pass';
    const privateKey = ethPrivateKeySchema.parse('0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef');
    const wallet = new Wallet(privateKey);
    const keystoreJson = await wallet.encrypt(password);

    const dir = mkdtempSync(join(tmpdir(), 'jsonv3-dup-'));
    const file = join(dir, 'a.json');
    writeFileSync(file, keystoreJson);

    const keystore: KeyStore = {
      schemaVersion: 1,
      validators: [
        {
          attester: privateKey,
          feeRecipient,
        },
        {
          attester: { path: dir, password },
          feeRecipient,
        },
      ],
    };

    const manager = new KeystoreManager(keystore);
    expect(() => manager.validateResolvedUniqueAttesterAddresses()).toThrow(KeystoreError);
    expect(() => manager.validateResolvedUniqueAttesterAddresses()).toThrow(/Duplicate attester address/);
    expect(() => manager.validateResolvedUniqueAttesterAddresses()).not.toThrow(privateKey);
  });

  // Integration tests moved from examples.integration.test.ts
  describe('Examples integration (schema validation)', () => {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    const examplesDir = join(__dirname, '../examples');

    const v1ExampleFiles = [
      'simple-validator.json',
      'multiple-validators-remote.json',
      'simple-prover.json',
      'prover-with-single-publisher.json',
      'prover-with-mnemonic-publisher.json',
      'validator-null.json',
      'prover-with-publishers-and-funding-account.json',
      'everything.json',
      'simple-relayer.json',
    ];

    const v2ExampleFiles = ['validator-with-top-level-defaults.json'];

    for (const file of v1ExampleFiles) {
      it(`should load and validate v1/${file}`, () => {
        const path = join(examplesDir, 'v1', file);
        expect(() => loadKeystoreFile(path)).not.toThrow();
        const ks = loadKeystoreFile(path);
        expect(ks.schemaVersion).toBe(1);
      });
    }

    for (const file of v2ExampleFiles) {
      it(`should load and validate v2/${file}`, () => {
        const path = join(examplesDir, 'v2', file);
        expect(() => loadKeystoreFile(path)).not.toThrow();
        const ks = loadKeystoreFile(path);
        expect(ks.schemaVersion).toBe(2);
      });
    }
  });

  it('should initialize every type from everything.json', () => {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    const examplesDir = join(__dirname, '../examples');
    const path = join(examplesDir, 'v1', 'everything.json');

    const ks = loadKeystoreFile(path);

    // File-level remote signer
    expect(ks.remoteSigner).toBeDefined();

    // File-level funding account
    expect(ks.fundingAccount).toBeDefined();
    expect(ks.fundingAccount).toBe('0x0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a');

    // Slasher: array with mixed account types (private key, address, remote signer account, mnemonic)
    expect(ks.slasher).toBeDefined();
    expect(Array.isArray(ks.slasher)).toBe(true);
    expect(Array.isArray(ks.slasher) && ks.slasher.length).toBeGreaterThanOrEqual(4);

    // Validators present
    expect(ks.validators).toBeDefined();
    expect(ks.validators!.length).toBeGreaterThanOrEqual(2);

    // Validator[0] checks
    const v0 = ks.validators![0];
    expect(v0.attester).toBeDefined(); // mnemonic config
    expect(v0.coinbase).toBeDefined();
    expect(v0.publisher).toBeDefined(); // array including private key, address, remote signer account, json v3 dir
    expect(
      v0.feeRecipient!.equals(
        AztecAddress.fromStringUnsafe('0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef'),
      ),
    ).toBeTruthy();
    expect(typeof v0.remoteSigner === 'string').toBe(true);

    // Validator[1] checks
    const v1 = ks.validators![1];
    expect(Array.isArray(v1.attester)).toBe(true);
    expect(v1.publisher).toBeDefined(); // mnemonic config
    expect(
      v1.feeRecipient!.equals(
        AztecAddress.fromStringUnsafe('0x0bcdef0bcdef0bcdef0bcdef0bcdef0bcdef0bcdef0bcdef0bcdef0bcdef0bcd'),
      ),
    ).toBeTruthy();
    expect(v1.fundingAccount).toBeDefined();
    expect(v1.fundingAccount).toBe('0x0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b');

    // Prover complex type
    expect(ks.prover).toBeDefined();
    const prover = ks.prover as ProverKeyStoreWithId;
    expect(prover.id.equals(EthAddress.fromString('0x1234567890123456789012345678901234567890'))).toBeTruthy();
    expect(Array.isArray(prover.publisher)).toBe(true);
  });
});
