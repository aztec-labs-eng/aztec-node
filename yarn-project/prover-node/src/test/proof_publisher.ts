import { createExtendedL1Client, getPublicClient } from '@aztec-labs/ethereum/client';
import { type IL1TxObserver, type L1TxUtils, createL1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import {
  type ExitPlanner,
  type L1Builder,
  type PrivateTransport,
  createPrivateBundleTransport,
} from '@aztec-labs/ethereum/private-bundles';
import { PublisherManager } from '@aztec-labs/ethereum/publisher-manager';
import type { FakeBundleBuilder } from '@aztec-labs/ethereum/test';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import type { CheckpointData } from '@aztec-labs/stdlib/checkpoint';
import type { ProofSpendLimit, ProofSubmissionCost, PublishedProofCounter } from '@aztec-labs/stdlib/interfaces/server';
import { mock } from 'jest-mock-extended';
import type { Hex } from 'viem';
import { foundry } from 'viem/chains';

import { getProverNodeConfigFromEnv } from '../config.js';
import { createPrivateProofAttempts } from '../private-attempts/factory.js';
import type { PrivateProofAttempts, PrivateProofAttemptsDeps } from '../private-attempts/private-proof-attempts.js';
import {
  type ProofRouteConfig,
  resolveProofOffers,
  resolveProofRoutes,
} from '../private-attempts/proof-offers-config.js';
import { ProofPublishingService } from '../proof-publishing-service.js';
import { readRegistration } from '../prover-node-publisher.js';
import { ProverPublisherFactory } from '../prover-publisher-factory.js';
import type { RollupWithCheckpoints } from './rollup_with_checkpoints.js';

export const TEST_SUBMISSION_WINDOW_MS = 3_600_000;

export type TestProofPublisherOptions = {
  chain: RollupWithCheckpoints;
  builder: FakeBundleBuilder;
  /** Settings of all the builders. Defaults to only the one above, for everything. */
  builders?: L1Builder[];
  /** Without it, proofs are only offered alone. */
  planner?: ExitPlanner;
  /** Where the proofs without exits go. Defaults to the ordinary way. */
  route?: Partial<ProofRouteConfig>;
  /** Whether the node makes private attempts. It still follows the earlier ones if not. Defaults to true. */
  makesAttempts?: boolean;
  /** Whether an account that is busy or whose transaction timed out can be used if there is no other. Defaults to true. */
  allowsInvalidStates?: boolean;
  /** Keys of the accounts of the prover. */
  keys: Hex[];
  /** Where its journals are. */
  dataDirectory: string;
  /** The relay vault that the node is configured with. */
  relayVault?: EthAddress;
  /** Keeps what the proofs can earn, as a relayer in the same node does. */
  publishedProofCounter?: PublishedProofCounter;
  /** Is told of the transactions of the accounts. */
  l1TxObserver?: IL1TxObserver;
  /** Limits what the proofs of part of an epoch can cost, as a relayer in the same node does. */
  spendLimit?: ProofSpendLimit;
  /** Whether the node knows that the epoch is over. Defaults to false. */
  isEpochComplete?: () => Promise<boolean>;
  /** Runs each time that a private transport gets an offer, before it does anything. */
  beforeOffer?: () => Promise<unknown> | undefined;
  /** Defaults to the clock of the chain, which goes on. */
  dateProvider?: DateProvider;
  overrides?: Partial<PrivateProofAttemptsDeps>;
  /** What the node knows about L1, if it has not seen its last blocks. */
  getSyncedProvenCheckpoint?: () => Promise<CheckpointNumber>;
};

/** What a prover node does with proofs that are done, which it first offers to a builder. */
export class TestProofPublisher {
  private constructor(
    public readonly accounts: L1TxUtils[],
    /** Undefined if the node makes none, and never did. */
    public readonly privateAttempts: PrivateProofAttempts | undefined,
    public readonly service: ProofPublishingService,
    private readonly factory: ProverPublisherFactory,
  ) {}

  public static async start({
    chain,
    builder,
    builders = [builder.getSettings()],
    planner,
    route,
    makesAttempts = true,
    allowsInvalidStates = true,
    keys,
    dataDirectory,
    relayVault,
    publishedProofCounter,
    l1TxObserver,
    spendLimit,
    isEpochComplete = () => Promise.resolve(false),
    beforeOffer,
    dateProvider = chain.dateProvider,
    overrides,
    getSyncedProvenCheckpoint = () => chain.rollup.getProvenCheckpointNumber(),
  }: TestProofPublisherOptions): Promise<TestProofPublisher> {
    const { rollup, rpcUrl } = chain;
    const accounts = keys.map(key =>
      createL1TxUtils(
        createExtendedL1Client([rpcUrl], key, foundry, 100),
        { dateProvider, observer: l1TxObserver },
        { checkIntervalMs: 50, stallTimeMs: 100_000, cancelTxOnTimeout: false },
      ),
    );
    const factory = new ProverPublisherFactory(getProverNodeConfigFromEnv(), {
      rollupContract: rollup,
      publisherManager: new PublisherManager(accounts, { publisherAllowInvalidStates: allowsInvalidStates }),
      relayVault,
    });
    if (publishedProofCounter) {
      factory.setPublishedProofCounter(publishedProofCounter);
    }
    await factory.start();
    const storeConfig = { dataDirectory, dataStoreMapSizeKb: 10_000 };
    const l1Config = { l1ChainId: foundry.id, l1RpcUrls: [rpcUrl] };
    const getAccounts = () => factory.getAccounts();
    // All the proofs go the same way unless a test says otherwise.
    const { proverNodeProofRoute = 'public' } = route ?? {};
    const config = { ...l1Config, dataDirectory, proverNodeFastProofRoute: proverNodeProofRoute, ...route };
    const offers = resolveProofOffers(config, resolveProofRoutes(config, { hasFastProofs: true }), {
      getAccounts,
      builders,
      joint: createPrivateBundleTransport({ ...l1Config, builders, accounts: getAccounts(), dateProvider }),
      refundRecipient: undefined,
      dateProvider,
    });
    const addHook = (transport: PrivateTransport | undefined): PrivateTransport | undefined =>
      transport && {
        getEndpointsFor: shape => transport.getEndpointsFor(shape),
        submit: async (...args) => {
          await beforeOffer?.();
          return await transport.submit(...args);
        },
      };
    const attempts = createPrivateProofAttempts(storeConfig, {
      client: getPublicClient({ l1RpcUrls: [rpcUrl], l1ChainId: foundry.id }),
      l1ChainId: foundry.id,
      rollup: chain.rollupAddress,
      offers:
        makesAttempts && offers
          ? {
              ...offers,
              joint: addHook(offers.joint),
              alone: { mandatory: addHook(offers.alone.mandatory), discretionary: addHook(offers.alone.discretionary) },
            }
          : undefined,
      findAccount: address => factory.findAccountByAddress(address),
      getSubmissionWindowMs: () => Promise.resolve(TEST_SUBMISSION_WINDOW_MS),
      config: { ethereumSlotDuration: 12 },
      dateProvider,
      pollIntervalMs: 100,
      ...overrides,
    });
    if (planner) {
      attempts?.setExitPlanner(planner);
    }
    await attempts?.start();
    const service = new ProofPublishingService({
      publisherFactory: factory,
      l2BlockSource: {
        // Each checkpoint has one block.
        getBlockNumber: async () => BlockNumber.fromCheckpointNumber(await getSyncedProvenCheckpoint()),
        isEpochComplete,
        getCheckpointsData: () =>
          Promise.resolve(
            times(chain.checkpointCount, i => mock<CheckpointData>({ checkpointNumber: CheckpointNumber(i + 1) })),
          ),
      },
      getSpendLimit: () => spendLimit,
      dateProvider,
      config: { skipSubmitProof: false },
      privateAttempts: attempts,
      getProvenCheckpoint: () => rollup.getProvenCheckpointNumber(),
      isAlreadySubmitted: async submission => {
        // The rollup only has the first epoch, whatever the proof says.
        const { registered } = await readRegistration(rollup, { ...submission, epochNumber: EpochNumber(0) });
        return registered;
      },
    });
    return new TestProofPublisher(accounts, attempts, service, factory);
  }

  public get attempts(): PrivateProofAttempts {
    if (!this.privateAttempts) {
      throw new Error('The node has no private attempts');
    }
    return this.privateAttempts;
  }

  /** Returns what a discretionary proof would cost now, or undefined if there is no account for it. */
  public estimateDiscretionaryCost(): Promise<ProofSubmissionCost | undefined> {
    return this.factory.estimateSpareCost(this.privateAttempts?.getReplaceableAccounts());
  }

  /** Writes nothing, so this is also a crash. */
  public async stop(): Promise<void> {
    this.accounts.forEach(account => account.interrupt());
    await this.service.stop();
    await this.privateAttempts?.stop();
    await this.factory.stop();
  }
}
