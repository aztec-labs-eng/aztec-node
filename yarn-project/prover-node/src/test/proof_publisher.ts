import { createExtendedL1Client, getPublicClient } from '@aztec-labs/ethereum/client';
import { type L1TxUtils, createL1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import { type ExitPlanner, createPrivateBundleTransport } from '@aztec-labs/ethereum/private-bundles';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import type { FakeBundleBuilder } from '@aztec-labs/ethereum/test';
import { BlockNumber, type CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { SecretValue } from '@aztec-labs/foundation/config';
import { createL1BundleStore } from '@aztec-labs/node-lib/factories';
import type { Hex } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { getProverNodeConfigFromEnv } from '../config.js';
import { PrivateProofAttempts, type PrivateProofAttemptsDeps } from '../private-attempts/private-proof-attempts.js';
import { createPrivateProofAttemptStore } from '../private-attempts/store.js';
import { ProofPublishingService } from '../proof-publishing-service.js';
import { ProverPublisherFactory } from '../prover-publisher-factory.js';
import type { RollupWithCheckpoints } from './rollup_with_checkpoints.js';

export const TEST_SUBMISSION_WINDOW_MS = 3_600_000;

export type TestProofPublisherOptions = {
  chain: RollupWithCheckpoints;
  builder: FakeBundleBuilder;
  /** Without it, there are no private attempts. */
  planner?: ExitPlanner;
  /** Keys of the accounts of the prover. */
  keys: Hex[];
  /** Where its journals are. */
  dataDirectory: string;
  overrides?: Partial<PrivateProofAttemptsDeps>;
  /** What the node knows about L1, if it has not seen its last blocks. */
  getSyncedProvenCheckpoint?: () => Promise<CheckpointNumber>;
};

/** What a prover node does with proofs that are done, which it first offers to a builder. */
export class TestProofPublisher {
  private constructor(
    public readonly accounts: L1TxUtils[],
    public readonly attempts: PrivateProofAttempts,
    public readonly service: ProofPublishingService,
    private readonly factory: ProverPublisherFactory,
  ) {}

  public static async start({
    chain,
    builder,
    planner,
    keys,
    dataDirectory,
    overrides,
    getSyncedProvenCheckpoint = () => chain.rollup.getProvenCheckpointNumber(),
  }: TestProofPublisherOptions): Promise<TestProofPublisher> {
    const { rollup, dateProvider, rpcUrl } = chain;
    const accounts = keys.map(key =>
      createL1TxUtils(
        createExtendedL1Client([rpcUrl], key, foundry, 100),
        { dateProvider },
        { checkIntervalMs: 50, stallTimeMs: 100_000, cancelTxOnTimeout: false },
      ),
    );
    const factory = new ProverPublisherFactory(getProverNodeConfigFromEnv(), {
      rollupContract: rollup,
      publisherManager: new PublisherManager(accounts, { publisherAllowInvalidStates: true }),
    });
    await factory.start();
    const storeConfig = { dataDirectory, dataStoreMapSizeKb: 10_000 };
    const attempts = new PrivateProofAttempts({
      client: getPublicClient({ l1RpcUrls: [rpcUrl], l1ChainId: foundry.id }),
      l1ChainId: foundry.id,
      rollup: chain.rollupAddress,
      openAttemptStore: () => createPrivateProofAttemptStore(storeConfig),
      openBundleStore: () => createL1BundleStore(storeConfig),
      transport: createPrivateBundleTransport({
        url: new SecretValue(builder.url),
        authKey: new SecretValue(generatePrivateKey()),
        accounts: factory.getAccounts(),
        l1ChainId: foundry.id,
        l1RpcUrls: [rpcUrl],
        dateProvider,
      }),
      findAccount: address => factory.findAccountByAddress(address),
      getSubmissionWindowMs: () => Promise.resolve(TEST_SUBMISSION_WINDOW_MS),
      config: { ethereumSlotDuration: 12, minWindowShare: 0.25 },
      dateProvider,
      pollIntervalMs: 100,
      ...overrides,
    });
    if (planner) {
      attempts.setExitPlanner(planner);
    }
    await attempts.start();
    const service = new ProofPublishingService({
      publisherFactory: factory,
      l2BlockSource: {
        // Each checkpoint has one block.
        getBlockNumber: async () => BlockNumber.fromCheckpointNumber(await getSyncedProvenCheckpoint()),
      },
      dateProvider,
      config: { skipSubmitProof: false },
      privateAttempts: attempts,
      getProvenCheckpoint: () => rollup.getProvenCheckpointNumber(),
    });
    return new TestProofPublisher(accounts, attempts, service, factory);
  }

  /** Writes nothing, so this is also a crash. */
  public async stop(): Promise<void> {
    this.accounts.forEach(account => account.interrupt());
    await this.service.stop();
    await this.attempts.stop();
    await this.factory.stop();
  }
}
