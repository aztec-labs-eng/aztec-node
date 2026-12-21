import { EthCheatCodes } from '@aztec-labs/ethereum/test';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { type KeystoreManager, LocalSigner } from '@aztec-labs/node-keystore';
import { getTelemetryClient } from '@aztec-labs/telemetry-client';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';

import { SequencerPublisherFactory } from '../../publisher/sequencer-publisher-factory.js';
import type { SequencerPublisher } from '../../publisher/sequencer-publisher.js';
import { type CreateAutomineSequencerArgs, createAutomineSequencer } from './automine_factory.js';

describe('createAutomineSequencer', () => {
  const attestorSigner = new LocalSigner(Buffer32.random());
  const attestor = attestorSigner.address;

  beforeEach(() => {
    // Stand in for anvil: an L1 clock an hour ahead of the node, so the first warp has to move the node clock.
    jest.spyOn(EthCheatCodes.prototype, 'setIntervalMining').mockResolvedValue();
    jest.spyOn(EthCheatCodes.prototype, 'setAutomine').mockResolvedValue();
    jest.spyOn(EthCheatCodes.prototype, 'lastBlockTimestamp').mockResolvedValue(Math.floor(Date.now() / 1000) + 3600);
    jest.spyOn(SequencerPublisherFactory.prototype, 'create').mockResolvedValue({
      publisher: mock<SequencerPublisher>({ getSenderAddress: () => EthAddress.random() }),
      attestorAddress: attestor,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeArgs(dateProvider: DateProvider): CreateAutomineSequencerArgs {
    return {
      config: {
        l1RpcUrls: ['http://127.0.0.1:1'],
        l1ChainId: 31337,
        rollupAddress: EthAddress.random(),
        inboxAddress: EthAddress.random(),
        governanceProposerAddress: EthAddress.random(),
        aztecEpochDuration: 4,
      } as CreateAutomineSequencerArgs['config'],
      l1TxUtils: [],
      funderL1TxUtils: undefined,
      publicClient: mock<ViemPublicClient>(),
      telemetry: getTelemetryClient(),
      dateProvider,
      keyStoreManager: mock<KeystoreManager>({
        getValidatorCount: () => 1,
        createAttesterSigners: () => [attestorSigner],
        createPublisherSigners: () => [],
      }),
      l1Constants: { l1GenesisTime: 0n, slotDuration: 36, ethereumSlotDuration: 12 },
      log: createLogger('sequencer:automine:test'),
      rollupContract: mock(),
      epochCache: mock(),
      blobClient: mock(),
      validatorClient: mock(),
      checkpointsBuilder: mock(),
      globalVariableBuilder: mock(),
      worldStateSynchronizer: mock(),
      archiver: mock(),
      p2pClient: mock(),
    };
  }

  it('refuses a clock it cannot move before the sequencer first tries to move it', async () => {
    const startAndWarp = async () => {
      const sequencer = await createAutomineSequencer(makeArgs(new DateProvider()));
      try {
        await sequencer.start();
        await sequencer.warpTo(0);
      } finally {
        await sequencer.stop();
      }
    };

    await expect(startAndWarp()).rejects.toThrow(/requires a TestDateProvider/);
  });
});
