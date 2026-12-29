import { Contract } from '@aztec-labs/aztec.js/contracts';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import { ContractInitializationStatus, type Wallet } from '@aztec-labs/aztec.js/wallet';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { mapValues } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import type { RelayClient } from '@aztec-labs/relay-client';
import { type RelayRelease, type RollupProtocol, verifyRelayDeployment } from '@aztec-labs/relay-deployment';
import { assertNodeOfRollup, getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import {
  RELAY_DEPLOYMENTS,
  type RelayDeployment,
  type RelayManifest,
  assertWithdrawal,
  toRelayDeployment,
} from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';

import type { L2Fixture } from '../l2_fixtures.js';
import { LiveTestError } from './errors.js';
import { type LiveFixtures, computeLiveFixtures } from './fixtures.js';
import { type LiveConfig, LiveJournal } from './journal.js';
import { createJournaledClient } from './journaled_client.js';
import { L1Sender, type SpendLimits } from './l1_sender.js';
import { L2Sender } from './l2_sender.js';
import type { PollOptions } from './poll.js';
import { LIVE_APP_NAMES } from './run.js';
import type { LiveWallet } from './wallet.js';

const MAINNET_CHAIN_ID = 1;

/** What the first command chooses for a test deployment, besides its accounts. */
export type LiveSetupParams = Pick<LiveConfig, 'recipient' | 'recovery' | 'serverHost' | 'unlistedHost' | 'salt'>;

/** What a live test works with. Nothing here comes from the environment. */
export type LiveSessionOptions = SpendLimits &
  Partial<PollOptions> & {
    /** Signs with the L1 account of the tests, which nothing else can use meanwhile. */
    client: ExtendedViemWalletClient;
    node: AztecNode;
    manifest: RelayManifest;
    /** Where the journal is. Only one process can use it at a time. */
    directory: string;
    /** Opens the wallet with the node that it gets, which is not the one above. */
    openWallet: (node: AztecNode) => Promise<LiveWallet>;
    /** The L2 account that the tests have to use, to notice a wallet that has another one. */
    account: AztecAddress;
    /** Creates the journal with these values if there is none. Without them, there has to be one. */
    setup?: LiveSetupParams;
    /** Sends nothing, and works while another process uses the journal. */
    isReadOnly?: boolean;
    /** Whether it can send to L1 mainnet. Then both limits are required. */
    isMainnetAllowed?: boolean;
    registry?: EthAddress;
    protocol?: RollupProtocol;
    /** Release that the contracts have to be of, by default the one of this software. */
    release?: RelayRelease;
    log: Logger;
  };

/** The part of a manifest that says what is deployed and where. */
export type LiveManifest = Pick<
  RelayManifest,
  'l1ChainId' | 'rollup' | 'rollupVersion' | 'ledger' | 'vault' | 'executors'
>;

/** Everything that the actions of a live test use. */
export type LiveSession = {
  client: ExtendedViemWalletClient;
  /** Only for reading. What sends is {@link l1} and {@link l2}. */
  node: AztecNode;
  wallet: Wallet;
  manifest: LiveManifest;
  deployment: RelayDeployment;
  journal: LiveJournal;
  l1: Pick<L1Sender, 'send' | 'getSpent' | 'findWaiting'>;
  l2: Pick<L2Sender, 'send' | 'recover'>;
  fixtures: LiveFixtures;
  /** What apps use. What it sends is in the journal. */
  relay: Pick<RelayClient, 'recoverCredits' | 'resumeFunding' | 'settle'>;
  /** For what is not a transaction of ours. */
  polling: PollOptions;
  log: Logger;
  close: () => Promise<void>;
};

const DEFAULT_POLLING: PollOptions = { timeoutS: 30 * 60, pollingIntervalS: 5 };

/**
 * Opens the journal of a live test, once everything that identifies the network, the deployment and the accounts is
 * right, and sends again what an earlier process left halfway. Sends nothing else.
 */
export async function openLiveSession(options: LiveSessionOptions): Promise<LiveSession> {
  const { client, node, manifest, directory, openWallet, account, setup, isReadOnly = false, log } = options;
  await assertTestNetwork(options);

  const polling = {
    timeoutS: options.timeoutS ?? DEFAULT_POLLING.timeoutS,
    pollingIntervalS: options.pollingIntervalS ?? DEFAULT_POLLING.pollingIntervalS,
  };
  const { l1ChainId, rollup, rollupVersion, ledger, vault } = manifest;
  const identity = {
    l1ChainId,
    rollup,
    rollupVersion,
    ledger,
    vault,
    l1Account: EthAddress.fromString(client.account.address),
    l2Account: account,
  };
  if (setup) {
    // The ledger would never let the apps withdraw to it.
    assertWithdrawal(
      { app: account, salt: setup.salt, amount: 1n, recipient: setup.recovery },
      toRelayDeployment(manifest),
    );
  }
  const journal = isReadOnly
    ? await LiveJournal.openToRead(directory)
    : setup
      ? await LiveJournal.create(directory, { ...identity, ...setup })
      : await LiveJournal.open(directory);
  const resources = new AsyncDisposableStack();
  resources.defer(() => journal.close());
  try {
    assertSameIdentity(journal.config, identity);
    const l2 = new L2Sender(node, journal, polling, log);
    const { wallet, account: actual, stop } = await openWallet(l2.node);
    resources.defer(stop);
    await assertAccount(wallet, node, actual, account);

    const l1 = new L1Sender(client, journal, { ...options, ...polling }, log);
    const fixtures = await computeLiveFixtures(journal.config);
    if (!isReadOnly) {
      // Not before the account is right, so that it can be corrected.
      await journal.save(mapValues(fixtures.apps, ({ instance }) => instance.address));
    }
    await registerFixtures(wallet, fixtures);
    const session = {
      client,
      node,
      wallet,
      manifest,
      deployment: toRelayDeployment(manifest),
      journal,
      l1,
      l2,
      fixtures,
      polling,
      log,
      close: () => resources.disposeAsync(),
    };
    const relay = await createJournaledClient(session, manifest);
    if (!isReadOnly) {
      await l1.recover();
      await l2.recover();
    }
    return { ...session, relay };
  } catch (err) {
    await resources.disposeAsync();
    throw err;
  }
}

/**
 * Fails if this version of the tests has other contracts than the one that did the setup. Then it can still read the
 * balances of the apps in the ledger, but not call them.
 */
export function assertSameVersion({ journal, fixtures }: Pick<LiveSession, 'journal' | 'fixtures'>, reason = ''): void {
  if (LIVE_APP_NAMES.some(name => !journal.apps[name].equals(fixtures.apps[name].instance.address))) {
    throw new LiveTestError(
      'refused',
      `${reason}This version has other apps than the one that did the setup, and cannot call those. Use that version.`,
    );
  }
}

/** Returns a contract of the tests on L2, as the wallet of a session uses it. */
export function getL2Contract({ wallet }: Pick<LiveSession, 'wallet'>, { instance, artifact }: L2Fixture): Contract {
  return Contract.at(instance.address, artifact, wallet);
}

async function assertTestNetwork(options: LiveSessionOptions): Promise<void> {
  const { client, node, manifest, isReadOnly, isMainnetAllowed, maxEth, maxAztec, registry, protocol } = options;
  const { factoryKind, vault, l1ChainId } = manifest;
  if (factoryKind !== 'development' || RELAY_DEPLOYMENTS.some(known => known.vault.equals(vault))) {
    throw new LiveTestError('refused', `The deployment of vault ${vault} is for real use, so tests cannot use it.`);
  }
  if (l1ChainId === MAINNET_CHAIN_ID && !isReadOnly) {
    if (!isMainnetAllowed) {
      throw new LiveTestError('refused', 'The deployment is on L1 mainnet. Say explicitly that this can use it.');
    }
    if (maxEth === undefined || maxAztec === undefined) {
      throw new LiveTestError('refused', 'On L1 mainnet, set how much ETH and how much AZTEC this can spend.');
    }
  }
  await assertNodeOfRollup(node, manifest);
  // This also compares the chain ID of the RPC.
  const release = options.release ?? (await getRelayRelease());
  const checks = await verifyRelayDeployment(client, manifest, release, { registry, protocol, node });
  const failed = checks.filter(({ status }) => status === 'failed');
  if (failed.length > 0) {
    const reasons = failed.map(({ name, detail }) => `${name}: ${detail}`).join('; ');
    throw new LiveTestError('refused', `The deployment is not right, so tests cannot use it. ${reasons}`);
  }
}

function assertSameIdentity(config: LiveConfig, identity: Omit<LiveConfig, keyof LiveSetupParams>): void {
  for (const [name, value] of Object.entries(identity)) {
    const saved = config[name as keyof typeof identity];
    if (saved.toString() !== value.toString()) {
      throw new LiveTestError('journal', `The journal is for another ${name}: ${saved}, and this has ${value}.`);
    }
  }
}

/** Fails if the tests could not use what they send to the account. */
async function assertAccount(
  wallet: Wallet,
  node: AztecNode,
  actual: AztecAddress,
  expected: AztecAddress,
): Promise<void> {
  if (!actual.equals(expected)) {
    throw new LiveTestError(
      'refused',
      `The key and the type of the L2 account give address ${actual}, and not ${expected}. Do not send anything to an ` +
        `address before they are the same.`,
    );
  }
  const { instance, initializationStatus } = await wallet.getContractMetadata(actual);
  const needsDeployment = instance && !instance.initializationHash.isZero();
  if (needsDeployment && initializationStatus !== ContractInitializationStatus.INITIALIZED) {
    throw new LiveTestError('refused', `The L2 account ${actual} is not deployed. Deploy it first.`);
  }
  if ((await getFeeJuiceBalance(actual, node)) === 0n) {
    throw new LiveTestError('refused', `The L2 account ${actual} has no Fee Juice. Bridge some to it first.`);
  }
}

async function registerFixtures(wallet: Wallet, { l2, apps }: LiveFixtures): Promise<void> {
  for (const { instance, artifact } of [l2.token, l2.bridge, ...Object.values(apps)]) {
    await wallet.registerContract(instance, artifact);
  }
}
