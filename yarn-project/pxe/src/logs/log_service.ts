import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { GrumpkinScalar } from '@aztec-labs/foundation/curves/grumpkin';
import { type Logger, type LoggerBindings, createLogger } from '@aztec-labs/foundation/log';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import type { KeyStore } from '@aztec-labs/key-store';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { L2TipsProvider } from '@aztec-labs/stdlib/block';
import type { CompleteAddress } from '@aztec-labs/stdlib/contract';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import { type LogResult, MessagingSecret, OnchainDeliveryMode, SiloedTag } from '@aztec-labs/stdlib/logs';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';
import type { UInt64 } from '@aztec-labs/stdlib/types';

import {
  type LogRetrievalRequest,
  LogSource,
} from '../contract_function_simulator/noir-structs/log_retrieval_request.js';
import { MessagingSecretKind } from '../contract_function_simulator/noir-structs/messaging_secret_kind.js';
import type { TxOnchainContext } from '../messages/tx_resolver_service.js';
import { AddressStore } from '../storage/address_store/address_store.js';
import { assertAllowedScope } from '../storage/allowed_scopes.js';
import type { ChangeSetId } from '../storage/staged_write_coordinator.js';
import type {
  MessagingSecretSourcesStore,
  SharedSecret,
  SharedSecretKind,
} from '../storage/tagging_store/messaging_secret_sources_store.js';
import type { RecipientTaggingStore } from '../storage/tagging_store/recipient_tagging_store.js';
import {
  type LogQueryAnchor,
  type SiloedTagCache,
  getAllPrivateLogsByTags,
  getAllPublicLogsByTagsFromContract,
  syncTaggedPrivateLogs,
} from '../tagging/index.js';

/** Key used to group requests by their (fromBlock, toBlock) range so each group becomes a single node call. */
type RangeKey = string;
const rangeKey = (fromBlock?: BlockNumber, toBlock?: BlockNumber): RangeKey => `${fromBlock ?? ''}-${toBlock ?? ''}`;

/** The recipient key material that messaging secret derivation needs. */
type RecipientKeys = { completeAddress: CompleteAddress; ivsk: GrumpkinScalar; tsk: GrumpkinScalar };

/** Store reads that several secret kinds share. Each one runs on first use, at most once per fetch. */
type SharedStoreReads = {
  recipientKeys: () => Promise<RecipientKeys | undefined>;
  registeredSecrets: () => Promise<SharedSecret[]>;
};

export class LogService {
  private log: Logger;

  constructor(
    private readonly aztecNode: AztecNode,
    private readonly anchorBlockHeader: BlockHeader,
    private readonly l2TipsStore: L2TipsProvider,
    private readonly keyStore: KeyStore,
    private readonly recipientTaggingStore: RecipientTaggingStore,
    private readonly siloedTagCache: SiloedTagCache,
    private readonly messagingSecretSourcesStore: MessagingSecretSourcesStore,
    private readonly addressStore: AddressStore,
    private readonly scopes: AztecAddress[],
    private readonly changeSetId: ChangeSetId,
    private readonly implicitAccountSenders: boolean,
    bindings?: LoggerBindings,
  ) {
    this.log = createLogger('pxe:log_service', bindings);
  }

