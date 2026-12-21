/* eslint-disable camelcase */
import { GSEContract } from '@aztec-labs/ethereum/contracts';
import { deriveBlsKeyFromMnemonic } from '@aztec-labs/foundation/crypto/bls';
import { computeBn254G1PublicKey, computeBn254G2PublicKey } from '@aztec-labs/foundation/crypto/bn254';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn } from '@aztec-labs/foundation/log';
import { bufferToHex } from '@aztec-labs/foundation/string';
import { keystoreSchema } from '@aztec-labs/node-keystore/schemas';
import type { AttesterAccount, BLSAccount, EthAccount } from '@aztec-labs/node-keystore/types';
import { jest } from '@jest/globals';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { Buffer } from 'buffer';
import { getAddress } from 'viem';
import { generateMnemonic, mnemonicToAccount, privateKeyToAddress } from 'viem/accounts';

import { assertWithinProofOfPossessionGasLimit, processAttesterAccounts } from './staker.js';

// Utility functions to generate random test data
function generateRandomMnemonic(): string {
  return generateMnemonic(wordlist);
}

function deriveKeysFromMnemonic(mnemonic: string, accountIndex = 0, addressIndex = 0) {
  const account = mnemonicToAccount(mnemonic, { accountIndex, addressIndex });
  const blsPrivateKey = deriveBlsKeyFromMnemonic(
    mnemonic,
    `m/12381'/3600'/${accountIndex}'/0/${addressIndex}`,
  ) as BLSAccount;

  return {
    ethPrivateKey: account.getHdKey().privateKey
      ? (bufferToHex(Buffer.from(account.getHdKey().privateKey!)) as EthAccount)
      : (account.address as any),
    blsPrivateKey,
  };
}

/** Parses an attester the way `loadKeystoreFile` does, which turns bare addresses into `EthAddress` instances. */
function attesterFromKeystore(attester: unknown) {
  const keystore = keystoreSchema.parse({
    schemaVersion: 2,
    feeRecipient: '0x' + '01'.padStart(64, '0'),
    validators: [{ attester }],
  });
  const [validator] = keystore.validators ?? [];
  if (!validator) {
    throw new Error('Expected the keystore to hold one validator');
  }
  return validator.attester;
}

