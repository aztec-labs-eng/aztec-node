import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { getDefaultConfig } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DateProvider, TestDateProvider } from '@aztec-labs/foundation/timer';
import type { EthPrivateKey } from '@aztec-labs/node-keystore';
import type { SharedNodeConfig } from '@aztec-labs/node-lib/config';
import type { SequencerClientConfig, SequencerTxSenderConfig } from '@aztec-labs/sequencer-client/config';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { ValidatorClientConfig } from '@aztec-labs/validator-client/config';
import type { WorldStateHistoryRetention } from '@aztec-labs/world-state/config';
import type { Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import {
  aztecNodeConfigMappings,
  createKeyStoreForValidator,
  resolveNodeDateProvider,
  resolveNodeWorldStateHistoryRetention,
} from './config.js';

describe('resolveNodeDateProvider', () => {
  const automineSequencer = { useAutomineSequencer: true, disableValidator: false };

  it('gives a node running the automine sequencer a clock that sequencer can move', () => {
    const { dateProvider, automineDateProvider } = resolveNodeDateProvider(automineSequencer, undefined);
    expect(dateProvider).toBeInstanceOf(TestDateProvider);
    expect(automineDateProvider).toBe(dateProvider);
  });

  it('refuses an injected clock the automine sequencer cannot move', () => {
    expect(() => resolveNodeDateProvider(automineSequencer, new DateProvider())).toThrow(/requires a TestDateProvider/);
  });

  it('accepts a plain injected clock when automine is on but the sequencer is off', () => {
    const injected = new DateProvider();
    const { dateProvider, automineDateProvider } = resolveNodeDateProvider(
      { useAutomineSequencer: true, disableValidator: true },
      injected,
    );
    expect(dateProvider).toBe(injected);
    expect(automineDateProvider).toBeUndefined();
  });
});

describe('resolveNodeWorldStateHistoryRetention', () => {
  // Proof submission window of (2 + 1) * 32 = 96 checkpoints, as in the bench-10tps environment.
  const benchWindow = { proofSubmissionEpochs: 2, epochDuration: 32 };

  it('keeps 64 checkpoints by default on a prover whose window is smaller', () => {
    expect(resolveNodeWorldStateHistoryRetention(undefined, { proofSubmissionEpochs: 1, epochDuration: 8 })).toEqual({
      type: 'rolling',
      checkpoints: 64,
    });
  });

  it.each([
    [benchWindow, 96],
    [{ proofSubmissionEpochs: 100, epochDuration: 8 }, 808],
  ])('defaults a prover to its proof submission window %o', (window, checkpoints) => {
    expect(resolveNodeWorldStateHistoryRetention(undefined, window)).toEqual({ type: 'rolling', checkpoints });
  });

  it('keeps 64 checkpoints by default on a non-prover', () => {
    expect(resolveNodeWorldStateHistoryRetention(undefined, undefined)).toEqual({ type: 'rolling', checkpoints: 64 });
  });

  it('rejects a configured rolling window shorter than the proof submission window', () => {
    expect(() => resolveNodeWorldStateHistoryRetention({ type: 'rolling', checkpoints: 95 }, benchWindow)).toThrow(
      /WS_HISTORY_RETENTION.*96/,
    );
  });

  it.each([96, 128])('keeps a configured rolling window of %i checkpoints on a prover', checkpoints => {
    const configured: WorldStateHistoryRetention = { type: 'rolling', checkpoints };
    expect(resolveNodeWorldStateHistoryRetention(configured, benchWindow)).toEqual(configured);
  });

  it('keeps a configured short rolling window on a non-prover', () => {
    const configured: WorldStateHistoryRetention = { type: 'rolling', checkpoints: 2 };
    expect(resolveNodeWorldStateHistoryRetention(configured, undefined)).toEqual(configured);
  });

  it.each<WorldStateHistoryRetention>([{ type: 'archive' }, { type: 'pinned', checkpoint: CheckpointNumber(7) }])(
    'keeps configured $type retention on a prover',
    configured => {
      expect(resolveNodeWorldStateHistoryRetention(configured, benchWindow)).toEqual(configured);
    },
  );
});

function privateKeyToEthAddress(privateKey: Hex): EthAddress {
  return EthAddress.fromString(privateKeyToAddress(privateKey));
}

describe('createKeyStoreForValidator', () => {
  const mockValidatorKey1 = generatePrivateKey() as EthPrivateKey;
  const mockValidatorKey2 = generatePrivateKey() as EthPrivateKey;
  const mockPublisherKey1 = generatePrivateKey() as EthPrivateKey;
  const mockPublisherKey2 = generatePrivateKey() as EthPrivateKey;
  const mockCoinbase = EthAddress.random();
  const web3SignerUrl = 'http://web3signer:1000';
  const mockValidatorAddresses = [mockValidatorKey1, mockValidatorKey2].map(privateKeyToEthAddress);
  const mockPublisherAddresses = [mockPublisherKey1, mockPublisherKey2].map(privateKeyToEthAddress);
  let mockFeeRecipient: AztecAddress;

  const createMockConfig = (
    validatorKeys: string[] = [],
    publisherKeys: string[] = [],
    coinbase?: EthAddress,
    feeRecipient?: AztecAddress,
    web3SignerUrl?: string,
    validatorAddresses: EthAddress[] = [],
    publisherAddresses: EthAddress[] = [],
  ): SequencerTxSenderConfig & ValidatorClientConfig & SequencerClientConfig & SharedNodeConfig => {
    const mockValidatorPrivateKeys =
      validatorKeys.length > 0
        ? {
            getValue: () => validatorKeys,
          }
        : undefined;

    const mockPublisherPrivateKeys =
      publisherKeys.length > 0 ? publisherKeys.map(key => ({ getValue: () => key })) : undefined;

    return {
      validatorPrivateKeys: mockValidatorPrivateKeys,
      sequencerPublisherPrivateKeys: mockPublisherPrivateKeys,
      coinbase: coinbase,
      feeRecipient: feeRecipient,
      web3SignerUrl,
      validatorAddresses: validatorAddresses.map(addr => addr),
      sequencerPublisherAddresses: publisherAddresses.map(addr => addr),
      rollupAddress: EthAddress.random(),
    } as SequencerTxSenderConfig & ValidatorClientConfig & SequencerClientConfig & SharedNodeConfig;
  };

  beforeAll(async () => {
    mockFeeRecipient = await AztecAddress.random();
  });

  it('should return undefined when no validator keys are provided', () => {
    const config = createMockConfig([]);
    const result = createKeyStoreForValidator(config);
    expect(result).toBeUndefined();
  });

  it('should return undefined when validatorPrivateKeys is undefined', () => {
    const config = {
      ...getDefaultConfig(aztecNodeConfigMappings),
      validatorPrivateKeys: undefined,
      sequencerPublisherPrivateKeys: undefined,
      coinbase: undefined,
      feeRecipient: undefined,
      rollupAddress: EthAddress.random(),
    };
    const result = createKeyStoreForValidator(config);
    expect(result).toBeUndefined();
  });

  it('should create keystore with single validator key and default coinbase/feeRecipient', () => {
    const config = createMockConfig([mockValidatorKey1]);
    const result = createKeyStoreForValidator(config);

    const expectedCoinbase = privateKeyToEthAddress(mockValidatorKey1);
    const expectedFeeRecipient = AztecAddress.ZERO;

    expect(result).toEqual({
      schemaVersion: 1,
      slasher: undefined,
      prover: undefined,
      remoteSigner: undefined,
      validators: [
        {
          attester: [mockValidatorKey1],
          feeRecipient: expectedFeeRecipient,
          coinbase: expectedCoinbase,
          remoteSigner: undefined,
          publisher: [],
        },
      ],
    });
  });

  it('should create keystore with multiple validator keys', () => {
    const config = createMockConfig([mockValidatorKey1, mockValidatorKey2]);
    const result = createKeyStoreForValidator(config);

    const expectedCoinbase = privateKeyToEthAddress(mockValidatorKey1);

    expect(result).toEqual({
      schemaVersion: 1,
      slasher: undefined,
      prover: undefined,
      remoteSigner: undefined,
      validators: [
        {
          attester: [mockValidatorKey1, mockValidatorKey2],
          feeRecipient: AztecAddress.ZERO,
          coinbase: expectedCoinbase,
          remoteSigner: undefined,
          publisher: [],
        },
      ],
    });
  });

  it('should create keystore with custom coinbase and feeRecipient', () => {
    const config = createMockConfig([mockValidatorKey1], [], mockCoinbase, mockFeeRecipient);
    const result = createKeyStoreForValidator(config);

    expect(result).toEqual({
      schemaVersion: 1,
      slasher: undefined,
      prover: undefined,
      remoteSigner: undefined,
      validators: [
        {
          attester: [mockValidatorKey1],
          feeRecipient: mockFeeRecipient,
          coinbase: mockCoinbase,
          remoteSigner: undefined,
          publisher: [],
        },
      ],
    });
  });

  it('should create keystore with publisher keys', () => {
    const config = createMockConfig([mockValidatorKey1], [mockPublisherKey1, mockPublisherKey2]);
    const result = createKeyStoreForValidator(config);

    const expectedCoinbase = privateKeyToEthAddress(mockValidatorKey1);

    expect(result).toEqual({
      schemaVersion: 1,
      slasher: undefined,
      prover: undefined,
      remoteSigner: undefined,
      validators: [
        {
          attester: [mockValidatorKey1],
          feeRecipient: AztecAddress.ZERO,
          coinbase: expectedCoinbase,
          remoteSigner: undefined,
          publisher: [mockPublisherKey1, mockPublisherKey2],
        },
      ],
    });
  });

  it('should create keystore with all fields populated', () => {
    const config = createMockConfig(
      [mockValidatorKey1, mockValidatorKey2],
      [mockPublisherKey1],
      mockCoinbase,
      mockFeeRecipient,
    );
    const result = createKeyStoreForValidator(config);

    expect(result).toEqual({
      schemaVersion: 1,
      slasher: undefined,
      prover: undefined,
      remoteSigner: undefined,
      validators: [
        {
          attester: [mockValidatorKey1, mockValidatorKey2],
          feeRecipient: mockFeeRecipient,
          coinbase: mockCoinbase,
          remoteSigner: undefined,
          publisher: [mockPublisherKey1],
        },
      ],
    });
  });

  it('should handle empty publisher keys array', () => {
    const config = createMockConfig([mockValidatorKey1], []);
    const result = createKeyStoreForValidator(config);

    expect(result?.validators?.[0]?.publisher).toEqual([]);
  });

  it('should use first validator key for coinbase when no coinbase provided', () => {
    const config = createMockConfig([mockValidatorKey1, mockValidatorKey2]);
    const result = createKeyStoreForValidator(config);

    const expectedCoinbase = privateKeyToEthAddress(mockValidatorKey1);
    expect(result?.validators?.[0]?.coinbase?.equals(expectedCoinbase)).toBeTruthy();
  });

  it('should use AztecAddress.ZERO for feeRecipient when not provided', () => {
    const config = createMockConfig([mockValidatorKey1]);
    const result = createKeyStoreForValidator(config);

    expect(result?.validators?.[0]?.feeRecipient!.equals(AztecAddress.ZERO)).toBeTruthy();
  });

  it('should create keystore with remote signer details', () => {
    const config = createMockConfig(
      [],
      [],
      mockCoinbase,
      mockFeeRecipient,
      web3SignerUrl,
      mockValidatorAddresses,
      mockPublisherAddresses,
    );
    const result = createKeyStoreForValidator(config);

    expect(result).toEqual({
      schemaVersion: 1,
      slasher: undefined,
      prover: undefined,
      remoteSigner: undefined,
      validators: [
        {
          attester: mockValidatorAddresses,
          feeRecipient: mockFeeRecipient,
          coinbase: mockCoinbase,
          remoteSigner: web3SignerUrl,
          publisher: mockPublisherAddresses,
        },
      ],
    });
  });
});