  /** Fetches all logs matching each request's tag, returning an array of log arrays (one per request). */
  public async fetchLogsByTag(
    contractAddress: AztecAddress,
    logRetrievalRequests: LogRetrievalRequest[],
  ): Promise<RetrievedTaggedLog[][]> {
    for (const request of logRetrievalRequests) {
      if (!contractAddress.equals(request.contractAddress)) {
        throw new Error(`Got a log retrieval request from ${request.contractAddress}, expected ${contractAddress}`);
      }
    }

    if (logRetrievalRequests.length === 0) {
      return [];
    }

    const anchor = await this.anchorBlockHeader.toBlockParameter();

    const [publicLogsPerRequest, privateLogsPerRequest] = await allToCompletion([
      this.#fetchPublicLogs(contractAddress, logRetrievalRequests, anchor),
      this.#fetchPrivateLogs(logRetrievalRequests, anchor),
    ]);

    return logRetrievalRequests.map((_request, i) => [
      ...publicLogsPerRequest[i].map(LogService.#toRetrievedTaggedLog),
      ...privateLogsPerRequest[i].map(LogService.#toRetrievedTaggedLog),
    ]);
  }

  async #fetchPublicLogs(
    contractAddress: AztecAddress,
    requests: LogRetrievalRequest[],
    anchor: LogQueryAnchor,
  ): Promise<LogResult[][]> {
    const indices = requests.flatMap((r, i) => (r.source !== LogSource.PRIVATE ? [i] : []));
    if (indices.length === 0) {
      return requests.map(() => []);
    }

    const resultsPerRequest: LogResult[][] = requests.map(() => []);
    const groups = LogService.#groupByRange(indices.map(i => ({ index: i, request: requests[i] })));

    await allToCompletion(
      Array.from(groups.values()).map(async group => {
        const tags = group.entries.map(e => e.request.tag);
        const results = await getAllPublicLogsByTagsFromContract(this.aztecNode, contractAddress, tags, anchor, {
          fromBlock: group.fromBlock,
          toBlock: group.toBlock,
          includeEffects: true,
        });
        group.entries.forEach((entry, i) => {
          resultsPerRequest[entry.index] = results[i];
        });
      }),
    );

    return resultsPerRequest;
  }

  async #fetchPrivateLogs(requests: LogRetrievalRequest[], anchor: LogQueryAnchor): Promise<LogResult[][]> {
    const indices = requests.flatMap((r, i) => (r.source !== LogSource.PUBLIC ? [i] : []));
    if (indices.length === 0) {
      return requests.map(() => []);
    }

    const resultsPerRequest: LogResult[][] = requests.map(() => []);
    const groups = LogService.#groupByRange(indices.map(i => ({ index: i, request: requests[i] })));

    await allToCompletion(
      Array.from(groups.values()).map(async group => {
        const siloedTags = await allToCompletion(
          group.entries.map(e => SiloedTag.computeFromTagAndApp(e.request.tag, e.request.contractAddress)),
        );
        const results = await getAllPrivateLogsByTags(this.aztecNode, siloedTags, anchor, {
          fromBlock: group.fromBlock,
          toBlock: group.toBlock,
          includeEffects: true,
        });
        group.entries.forEach((entry, i) => {
          resultsPerRequest[entry.index] = results[i];
        });
      }),
    );

    return resultsPerRequest;
  }