describe('staker command', () => {
  let mockGse: GSEContract;
  let makeRegistrationTupleCallCount: number;
  let makeRegistrationTupleCalls: bigint[];

  beforeEach(() => {
    makeRegistrationTupleCallCount = 0;
    makeRegistrationTupleCalls = [];

    // Mock GSEContract with makeRegistrationTuple
    mockGse = {
      makeRegistrationTuple: (secretKey: bigint) => {
        makeRegistrationTupleCallCount++;
        makeRegistrationTupleCalls.push(secretKey);

        // Simple mock that returns a deterministic proof of possession
        // In reality, this would call the contract
        const x = BigInt('0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef');
        const y = BigInt('0xfedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321');
        return {
          proofOfPossession: { x, y },
          publicKey: { x, y },
        };
      },
    } as any;
  });

  describe('processAttesterAccounts', () => {
    it('should correctly derive G1 public key from BLS private key', async () => {
      const mnemonic = generateRandomMnemonic();
      const { ethPrivateKey, blsPrivateKey } = deriveKeysFromMnemonic(mnemonic);

      const attester: AttesterAccount = {
        eth: ethPrivateKey,
        bls: blsPrivateKey,
      };

      const results = await processAttesterAccounts(attester, mockGse);

      expect(results.length).toBe(1);
      const output = results[0];

      // Independently compute the expected G1 public key
      const expectedG1 = await computeBn254G1PublicKey(blsPrivateKey as string);

      expect(output.publicKeyG1.x).toBe('0x' + expectedG1.x.toString(16).padStart(64, '0'));
      expect(output.publicKeyG1.y).toBe('0x' + expectedG1.y.toString(16).padStart(64, '0'));
    });

    it('should correctly derive G2 public key from BLS private key', async () => {
      const mnemonic = generateRandomMnemonic();
      const { ethPrivateKey, blsPrivateKey } = deriveKeysFromMnemonic(mnemonic);

      const attester: AttesterAccount = {
        eth: ethPrivateKey,
        bls: blsPrivateKey,
      };

      const results = await processAttesterAccounts(attester, mockGse);

      expect(results.length).toBe(1);
      const output = results[0];

      // Independently compute the expected G2 public key
      const expectedG2 = await computeBn254G2PublicKey(blsPrivateKey as string);

      expect(output.publicKeyG2.x0).toBe('0x' + expectedG2.x.c0.toString(16).padStart(64, '0'));
      expect(output.publicKeyG2.x1).toBe('0x' + expectedG2.x.c1.toString(16).padStart(64, '0'));
      expect(output.publicKeyG2.y0).toBe('0x' + expectedG2.y.c0.toString(16).padStart(64, '0'));
      expect(output.publicKeyG2.y1).toBe('0x' + expectedG2.y.c1.toString(16).padStart(64, '0'));
    });

    it('should correctly derive Ethereum address from private key', async () => {
      const mnemonic = generateRandomMnemonic();
      const { ethPrivateKey, blsPrivateKey } = deriveKeysFromMnemonic(mnemonic);

      const attester: AttesterAccount = {
        eth: ethPrivateKey,
        bls: blsPrivateKey,
      };

      const results = await processAttesterAccounts(attester, mockGse);

      expect(results.length).toBe(1);
      const output = results[0];

      // Independently compute the expected Ethereum address
      const expectedAddress = privateKeyToAddress(ethPrivateKey as `0x${string}`);

      expect(output.attester.toLowerCase()).toBe(expectedAddress.toLowerCase());
    });

    it('should include proof of possession from GSE contract', async () => {
      const mnemonic = generateRandomMnemonic();
      const { ethPrivateKey, blsPrivateKey } = deriveKeysFromMnemonic(mnemonic);

      const attester: AttesterAccount = {
        eth: ethPrivateKey,
        bls: blsPrivateKey,
      };

      const results = await processAttesterAccounts(attester, mockGse);

      expect(results.length).toBe(1);
      const output = results[0];

      // Verify proof of possession is present and non-empty
      expect(output.proofOfPossession).toBeDefined();
      expect(output.proofOfPossession.x).toMatch(/^0x[0-9a-fA-F]+$/);
      expect(output.proofOfPossession.y).toMatch(/^0x[0-9a-fA-F]+$/);
    });

    it('should call GSE contract with correct BLS private key as field element', async () => {
      const mnemonic = generateRandomMnemonic();
      const { ethPrivateKey, blsPrivateKey } = deriveKeysFromMnemonic(mnemonic);

      const attester: AttesterAccount = {
        eth: ethPrivateKey,
        bls: blsPrivateKey,
      };

      await processAttesterAccounts(attester, mockGse);

      // Verify the GSE contract was called with the BLS private key as a field element
      expect(makeRegistrationTupleCallCount).toBe(1);
      const expectedFieldElement = Fr.fromString(blsPrivateKey as string).toBigInt();
      expect(makeRegistrationTupleCalls[0]).toBe(expectedFieldElement);
    });

    it('should handle multiple attesters in an array', async () => {
      const mnemonic1 = generateRandomMnemonic();
      const keys1 = deriveKeysFromMnemonic(mnemonic1);

      const mnemonic2 = generateRandomMnemonic();
      const keys2 = deriveKeysFromMnemonic(mnemonic2);

      const attester1: AttesterAccount = {
        eth: keys1.ethPrivateKey,
        bls: keys1.blsPrivateKey,
      };

      const attester2: AttesterAccount = {
        eth: keys2.ethPrivateKey,
        bls: keys2.blsPrivateKey,
      };

      const results = await processAttesterAccounts([attester1, attester2], mockGse);

      expect(results.length).toBe(2);

      // Verify first attester
      const expectedG1_1 = await computeBn254G1PublicKey(keys1.blsPrivateKey as string);
      expect(results[0].publicKeyG1.x).toBe('0x' + expectedG1_1.x.toString(16).padStart(64, '0'));

      // Verify second attester
      const expectedG1_2 = await computeBn254G1PublicKey(keys2.blsPrivateKey as string);
      expect(results[1].publicKeyG1.x).toBe('0x' + expectedG1_2.x.toString(16).padStart(64, '0'));
    });

    it('should skip attester without BLS key', async () => {
      const mnemonic = generateRandomMnemonic();
      const { ethPrivateKey } = deriveKeysFromMnemonic(mnemonic);

      const attester: AttesterAccount = ethPrivateKey as any;

      const results = await processAttesterAccounts(attester, mockGse);

      expect(results.length).toBe(0);
    });

    it('should skip attester with encrypted keystore but no password', async () => {
      const mnemonic = generateRandomMnemonic();
      const { blsPrivateKey } = deriveKeysFromMnemonic(mnemonic);

      const attester: AttesterAccount = {
        eth: { path: '/tmp/nonexistent-keystore.json' },
        bls: blsPrivateKey,
      };

      const results = await processAttesterAccounts(attester, mockGse);

      // Should skip because we can't decrypt the ETH key without a password
      expect(results.length).toBe(0);
    });

    it('should handle attester with remote signer (ETH address without private key)', async () => {
      const mnemonic = generateRandomMnemonic();
      const { blsPrivateKey } = deriveKeysFromMnemonic(mnemonic);

      const attester: AttesterAccount = {
        eth: {
          address: '0x1234567890123456789012345678901234567890' as unknown as EthAddress,
          remoteSignerUrl: 'http://test',
        },
        bls: blsPrivateKey,
      };

      const results = await processAttesterAccounts(attester, mockGse);

      // Should produce output since we have both ETH address and BLS key
      expect(results.length).toBe(1);
      expect(results[0].attester).toBe('0x1234567890123456789012345678901234567890');
    });

    it('should handle an attester whose ETH account is a bare address loaded from a keystore', async () => {
      const { blsPrivateKey } = deriveKeysFromMnemonic(generateRandomMnemonic());
      const address = '0x1234567890123456789012345678901234567890';

      const results = await processAttesterAccounts(
        attesterFromKeystore({ eth: address, bls: blsPrivateKey }),
        mockGse,
      );

      expect(results.map(r => r.attester.toLowerCase())).toEqual([address]);
      const expectedG1 = await computeBn254G1PublicKey(blsPrivateKey as string);
      expect(results[0].publicKeyG1.x).toBe('0x' + expectedG1.x.toString(16).padStart(64, '0'));
    });

    it('should print every attester address checksummed, however its ETH account is given', async () => {
      const { ethPrivateKey, blsPrivateKey } = deriveKeysFromMnemonic(generateRandomMnemonic());
      const bareAddress = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045';
      const remoteSignerAddress = '0xab5801a7d398351b8be11c439e05c5b3259aec9b';
      const remoteSigner = { address: remoteSignerAddress, remoteSignerUrl: 'http://test' };

      const loaded = await processAttesterAccounts(
        attesterFromKeystore([
          { eth: bareAddress, bls: blsPrivateKey },
          { eth: remoteSigner, bls: blsPrivateKey },
        ]),
        mockGse,
      );
      const inMemory = await processAttesterAccounts(
        [
          { eth: remoteSigner as unknown as EthAccount, bls: blsPrivateKey },
          { eth: ethPrivateKey, bls: blsPrivateKey },
        ],
        mockGse,
      );
      const results = [...loaded, ...inMemory];

      expect(results.map(r => r.attester)).toEqual([
        getAddress(bareAddress),
        getAddress(remoteSignerAddress),
        getAddress(remoteSignerAddress),
        privateKeyToAddress(ethPrivateKey as `0x${string}`),
      ]);
    });

    it('should warn about each attester it skips and say why', async () => {
      const { blsPrivateKey } = deriveKeysFromMnemonic(generateRandomMnemonic());
      const bareAddress = '0x1111111111111111111111111111111111111111';
      const noPasswordAddress = '0x2222222222222222222222222222222222222222';
      const ethKeystore = '/tmp/nonexistent-eth-keystore.json';
      const ethOnlyKeystore = '/tmp/nonexistent-eth-only-keystore.json';
      const log = jest.fn<LogFn>();

      const results = await processAttesterAccounts(
        attesterFromKeystore([
          bareAddress,
          { eth: noPasswordAddress, bls: { path: '/tmp/nonexistent-bls-keystore.json' } },
          { eth: { path: ethKeystore }, bls: blsPrivateKey },
          { path: ethOnlyKeystore },
        ]),
        mockGse,
        undefined,
        log,
      );

      expect(results).toEqual([]);
      const warnings = log.mock.calls.map(([message]) => message.toLowerCase());
      expect(warnings).toEqual([
        expect.stringMatching(new RegExp(`${bareAddress}.*no bls key`)),
        expect.stringMatching(new RegExp(`${noPasswordAddress}.*bls key.*password`)),
        expect.stringMatching(new RegExp(`${ethKeystore}.*eth key.*password`)),
        expect.stringMatching(new RegExp(`${ethOnlyKeystore}.*no bls key`)),
      ]);
    });

    it('should throw on an ETH or BLS account whose shape it does not recognise', async () => {
      const { ethPrivateKey, blsPrivateKey } = deriveKeysFromMnemonic(generateRandomMnemonic());

      await expect(
        processAttesterAccounts(
          { eth: { keyId: 'unknown' }, bls: blsPrivateKey } as unknown as AttesterAccount,
          mockGse,
        ),
      ).rejects.toThrow(/eth account/i);
      await expect(
        processAttesterAccounts(
          { eth: ethPrivateKey, bls: { keyId: 'unknown' } } as unknown as AttesterAccount,
          mockGse,
        ),
      ).rejects.toThrow(/bls account/i);
    });

    it('should skip mnemonic configs', async () => {
      const mnemonic = generateRandomMnemonic();

      const mnemonicConfig = {
        mnemonic,
        addressIndex: 0,
      } as any;

      const results = await processAttesterAccounts(mnemonicConfig, mockGse);

      expect(results.length).toBe(0);
    });

    it('should produce consistent results for same private key', async () => {
      const mnemonic = generateRandomMnemonic();
      const { ethPrivateKey, blsPrivateKey } = deriveKeysFromMnemonic(mnemonic);

      const attester: AttesterAccount = {
        eth: ethPrivateKey,
        bls: blsPrivateKey,
      };

      const results1 = await processAttesterAccounts(attester, mockGse);
      const results2 = await processAttesterAccounts(attester, mockGse);

      expect(results1).toEqual(results2);
    });

    it('should produce different public keys for different private keys', async () => {
      const mnemonic1 = generateRandomMnemonic();
      const keys1 = deriveKeysFromMnemonic(mnemonic1);

      const mnemonic2 = generateRandomMnemonic();
      const keys2 = deriveKeysFromMnemonic(mnemonic2);

      const attester1: AttesterAccount = {
        eth: keys1.ethPrivateKey,
        bls: keys1.blsPrivateKey,
      };

      const attester2: AttesterAccount = {
        eth: keys2.ethPrivateKey,
        bls: keys2.blsPrivateKey,
      };

      const results1 = await processAttesterAccounts(attester1, mockGse);
      const results2 = await processAttesterAccounts(attester2, mockGse);

      expect(results1[0].publicKeyG1.x).not.toBe(results2[0].publicKeyG1.x);
      expect(results1[0].publicKeyG2.x0).not.toBe(results2[0].publicKeyG2.x0);
    });

    it('should handle BLS private key with or without 0x prefix consistently', () => {
      const privateKeyWith0x = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      const privateKeyWithout0x = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

      // Test that the Fr.fromString handles both correctly
      const fr1 = Fr.fromString(privateKeyWith0x);
      const fr2 = Fr.fromString('0x' + privateKeyWithout0x);

      expect(fr1.toBigInt()).toBe(fr2.toBigInt());
    });

    it('should format all hex values with 0x prefix and correct padding', async () => {
      const mnemonic = generateRandomMnemonic();
      const { ethPrivateKey, blsPrivateKey } = deriveKeysFromMnemonic(mnemonic);

      const attester: AttesterAccount = {
        eth: ethPrivateKey,
        bls: blsPrivateKey,
      };

      const results = await processAttesterAccounts(attester, mockGse);
      const output = results[0];

      // Check G1 public key format
      expect(output.publicKeyG1.x).toMatch(/^0x[0-9a-fA-F]{64}$/);
      expect(output.publicKeyG1.y).toMatch(/^0x[0-9a-fA-F]{64}$/);

      // Check G2 public key format
      expect(output.publicKeyG2.x0).toMatch(/^0x[0-9a-fA-F]{64}$/);
      expect(output.publicKeyG2.x1).toMatch(/^0x[0-9a-fA-F]{64}$/);
      expect(output.publicKeyG2.y0).toMatch(/^0x[0-9a-fA-F]{64}$/);
      expect(output.publicKeyG2.y1).toMatch(/^0x[0-9a-fA-F]{64}$/);

      // Check proof of possession format (may be variable length)
      expect(output.proofOfPossession.x).toMatch(/^0x[0-9a-fA-F]+$/);
      expect(output.proofOfPossession.y).toMatch(/^0x[0-9a-fA-F]+$/);
    });
  });

  describe('assertWithinProofOfPossessionGasLimit', () => {
    const TEST_MNEMONIC =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    // With TEST_MNEMONIC, the BLS key at m/12381/3600/0/0/384795 is estimated at 271,106 gas, the one at
    // m/12381/3600/0/0/1835791 at 303,107, and the one at m/12381/3600/0/0/1 at 143,916.
    const EXPENSIVE_GAS = 271_106;

    const outputsFor = async (paths: string[]) => {
      const attesters = paths.map((path, i) => ({
        eth: ('0x' + (i + 1).toString(16).padStart(64, '0')) as EthAccount,
        bls: deriveBlsKeyFromMnemonic(TEST_MNEMONIC, path) as BLSAccount,
      }));
      return await processAttesterAccounts(attesters, mockGse);
    };

    const errorMessage = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (err: Error) => err.message,
      );

    const gseWithLimit = (limit: bigint) =>
      ({
        ...mockGse,
        address: { toString: () => '0x' + '12'.repeat(20) },
        client: {
          readContract: ({ functionName }: { functionName: string }) => {
            if (functionName !== 'proofOfPossessionGasLimit') {
              throw new Error(`Unexpected call to ${functionName}`);
            }
            return Promise.resolve(limit);
          },
        },
      }) as unknown as GSEContract;

    it('accepts keys estimated within the GSE proof-of-possession gas limit', async () => {
      const outputs = await outputsFor(['m/12381/3600/0/0/1', 'm/12381/3600/0/0/384795']);
      await expect(
        assertWithinProofOfPossessionGasLimit(gseWithLimit(BigInt(EXPENSIVE_GAS)), outputs),
      ).resolves.toBeUndefined();
    });

    it('names the attesters whose keys could need more gas than the GSE gives', async () => {
      const outputs = await outputsFor(['m/12381/3600/0/0/1', 'm/12381/3600/0/0/384795']);
      const error = await errorMessage(assertWithinProofOfPossessionGasLimit(gseWithLimit(250_000n), outputs));
      expect(error).toContain('Registering these validators could fail');
      expect(error).toContain(`gives each proof-of-possession check 250000 gas`);
      expect(error).toContain(`${outputs[1].attester} (estimated at ${EXPENSIVE_GAS} gas)`);
      expect(error).not.toContain(outputs[0].attester);
    });

    it('suggests regenerating with validator-keys new and a max gas 10% below the GSE limit', async () => {
      const outputs = await outputsFor(['m/12381/3600/0/0/384795']);
      const error = await errorMessage(assertWithinProofOfPossessionGasLimit(gseWithLimit(250_000n), outputs));
      expect(error).toContain(
        'regenerate them with validator-keys new, the same mnemonic or IKM and indices, and ' +
          '--bls-key-derivation-v6 --bls-key-derivation-max-gas 225000',
      );
      expect(error).not.toMatch(/validator-keys add/);
    });

    it('suggests v6 alone when 10% below the GSE limit is at least the v6 budget', async () => {
      const outputs = await outputsFor(['m/12381/3600/0/0/1835791']);
      const error = await errorMessage(assertWithinProofOfPossessionGasLimit(gseWithLimit(300_000n), outputs));
      expect(error).toContain('(estimated at 303107 gas)');
      expect(error).toContain('indices, and --bls-key-derivation-v6.');
      expect(error).not.toContain('--bls-key-derivation-max-gas');
    });
  });
});
