import { asyncPool } from '@aztec-labs/foundation/async-pool';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { chunk } from '@aztec-labs/foundation/collection';
import type { KeyStore } from '@aztec-labs/key-store';
import { STANDARD_HANDSHAKE_REGISTRY_ADDRESS } from '@aztec-labs/standard-contracts/handshake-registry/constants';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { L2BlockId, L2TipsProvider } from '@aztec-labs/stdlib/block';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import { computeAddressSecret } from '@aztec-labs/stdlib/keys';
import { OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import {
  ALL_MESSAGING_SECRET_KINDS,
  MessagingSecretKind,
} from '../contract_function_simulator/noir-structs/messaging_secret_kind.js';
import type { PxeCaches } from '../pxe_caches.js';
import type { AddressStore } from '../storage/address_store/address_store.js';
import type { FactStore } from '../storage/fact_store/fact_store.js';
import type { ChangeSetId } from '../storage/staged_write_coordinator.js';
import type { MessagingSecretSourcesStore } from '../storage/tagging_store/messaging_secret_sources_store.js';
import type { RecipientTaggingStore } from '../storage/tagging_store/recipient_tagging_store.js';
import { getAllPrivateLogsByTags } from '../tagging/index.js';
import { LogService, type RecipientLogQuery } from './log_service.js';
import {
  type DiscoveredHandshake,
  getDiscoveredHandshakes,
  getHandshakeMessagingSecrets,
  getHandshakeSecretPoints,
  getNonInteractiveHandshakeLogTag,
  hasUndiscoveredHandshakes,
} from './registry_handshakes.js';

// Accounts are scanned in groups, a few groups at a time, so that a scan of thousands of accounts never sends all of
// its tag queries to the node at once.
const ACCOUNTS_PER_GROUP = 100;
const MAX_CONCURRENT_GROUPS = 4;

/** The PXE state that {@link findAccountsWithNewLogs} reads. */
export type FindAccountsWithNewLogsDeps = {
  aztecNode: AztecNode;
  l2TipsStore: L2TipsProvider;
  keyStore: KeyStore;
  addressStore: AddressStore;
  recipientTaggingStore: RecipientTaggingStore;
  messagingSecretSourcesStore: MessagingSecretSourcesStore;
  factStore: FactStore;
  caches: PxeCaches;
  /** Whether every account PXE holds counts as a sender. See `LogDiscoveryConfig`. */
  implicitAccountSenders: boolean;
};

/** The result of {@link findAccountsWithNewLogs}. */
export type AccountsWithNewLogs = {
  /** The accounts that received tagged private logs after the lower bound. */
  accounts: AztecAddress[];
  /** The block the scan ran at. Pass it as `since` to the next scan. */
  anchorBlock: L2BlockId;
  /**
   * Whether `accounts` holds every account that received a log after `since`. It is false when `since` is missing,
   * is not on the chain the scan ran at, or is older than the finalized block: a sync may then already have consumed
   * some of the logs. Then sync every account.
   */
  complete: boolean;
};

/**
 * Finds the accounts that received tagged private logs of `contracts` in blocks after `since`, without running
 * contract code and without writing tagging indexes.
 *
 * It searches with the secrets the default `sync_state` searches with: the secrets PXE derives or stores for each
 * account, and the secrets of the handshakes the standard HandshakeRegistry discovered for it. An account with a
 * handshake the registry has not discovered yet is also returned, as syncing it discovers the handshake and the
 * messages sent with it.
 * Secrets that a contract's custom sync handler provides are not searched.
 *
 * Unconstrained secrets scan a whole window of tags each, constrained ones about two at steady state. A caller that
 * only needs constrained deliveries can pass `deliveryModes: [OnchainDeliveryMode.CONSTRAINED]` to scan far fewer
 * tags. Interactive handshakes are then not found, since the message that creates one is unconstrained.
 */
export async function findAccountsWithNewLogs(
  deps: FindAccountsWithNewLogsDeps,
  {
    contracts,
    accounts,
    since,
    deliveryModes = [OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED],
    anchorBlockHeader,
    changeSetId,
  }: {
    contracts: AztecAddress[];
    accounts: AztecAddress[];
    since: L2BlockId | undefined;
    deliveryModes?: OnchainDeliveryMode[];
    anchorBlockHeader: BlockHeader;
    changeSetId: ChangeSetId;
  },
): Promise<AccountsWithNewLogs> {
  const anchor = await anchorBlockHeader.toBlockParameter();
  const anchorBlock = { number: anchor.number, hash: anchor.hash.toString() };
  const complete = since !== undefined && (await isCompleteLowerBound(deps, since, anchor.number));
  const afterBlock = complete ? since.number : BlockNumber.ZERO;

  const groups = chunk(accounts, ACCOUNTS_PER_GROUP);
  const found = await asyncPool(MAX_CONCURRENT_GROUPS, groups, group =>
    scanGroup(deps, group, contracts, afterBlock, deliveryModes, anchorBlockHeader, changeSetId),
  );

  return { accounts: found.flat(), anchorBlock, complete };
}

/**
 * Whether every log after `since` is still inside the scan windows. The stored tagging indexes only skip logs in
 * finalized blocks, so this holds while `since` is a canonical block at or after the finalized one.
 */
async function isCompleteLowerBound(
  { aztecNode, l2TipsStore }: FindAccountsWithNewLogsDeps,
  since: L2BlockId,
  anchorBlockNumber: BlockNumber,
): Promise<boolean> {
  const finalized = (await l2TipsStore.getL2Tips()).finalized.block.number;
  if (since.number < finalized || since.number > anchorBlockNumber) {
    return false;
  }
  const blockData = await aztecNode.getBlockData(since.number);
  return blockData?.blockHash.toString() === since.hash;
}

async function scanGroup(
  deps: FindAccountsWithNewLogsDeps,
  accounts: AztecAddress[],
  contracts: AztecAddress[],
  afterBlock: BlockNumber,
  deliveryModes: OnchainDeliveryMode[],
  anchorBlockHeader: BlockHeader,
  changeSetId: ChangeSetId,
): Promise<AztecAddress[]> {
  const logService = new LogService(
    deps.aztecNode,
    anchorBlockHeader,
    deps.l2TipsStore,
    deps.keyStore,
    deps.recipientTaggingStore,
    deps.caches.siloedTags,
    deps.messagingSecretSourcesStore,
    deps.addressStore,
    accounts,
    changeSetId,
    deps.implicitAccountSenders,
  );

  const handshakesPerAccount = await Promise.all(
    accounts.map(account => getDiscoveredHandshakes(deps.factStore, account, changeSetId)),
  );
  const queriesPerAccount = await Promise.all(
    accounts.map((account, i) => getAccountQueries(deps, account, handshakesPerAccount[i], contracts)),
  );

  const [blocksPerQuery, nonInteractiveHandshakeBlocks] = await Promise.all([
    logService.findLogBlocks(queriesPerAccount.flat(), deliveryModes),
    getNonInteractiveHandshakeLogBlocks(deps.aztecNode, accounts, anchorBlockHeader),
  ]);

  // Each account has one query per contract, then one for the registry (see `getAccountQueries`).
  const blocksPerAccount = chunk(blocksPerQuery, contracts.length + 1);
  return accounts.filter((_, i) => {
    const contractLogBlocks = blocksPerAccount[i].slice(0, contracts.length).flat();
    const interactiveHandshakeBlocks = blocksPerAccount[i][contracts.length];
    // Handshake logs are checked whatever their block, not only after `since`, so an account with a handshake that
    // no sync discovered is reported even if the handshake is older than `since`.
    return (
      contractLogBlocks.some(block => block > afterBlock) ||
      hasUndiscoveredHandshakes(
        [...interactiveHandshakeBlocks, ...nonInteractiveHandshakeBlocks[i]],
        handshakesPerAccount[i],
      )
    );
  });
}

/**
 * The queries for one account: each contract with every secret kind and the account's registry handshakes, then the
 * registry with the account's recipient-tsk secrets, which tag the messages that create its interactive handshakes.
 */
async function getAccountQueries(
  { keyStore, addressStore }: FindAccountsWithNewLogsDeps,
  account: AztecAddress,
  handshakes: DiscoveredHandshake[],
  contracts: AztecAddress[],
): Promise<RecipientLogQuery[]> {
  const completeAddress = await addressStore.getCompleteAddress(account);
  const handshakePoints =
    completeAddress && handshakes.length > 0
      ? await getHandshakeSecretPoints(
          account,
          await computeAddressSecret(
            await completeAddress.getPreaddress(),
            await keyStore.getMasterIncomingViewingSecretKey(account),
          ),
          handshakes,
        )
      : [];

  const contractQueries = await Promise.all(
    contracts.map(async contract => ({
      contract,
      recipient: account,
      secretKinds: ALL_MESSAGING_SECRET_KINDS,
      providedSecrets: await getHandshakeMessagingSecrets(handshakePoints, contract),
    })),
  );
  return [
    ...contractQueries,
    {
      contract: STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
      recipient: account,
      secretKinds: [MessagingSecretKind.RECIPIENT_TSK],
      providedSecrets: [],
    },
  ];
}

/** The block of each non-interactive handshake log of each account, from which the registry discovers handshakes. */
async function getNonInteractiveHandshakeLogBlocks(
  aztecNode: AztecNode,
  accounts: AztecAddress[],
  anchorBlockHeader: BlockHeader,
): Promise<BlockNumber[][]> {
  const tags = await Promise.all(accounts.map(getNonInteractiveHandshakeLogTag));
  const logsPerTag = await getAllPrivateLogsByTags(aztecNode, tags, await anchorBlockHeader.toBlockParameter());
  return logsPerTag.map(logs => logs.map(log => log.blockNumber));
}