  /**
   * Groups requests by their (fromBlock, toBlock) range so each distinct range becomes a single node call with
   * the range pushed down into the query (no in-memory filter).
   */
  static #groupByRange(
    entries: Array<{ index: number; request: LogRetrievalRequest }>,
  ): Map<RangeKey, { fromBlock?: BlockNumber; toBlock?: BlockNumber; entries: typeof entries }> {
    const groups = new Map<RangeKey, { fromBlock?: BlockNumber; toBlock?: BlockNumber; entries: typeof entries }>();
    for (const entry of entries) {
      const fromBlock = entry.request.fromBlock.value;
      const toBlock = entry.request.toBlock.value;
      const key = rangeKey(fromBlock, toBlock);
      const existing = groups.get(key);
      if (existing) {
        existing.entries.push(entry);
      } else {
        groups.set(key, { fromBlock, toBlock, entries: [entry] });
      }
    }
    return groups;
  }

  static #toRetrievedTaggedLog(log: LogResult): RetrievedTaggedLog {
    // includeEffects: true was used, so noteHashes and nullifiers are populated. Every tx has at least one nullifier
    // (the first nullifier derived from the tx hash); empty here would indicate a buggy node.
    const noteHashes = log.noteHashes!;
    const nullifiers = log.nullifiers!;
    if (nullifiers.length === 0) {
      throw new Error(`Log for tx ${log.txHash} returned no nullifiers from the node`);
    }
    return {
      logData: log.logData,
      txHash: log.txHash,
      noteHashes,
      nullifiers,
      blockNumber: log.blockNumber,
      blockTimestamp: log.blockTimestamp,
      blockHash: log.blockHash,
      // The log index and the tx receipt both count the tx's position in `block.body.txEffects`, so this is the same
      // index a receipt reports. Note ordering depends on the two staying in agreement.
      txIndexInBlock: log.txIndexWithinBlock,
    };
  }

  /**
   * Fetches the pending tagged logs for a recipient across its messaging secrets for the contract, each with the
   * messaging secret that found it.
   *
   * @param secretKinds - Which of the secrets that PXE derives or stores for the recipient to search with.
   * @param providedSecrets - App-siloed secrets that PXE cannot enumerate itself, passed in by the contract as it
   * syncs, such as those of the handshakes it discovers onchain. PXE searches them alongside the secrets derived from
   * the recipient's keys and those registered for the recipient.
   */
  public async fetchTaggedLogs(
    contractAddress: AztecAddress,
    recipient: AztecAddress,
    secretKinds: MessagingSecretKind[],
    providedSecrets: MessagingSecret[],
  ): Promise<RetrievedTaggedLogWithMessagingSecret[]> {
    assertAllowedScope(recipient, this.scopes);

    this.log.verbose(
      `Fetching tagged logs for contract ${contractAddress.toString()} and recipient ${recipient.toString()}`,
    );

    const l2Tips = await this.l2TipsStore.getL2Tips();
    const secrets = await this.#getSecrets(contractAddress, recipient, secretKinds, providedSecrets);

    const logs = await syncTaggedPrivateLogs(
      secrets,
      this.aztecNode,
      this.recipientTaggingStore,
      this.siloedTagCache,
      this.anchorBlockHeader,
      l2Tips.finalized.block.number,
      this.changeSetId,
    );

    return logs.map(({ log, messagingSecret }) => ({ ...LogService.#toRetrievedTaggedLog(log), messagingSecret }));
  }

  /**
   * Finds the recipients that received tagged private logs in blocks after `afterBlock`. It scans the secrets of
   * every query in one batched pass, with the same windows as {@link fetchTaggedLogs}. It does not persist tagging
   * indexes, so a later {@link fetchTaggedLogs} still returns the logs it finds.
   *
   * @param deliveryModes - The delivery modes whose secrets to scan.
   */
  public async findRecipientsWithNewLogs(
    queries: RecipientLogQuery[],
    afterBlock: BlockNumber,
    deliveryModes: OnchainDeliveryMode[],
  ): Promise<AztecAddress[]> {
    for (const { recipient } of queries) {
      assertAllowedScope(recipient, this.scopes);
    }

    const recipientsBySecret = new Map<string, { secret: MessagingSecret; recipients: Set<string> }>();
    const secretsPerQuery = await allToCompletion(
      queries.map(q => this.#getSecrets(q.contract, q.recipient, q.secretKinds, q.providedSecrets)),
    );
    queries.forEach(({ recipient }, i) => {
      for (const secret of secretsPerQuery[i].filter(s => deliveryModes.includes(s.deliveryMode))) {
        const key = secret.toString();
        const entry = recipientsBySecret.get(key) ?? { secret, recipients: new Set<string>() };
        entry.recipients.add(recipient.toString());
        recipientsBySecret.set(key, entry);
      }
    });

    const l2Tips = await this.l2TipsStore.getL2Tips();
    const logs = await syncTaggedPrivateLogs(
      Array.from(recipientsBySecret.values(), ({ secret }) => secret),
      this.aztecNode,
      this.recipientTaggingStore,
      this.siloedTagCache,
      this.anchorBlockHeader,
      l2Tips.finalized.block.number,
      this.changeSetId,
      { persistIndexes: false },
    );

    const found = new Set<string>();
    for (const { log, messagingSecret } of logs) {
      if (log.blockNumber > afterBlock) {
        recipientsBySecret.get(messagingSecret.toString())!.recipients.forEach(r => found.add(r));
      }
    }
    return Array.from(found, AztecAddress.fromStringUnsafe);
  }

  /** The deduplicated messaging secrets of the given kinds for a recipient in a contract, plus the provided ones. */
  async #getSecrets(
    contractAddress: AztecAddress,
    recipient: AztecAddress,
    secretKinds: MessagingSecretKind[],
    providedSecrets: MessagingSecret[],
  ): Promise<MessagingSecret[]> {
    const storeReads: SharedStoreReads = {
      recipientKeys: once(() => this.#getRecipientKeys(recipient, contractAddress)),
      registeredSecrets: once(() => this.messagingSecretSourcesStore.getSharedSecretsForRecipient(recipient)),
    };
    const secretsPerKind = await allToCompletion(
      secretKinds.map(kind => this.#getSecretsOfKind(kind, recipient, contractAddress, storeReads)),
    );

    // These can overlap (a sender that is also a PXE account, or a registered secret that coincides with a key-derived
    // or provided one), so we deduplicate the combined set.
    const combinedSecrets = [...secretsPerKind.flat(), ...providedSecrets];
    return Array.from(new Map(combinedSecrets.map(secret => [secret.toString(), secret])).values());
  }

  #getSecretsOfKind(
    kind: MessagingSecretKind,
    recipient: AztecAddress,
    contractAddress: AztecAddress,
    storeReads: SharedStoreReads,
  ): Promise<MessagingSecret[]> {
    switch (kind) {
      case MessagingSecretKind.RECIPIENT_TSK:
        return this.#getRecipientTskSecrets(recipient, contractAddress, storeReads);
      case MessagingSecretKind.ADDRESS_DERIVED:
        return this.#getAddressDerivedSecrets(recipient, contractAddress, storeReads);
      case MessagingSecretKind.REGISTERED_ARBITRARY_SECRET:
        return this.#getRegisteredArbitrarySecrets(recipient, contractAddress, storeReads);
      case MessagingSecretKind.WALLET_REGISTERED_HANDSHAKE:
        return this.#getWalletRegisteredHandshakeSecrets(recipient, contractAddress, storeReads);
      default: {
        const _exhaustive: never = kind;
        throw new Error(`Unhandled messaging secret kind: ${_exhaustive}`);
      }
    }
  }

  /** Computes the recipient-tsk secret for each delivery mode. Needs the recipient's keys. */
  async #getRecipientTskSecrets(
    recipient: AztecAddress,
    contractAddress: AztecAddress,
    storeReads: SharedStoreReads,
  ): Promise<MessagingSecret[]> {
    const recipientKeys = await storeReads.recipientKeys();
    if (!recipientKeys) {
      return [];
    }
    return allToCompletion(
      [OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED].map(deliveryMode =>
        MessagingSecret.computeFromRecipientTsk(recipientKeys.tsk, contractAddress, recipient, deliveryMode),
      ),
    );
  }

  /** Computes one address-derived secret per known sender. Needs the recipient's keys. */
  async #getAddressDerivedSecrets(
    recipient: AztecAddress,
    contractAddress: AztecAddress,
    storeReads: SharedStoreReads,
  ): Promise<MessagingSecret[]> {
    const recipientKeys = await storeReads.recipientKeys();
    if (!recipientKeys) {
      return [];
    }

    // By default we implicitly add all PXE accounts as senders, so that we find address-derived messages between them,
    // including those an account sends to itself (recipient = us, sender = us). Without the implicit senders, the
    // recipient is still a sender, so that its messages to itself are found.
    const allSenders = [
      ...(await this.messagingSecretSourcesStore.getSenders()),
      ...(this.implicitAccountSenders ? await this.keyStore.getAccounts() : [recipient]),
    ];

    return allToCompletion(
      allSenders.map(async sender => {
        const secret = await MessagingSecret.computeAddressDerived({
          localAddress: recipientKeys.completeAddress,
          localIvsk: recipientKeys.ivsk,
          externalAddress: sender,
          app: contractAddress,
          recipient,
        });

        if (!secret) {
          // Note that all senders originate from either the MessagingSecretSourcesStore or the KeyStore.
          throw new Error(
            `Failed to compute a messaging secret for sender ${sender} - this implies this is an invalid address, which should not happen as they have been previously registered in PXE.`,
          );
        }

        return secret;
      }),
    );
  }

  /** Computes one secret per registered arbitrary secret, which is only used for unconstrained delivery. */
  async #getRegisteredArbitrarySecrets(
    recipient: AztecAddress,
    contractAddress: AztecAddress,
    storeReads: SharedStoreReads,
  ): Promise<MessagingSecret[]> {
    const registeredSecrets = await storeReads.registeredSecrets();
    return allToCompletion(
      registeredSecrets
        .filter(
          ({ kind }) =>
            MESSAGING_SECRET_KIND_OF_SHARED_SECRET[kind] === MessagingSecretKind.REGISTERED_ARBITRARY_SECRET,
        )
        .map(({ secret }) => MessagingSecret.computeFromArbitrarySecret(secret, contractAddress, recipient)),
    );
  }

  /**
   * Computes one secret per wallet registered handshake and delivery mode. A handshake-backed sender tags messages with the
   * bare app-siloed secret, one tag domain per delivery mode.
   */
  async #getWalletRegisteredHandshakeSecrets(
    recipient: AztecAddress,
    contractAddress: AztecAddress,
    storeReads: SharedStoreReads,
  ): Promise<MessagingSecret[]> {
    const registeredSecrets = await storeReads.registeredSecrets();
    return allToCompletion(
      registeredSecrets
        .filter(
          ({ kind }) =>
            MESSAGING_SECRET_KIND_OF_SHARED_SECRET[kind] === MessagingSecretKind.WALLET_REGISTERED_HANDSHAKE,
        )
        .flatMap(({ secret }) => [
          MessagingSecret.computeFromHandshakeSecret(secret, contractAddress, OnchainDeliveryMode.UNCONSTRAINED),
          MessagingSecret.computeFromHandshakeSecret(secret, contractAddress, OnchainDeliveryMode.CONSTRAINED),
        ]),
    );
  }

  /** The recipient's key material. Warns and returns undefined if PXE does not hold it. */
  async #getRecipientKeys(recipient: AztecAddress, contractAddress: AztecAddress): Promise<RecipientKeys | undefined> {
    const completeAddress = await this.addressStore.getCompleteAddress(recipient);
    if (!completeAddress || !(await this.keyStore.hasAccount(recipient))) {
      this.log.warn(`Skipping messaging secrets derived from the keys of ${recipient}, which are not held`, {
        recipient,
        contractAddress,
      });
      return undefined;
    }
    return {
      completeAddress,
      ivsk: await this.keyStore.getMasterIncomingViewingSecretKey(recipient),
      tsk: await this.keyStore.getMasterTaggingSecretKey(recipient),
    };
  }
}

