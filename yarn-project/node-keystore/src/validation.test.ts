/**
 * Tests for keystore duplication check logic and validation integration
 */
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { describe, expect, it, jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { generatePrivateKey, mnemonicToAccount, privateKeyToAddress } from 'viem/accounts';

import { KeystoreError, KeystoreManager } from '../src/keystore_manager.js';
import { KeyStoreLoadError, loadKeystoreDirectory, loadKeystoreFile, mergeKeystores } from '../src/loader.js';
import { RemoteSigner } from '../src/signer.js';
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
    expect(new KeystoreManager(merged).getValidatorCount()).toBe(2);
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

    const manager = new KeystoreManager(merged);
    const slashers = manager.getSlasherAccounts();
    expect(slashers).toHaveLength(3);
    expect(slashers).toEqual([
      '0x1111111111111111111111111111111111111111111111111111111111111111',
      '0x2222222222222222222222222222222222222222222222222222222222222222',
      '0x3333333333333333333333333333333333333333333333333333333333333333',
    ]);

    const signers = manager.createSlasherSigners();
    expect(signers).toHaveLength(3);
  });

  it('keeps top-level publishers, coinbase, feeRecipient, and remoteSigner scoped to each file in any order', async () => {
    const pubA = ethPrivateKeySchema.parse(generatePrivateKey());
    const pubB = ethPrivateKeySchema.parse(generatePrivateKey());
    const attesterA = ethPrivateKeySchema.parse(generatePrivateKey());
    const attesterB = ethPrivateKeySchema.parse(generatePrivateKey());
    const coinbaseA = EthAddress.random();
    const coinbaseB = EthAddress.random();
    const feeA = await AztecAddress.random();
    const feeB = await AztecAddress.random();
    const funderA = ethPrivateKeySchema.parse(generatePrivateKey());
    const funderB = ethPrivateKeySchema.parse(generatePrivateKey());

    const makeFiles = (withFunding: boolean): [KeyStore, KeyStore] => [
      {
        schemaVersion: 2,
        publisher: pubA,
        coinbase: coinbaseA,
        feeRecipient: feeA,
        remoteSigner: 'http://signer-a.test',
        ...(withFunding ? { fundingAccount: funderA } : {}),
        validators: [{ attester: attesterA }],
      },
      {
        schemaVersion: 2,
        publisher: pubB,
        coinbase: coinbaseB,
        feeRecipient: feeB,
        remoteSigner: 'http://signer-b.test',
        ...(withFunding ? { fundingAccount: funderB } : {}),
        validators: [{ attester: attesterB }],
      },
    ];

    for (const withFunding of [false, true]) {
      const [fileA, fileB] = makeFiles(withFunding);
      for (const [first, second, expectedFirst, expectedSecond] of [
        [
          fileA,
          fileB,
          { pub: pubA, coinbase: coinbaseA, fee: feeA, attester: attesterA },
          { pub: pubB, coinbase: coinbaseB, fee: feeB, attester: attesterB },
        ],
        [
          fileB,
          fileA,
          { pub: pubB, coinbase: coinbaseB, fee: feeB, attester: attesterB },
          { pub: pubA, coinbase: coinbaseA, fee: feeA, attester: attesterA },
        ],
      ] as const) {
        const manager = new KeystoreManager(mergeKeystores([first, second]));
        const pub0 = manager.createPublisherSigners(0);
        const pub1 = manager.createPublisherSigners(1);

        expect(pub0.map(s => s.address.toString().toLowerCase())).toEqual([
          privateKeyToAddress(expectedFirst.pub).toLowerCase(),
        ]);
        expect(pub1.map(s => s.address.toString().toLowerCase())).toEqual([
          privateKeyToAddress(expectedSecond.pub).toLowerCase(),
        ]);

        const att0 = manager.createAttesterSigners(0)[0].address;
        const att1 = manager.createAttesterSigners(1)[0].address;
        expect(manager.getCoinbaseAddress(0, att0).equals(expectedFirst.coinbase)).toBe(true);
        expect(manager.getCoinbaseAddress(1, att1).equals(expectedSecond.coinbase)).toBe(true);
        expect(manager.getFeeRecipient(0).equals(expectedFirst.fee)).toBe(true);
        expect(manager.getFeeRecipient(1).equals(expectedSecond.fee)).toBe(true);
      }
    }
  });

  it('falls back to attester for publisher and coinbase instead of borrowing from another file', async () => {
    const attesterA = ethPrivateKeySchema.parse(generatePrivateKey());
    const attesterB = ethPrivateKeySchema.parse(generatePrivateKey());
    const pubB = ethPrivateKeySchema.parse(generatePrivateKey());
    const coinbaseB = EthAddress.random();
    const feeA = await AztecAddress.random();
    const feeB = await AztecAddress.random();

    const fileA: KeyStore = {
      schemaVersion: 2,
      feeRecipient: feeA,
      validators: [{ attester: attesterA }],
    };
    const fileB: KeyStore = {
      schemaVersion: 2,
      publisher: pubB,
      coinbase: coinbaseB,
      feeRecipient: feeB,
      validators: [{ attester: attesterB }],
    };

    for (const [files, indexA] of [
      [[fileA, fileB], 0],
      [[fileB, fileA], 1],
    ] as const) {
      const manager = new KeystoreManager(mergeKeystores(files));
      const attAddrA = manager.createAttesterSigners(indexA)[0].address;
      expect(manager.createPublisherSigners(indexA).map(s => s.address.toString())).toEqual([attAddrA.toString()]);
      expect(manager.getCoinbaseAddress(indexA, attAddrA).equals(attAddrA)).toBe(true);
      expect(manager.getFeeRecipient(indexA).equals(feeA)).toBe(true);
    }
  });

  it('rejects a validator file missing feeRecipient even when another file provides one', () => {
    const validFile: KeyStore = {
      schemaVersion: 2,
      feeRecipient,
      validators: [{ attester: ethPrivateKeySchema.parse(generatePrivateKey()) }],
    };
    const missingFeeFile: KeyStore = {
      schemaVersion: 2,
      validators: [{ attester: ethPrivateKeySchema.parse(generatePrivateKey()) }],
    };

    expect(() => mergeKeystores([validFile, missingFeeFile])).toThrow(KeyStoreLoadError);
    expect(() => mergeKeystores([missingFeeFile, validFile])).toThrow(KeyStoreLoadError);

    const dir = mkdtempSync(join(tmpdir(), 'keystore-dir-invalid-'));
    try {
      writeFileSync(
        join(dir, 'a.json'),
        JSON.stringify({
          schemaVersion: 2,
          feeRecipient: feeRecipient.toString(),
          validators: [{ attester: generatePrivateKey() }],
        }),
      );
      writeFileSync(
        join(dir, 'b.json'),
        JSON.stringify({
          schemaVersion: 2,
          validators: [{ attester: generatePrivateKey() }],
        }),
      );
      expect(() => loadKeystoreDirectory(dir)).toThrow(KeyStoreLoadError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows a v1 prover-only file alongside v2 validator files in any order', () => {
    const v1Prover: KeyStore = {
      schemaVersion: 1,
      remoteSigner: 'http://prover-signer.test',
      prover: {
        id: EthAddress.random(),
        publisher: EthAddress.random(),
      },
    };
    const v2Validator: KeyStore = {
      schemaVersion: 2,
      feeRecipient,
      remoteSigner: 'http://validator-signer.test',
      validators: [{ attester: ethPrivateKeySchema.parse(generatePrivateKey()) }],
    };

    for (const files of [
      [v1Prover, v2Validator],
      [v2Validator, v1Prover],
    ]) {
      const merged = mergeKeystores(files);
      const manager = new KeystoreManager(merged);
      expect(manager.getValidatorCount()).toBe(1);
      expect(manager.getProverConfig()).toEqual(v1Prover.prover);
    }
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

  it('keeps mnemonic top-level publishers scoped to their own file without last-one-wins', () => {
    const mnemonic = 'test test test test test test test test test test test junk';
    const publisherKey = ethPrivateKeySchema.parse(
      '0x2222222222222222222222222222222222222222222222222222222222222222',
    );
    const keystore1: KeyStore = {
      schemaVersion: 2,
      publisher: { mnemonic, addressCount: 2 },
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

    const manager = new KeystoreManager(mergeKeystores([keystore1, keystore2]));
    const pubs0 = manager.createPublisherSigners(0).map(s => s.address.toString().toLowerCase());
    const pubs1 = manager.createPublisherSigners(1).map(s => s.address.toString().toLowerCase());

    expect(pubs0).toEqual([
      mnemonicToAccount(mnemonic, { addressIndex: 0 }).address.toLowerCase(),
      mnemonicToAccount(mnemonic, { addressIndex: 1 }).address.toLowerCase(),
    ]);
    expect(pubs1).toEqual([privateKeyToAddress(publisherKey).toLowerCase()]);
  });

  it('resolves remoteSigner scopes per account, block, and file for validators, publishers, slashers, and prover', async () => {
    const attesterA = EthAddress.random();
    const filePubA = EthAddress.random();
    const fileFunderA = EthAddress.random();
    const blockPubA = EthAddress.random();
    const blockFunderA = EthAddress.random();
    const slasherA = EthAddress.random();
    const slasherB = EthAddress.random();
    const proverPubB = EthAddress.random();
    const proverFunderB = EthAddress.random();
    const attesterC = EthAddress.random();

    const fileA: KeyStore = {
      schemaVersion: 2,
      remoteSigner: 'http://file-a.test',
      publisher: filePubA,
      fundingAccount: fileFunderA,
      slasher: slasherA,
      feeRecipient,
      validators: [
        {
          attester: attesterA,
          remoteSigner: 'http://block-a.test',
        },
        {
          attester: ethPrivateKeySchema.parse(generatePrivateKey()),
          remoteSigner: 'http://block-a2.test',
          publisher: blockPubA,
          fundingAccount: blockFunderA,
        },
      ],
    };
    const fileB: KeyStore = {
      schemaVersion: 2,
      remoteSigner: 'http://file-b.test',
      slasher: slasherB,
      fundingAccount: proverFunderB,
      prover: { id: EthAddress.random(), publisher: proverPubB },
    };
    const fileC: KeyStore = {
      schemaVersion: 2,
      feeRecipient,
      validators: [{ attester: attesterC }],
    };

    const manager = new KeystoreManager(mergeKeystores([fileA, fileB]));

    // Lookup and HA remote signer config agree with block scope.
    expect(manager.getEffectiveRemoteSignerConfig(0, attesterA)).toBe('http://block-a.test');

    // validateSigners validates each bare account against the exact scope that declared it.
    const validateSpy = jest.spyOn(RemoteSigner, 'validateAccess').mockResolvedValue(undefined);
    try {
      await manager.validateSigners();
      expect(validateSpy).toHaveBeenCalledWith('http://block-a.test', [attesterA.toString()]);
      expect(validateSpy).toHaveBeenCalledWith(
        'http://file-a.test',
        expect.arrayContaining([filePubA.toString(), fileFunderA.toString(), slasherA.toString()]),
      );
      expect(validateSpy).toHaveBeenCalledWith(
        'http://block-a2.test',
        expect.arrayContaining([blockPubA.toString(), blockFunderA.toString()]),
      );
      expect(validateSpy).toHaveBeenCalledWith(
        'http://file-b.test',
        expect.arrayContaining([slasherB.toString(), proverPubB.toString(), proverFunderB.toString()]),
      );
    } finally {
      validateSpy.mockRestore();
    }

    // Actual signing endpoints match: file-declared publisher/funder/slasher/prover use their file's remoteSigner.
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(url => Promise.reject(new Error(typeof url === 'string' ? url : 'unexpected')));
    try {
      const msg = Buffer32.random();
      await expect(manager.createAttesterSigners(0)[0].signMessage(msg)).rejects.toThrow('http://block-a.test');
      await expect(manager.createPublisherSigners(0)[0].signMessage(msg)).rejects.toThrow('http://file-a.test');
      await expect(manager.createPublisherSigners(1)[0].signMessage(msg)).rejects.toThrow('http://block-a2.test');

      const slasherSigners = manager.createSlasherSigners();
      expect(slasherSigners).toHaveLength(2);
      await expect(slasherSigners[0].signMessage(msg)).rejects.toThrow('http://file-a.test');
      await expect(slasherSigners[1].signMessage(msg)).rejects.toThrow('http://file-b.test');

      const accounts = manager.createPublisherAccounts({ validators: true, prover: true });
      await expect(accounts.validators[0].signer.signMessage(msg)).rejects.toThrow('http://file-a.test');
      await expect(accounts.validators[0].funder!.signer.signMessage(msg)).rejects.toThrow('http://file-a.test');
      await expect(accounts.validators[1].signer.signMessage(msg)).rejects.toThrow('http://block-a2.test');
      await expect(accounts.validators[1].funder!.signer.signMessage(msg)).rejects.toThrow('http://block-a2.test');
      await expect(accounts.prover!.publishers[0].signer.signMessage(msg)).rejects.toThrow('http://file-b.test');
      await expect(accounts.prover!.publishers[0].funder!.signer.signMessage(msg)).rejects.toThrow(
        'http://file-b.test',
      );
    } finally {
      fetchSpy.mockRestore();
    }

    // File C has no remoteSigner of its own and never borrows from File A or File B.
    const managerWithC = new KeystoreManager(mergeKeystores([fileA, fileC, fileB]));
    expect(managerWithC.getEffectiveRemoteSignerConfig(2, attesterC)).toBeUndefined();
    expect(() => managerWithC.createAttesterSigners(2)).toThrow(/No remote signer configuration/);
  });

  it('skips disabled roles and unused file defaults without reading their keys', () => {
    const fileA: KeyStore = {
      schemaVersion: 2,
      feeRecipient,
      publisher: { path: '/nonexistent/unused-publisher.json' },
      fundingAccount: { path: '/nonexistent/unused-funder.json' },
      validators: [
        {
          attester: ethPrivateKeySchema.parse(generatePrivateKey()),
          publisher: ethPrivateKeySchema.parse(generatePrivateKey()),
          fundingAccount: ethPrivateKeySchema.parse(generatePrivateKey()),
        },
      ],
    };
    const fileB: KeyStore = {
      schemaVersion: 1,
      prover: { path: '/nonexistent/disabled-prover.json' },
      fundingAccount: { path: '/nonexistent/disabled-prover-funder.json' },
    };

    const manager = new KeystoreManager(mergeKeystores([fileA, fileB]));
    expect(() => manager.createPublisherAccounts({ validators: true, prover: false })).not.toThrow();
  });

  it('treats equivalent signers as identical and rejects incompatible signer sources without leaking secrets', () => {
    const mnemonic = 'test test test test test test test test test test test junk';
    const derivedAccount = mnemonicToAccount(mnemonic, { addressIndex: 0 });
    const derivedKey = ethPrivateKeySchema.parse(bufferToHex(Buffer.from(derivedAccount.getHdKey().privateKey!)));
    const derivedAddr = EthAddress.fromString(derivedAccount.address);

    // Local private key + local mnemonic for the same address are equivalent and share one signer object.
    const localMatch = new KeystoreManager(
      mergeKeystores([
        {
          schemaVersion: 2,
          feeRecipient,
          validators: [{ attester: ethPrivateKeySchema.parse(generatePrivateKey()), publisher: derivedKey }],
        },
        {
          schemaVersion: 2,
          feeRecipient,
          validators: [{ attester: ethPrivateKeySchema.parse(generatePrivateKey()), publisher: { mnemonic } }],
        },
      ]),
    );
    const matched = localMatch.createPublisherAccounts({ validators: true, prover: false });
    expect(matched.validators).toHaveLength(1);

    // Local vs remote for the same address is rejected without leaking credentials.
    const localVsRemote = new KeystoreManager(
      mergeKeystores([
        {
          schemaVersion: 2,
          feeRecipient,
          validators: [{ attester: ethPrivateKeySchema.parse(generatePrivateKey()), publisher: derivedKey }],
        },
        {
          schemaVersion: 2,
          feeRecipient,
          remoteSigner: {
            remoteSignerUrl: 'https://secret-signer.test',
            certPath: '/secret/cert',
            certPass: 'top-secret',
          },
          validators: [{ attester: ethPrivateKeySchema.parse(generatePrivateKey()), publisher: derivedAddr }],
        },
      ]),
    );
    expect(() => localVsRemote.createPublisherAccounts({ validators: true, prover: false })).toThrow(
      /Incompatible signer configurations/,
    );
    try {
      localVsRemote.createPublisherAccounts({ validators: true, prover: false });
    } catch (err) {
      expect((err as Error).message).not.toContain('top-secret');
      expect((err as Error).message).not.toContain('secret-signer.test');
      expect((err as Error).message).not.toContain('/secret/cert');
      expect((err as Error).message).not.toContain(derivedKey);
    }

    // Different remote URL or certificate password for the same address is rejected without revealing details.
    const sharedAddr = EthAddress.random();
    const diffCert = new KeystoreManager(
      mergeKeystores([
        {
          schemaVersion: 2,
          feeRecipient,
          remoteSigner: { remoteSignerUrl: 'https://signer.test', certPath: '/cert.pem', certPass: 'pass-one' },
          validators: [{ attester: ethPrivateKeySchema.parse(generatePrivateKey()), publisher: sharedAddr }],
        },
        {
          schemaVersion: 2,
          feeRecipient,
          remoteSigner: { remoteSignerUrl: 'https://signer.test', certPath: '/cert.pem', certPass: 'pass-two' },
          validators: [{ attester: ethPrivateKeySchema.parse(generatePrivateKey()), publisher: sharedAddr }],
        },
      ]),
    );
    try {
      diffCert.createPublisherAccounts({ validators: true, prover: false });
      throw new Error('expected conflict');
    } catch (err) {
      expect(err).toBeInstanceOf(KeystoreError);
      expect((err as Error).message).toMatch(/Incompatible signer configurations/);
      expect((err as Error).message).not.toContain('pass-one');
      expect((err as Error).message).not.toContain('pass-two');
      expect((err as Error).message).not.toContain('signer.test');
    }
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