/** The secrets to scan for one recipient in one contract. See {@link LogService.findRecipientsWithNewLogs}. */
export type RecipientLogQuery = {
  contract: AztecAddress;
  recipient: AztecAddress;
  secretKinds: MessagingSecretKind[];
  /** App-siloed secrets that PXE cannot enumerate from its stores, as in {@link LogService.fetchTaggedLogs}. */
  providedSecrets: MessagingSecret[];
};

/** A tagged log fetched from the node, together with the onchain context of the tx that emitted it. */
export type RetrievedTaggedLog = TxOnchainContext & {
  /** The raw log payload, tag included. */
  logData: Fr[];
  blockTimestamp: UInt64;
};

/** A tagged log found by one of a recipient's messaging secrets. */
export type RetrievedTaggedLogWithMessagingSecret = RetrievedTaggedLog & {
  /** The messaging secret whose tag found the log. */
  messagingSecret: MessagingSecret;
};

/** Wraps an async load so that it runs on the first call only, and later calls share its result. */
function once<T>(load: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => (result ??= load());
}

/** The kind that selects each registered secret. A registered secret kind without an entry fails the build. */
const MESSAGING_SECRET_KIND_OF_SHARED_SECRET: Record<SharedSecretKind, MessagingSecretKind> = {
  'arbitrary-secret': MessagingSecretKind.REGISTERED_ARBITRARY_SECRET,
  handshake: MessagingSecretKind.WALLET_REGISTERED_HANDSHAKE,
};
