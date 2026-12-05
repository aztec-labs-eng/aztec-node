import { MAX_FR_CALLDATA_TO_ALL_ENQUEUED_CALLS, PRIVATE_CONTEXT_INPUTS_LENGTH } from '@aztec-labs/constants';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { createLogger } from '@aztec-labs/foundation/log';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import { Timer } from '@aztec-labs/foundation/timer';
import { toACVMWitness } from '@aztec-labs/simulator/client';
import {
  type FunctionAbi,
  type FunctionArtifact,
  FunctionSelector,
  type NoteSelector,
  countArgumentsSize,
} from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { siloNullifier } from '@aztec-labs/stdlib/hash';
import { PrivateContextInputs } from '@aztec-labs/stdlib/kernel';
import {
  ContractClassLog,
  ContractClassLogFields,
  MessagingSecret,
  type OnchainDeliveryMode,
  type TaggingIndexRange,
} from '@aztec-labs/stdlib/logs';
import { Note } from '@aztec-labs/stdlib/note';
import {
  CallContext,
  CountedContractClassLog,
  NoteAndSlot,
  PrivateCallExecutionResult,
  type TxContext,
} from '@aztec-labs/stdlib/tx';

import type { AuthorizeClassicalOffchainDelivery } from '../../hooks/authorize_classical_offchain_delivery.js';
import type { ResolveCustomRequest } from '../../hooks/resolve_custom_request.js';
import {
  type MessagingSecretStrategy,
  type MessagingSecretStrategyRequest,
  type ResolveMessagingSecretStrategy,
  defaultMessagingSecretStrategy,
  isMessagingSecretStrategyAvailable,
} from '../../hooks/resolve_messaging_secret_strategy.js';
import { assertAllowedScope, isAllowedScope } from '../../storage/allowed_scopes.js';
import type { SenderTaggingStore } from '../../storage/tagging_store/sender_tagging_store.js';
import { syncSenderTaggingIndexes } from '../../tagging/index.js';
import type { ExecutionNoteCache } from '../execution_note_cache.js';
import { ExecutionTaggingIndexCache } from '../execution_tagging_index_cache.js';
import type { HashedValuesCache } from '../hashed_values_cache.js';
import { Option } from '../noir-structs/option.js';
import type { RecipientInfo } from '../noir-structs/recipient_info.js';
import type { ResolvedMessagingSecretStrategy } from '../noir-structs/resolved_messaging_secret_strategy.js';
import type { IPrivateExecutionOracle } from './interfaces.js';
import { executePrivateFunction } from './private_execution.js';
import { UtilityExecutionOracle, type UtilityExecutionOracleArgs } from './utility_execution_oracle.js';

/** Args for PrivateExecutionOracle constructor. */
export type PrivateExecutionOracleArgs = UtilityExecutionOracleArgs & {
  argsHash: Fr;
  txContext: TxContext;
  protocolNullifier: Fr;
  executionCache: HashedValuesCache;
  noteCache: ExecutionNoteCache;
  taggingIndexCache: ExecutionTaggingIndexCache;
  senderTaggingStore: SenderTaggingStore;
  totalPublicCalldataCount?: number;
  sideEffectCounter?: number;
  senderForTags?: AztecAddress;
};

/**
 * The execution oracle for the private part of a transaction.
 */
export class PrivateExecutionOracle extends UtilityExecutionOracle implements IPrivateExecutionOracle {
  isPrivate = true as const;

  /**
   * New notes created during this execution.
   * It's possible that a note in this list has been nullified (in the same or other executions) and doesn't exist in
   * the ExecutionNoteCache and the final proof data. But we still include those notes in the execution result because
   * their commitments are still in the public inputs of this execution.
   * This information is only for references (currently used for tests), and is not used for any sort of constrains.
   * Users can also use this to get a clearer idea of what's happened during a simulation.
   */
  private newNotes: NoteAndSlot[] = [];
  private noteHashNullifierCounterMap: Map<number, number> = new Map();
  private contractClassLogs: CountedContractClassLog[] = [];
  private nestedExecutionResults: PrivateCallExecutionResult[] = [];

  private readonly argsHash: Fr;
  private readonly txContext: TxContext;
  private readonly protocolNullifier: Fr;
  private readonly executionCache: HashedValuesCache;
  declare protected readonly noteCache: ExecutionNoteCache;
  private readonly taggingIndexCache: ExecutionTaggingIndexCache;
  private readonly senderTaggingStore: SenderTaggingStore;
  private totalPublicCalldataCount: number;
  private readonly initialSideEffectCounter: number;
  /** Sender for tags passed in at oracle construction time. Returned by `getSenderForTags`. */
  private readonly defaultSenderForTags: AztecAddress | undefined;

  constructor(args: PrivateExecutionOracleArgs) {
    super({
      ...args,
      log: args.log ?? createLogger('simulator:client_execution_context'),
    });
    this.argsHash = args.argsHash;
    this.txContext = args.txContext;
    this.protocolNullifier = args.protocolNullifier;
    this.executionCache = args.executionCache;
    this.taggingIndexCache = args.taggingIndexCache;
    this.senderTaggingStore = args.senderTaggingStore;
    this.totalPublicCalldataCount = args.totalPublicCalldataCount ?? 0;
    this.initialSideEffectCounter = args.sideEffectCounter ?? 0;
    this.defaultSenderForTags = args.senderForTags;
  }

  public getPrivateContextInputs(): PrivateContextInputs {
    return new PrivateContextInputs(
      this.callContext,
      this.anchorBlockHeader,
      this.txContext,
      this.initialSideEffectCounter,
      this.protocolNullifier,
    );
  }

  // We still need this function until we can get user-defined ordering of structs for fn arguments
  // TODO When that is sorted out on noir side, we can use instead the utilities in serialize.ts
  /**
   * Writes the function inputs to the initial witness.
   * @param abi - The function ABI.
   * @returns The initial witness.
   */
  public getInitialWitness(abi: FunctionAbi) {
    const argumentsSize = countArgumentsSize(abi);

    const args = this.executionCache.getPreimage(this.argsHash);

    if (args?.length !== argumentsSize) {
      throw new Error(`Invalid arguments size: expected ${argumentsSize}, got ${args?.length}`);
    }

    const privateContextInputsAsFields = this.getPrivateContextInputs().toFields();
    if (privateContextInputsAsFields.length !== PRIVATE_CONTEXT_INPUTS_LENGTH) {
      throw new Error('Invalid private context inputs size');
    }

    const fields = [...privateContextInputsAsFields, ...args];
    return toACVMWitness(0, fields);
  }

  /**
   * Get the data for the newly created notes.
   */
  public getNewNotes(): NoteAndSlot[] {
    return this.newNotes;
  }

  public getNoteHashNullifierCounterMap() {
    return this.noteHashNullifierCounterMap;
  }

  /**
   * Return the contract class logs emitted during this execution.
   */
  public getContractClassLogs() {
    return this.contractClassLogs;
  }

  /**
   * Returns the tagging index ranges that were used in this execution (and that need to be stored in the db).
   */
  public getUsedTaggingIndexRanges(): TaggingIndexRange[] {
    return this.taggingIndexCache.getUsedTaggingIndexRanges();
  }

  /**
   * Return the nested execution results during this execution.
   */
  public getNestedExecutionResults() {
    return this.nestedExecutionResults;
  }

  /**
   * Get the sender for tags.
   *
   * Returns the wallet-supplied default sender that onchain messages are delivered from when the contract sets no
   * sender override (`with_sender`), in either delivery mode, or `None` if no default was provided.
   */
  public getSenderForTags(): Promise<Option<AztecAddress>> {
    return Promise.resolve(this.defaultSenderForTags ? Option.some(this.defaultSenderForTags) : Option.none());
  }

  /**
   * Resolves a custom, caller-defined request via the {@link ResolveCustomRequest} hook, which produces the response
   * however it needs to. Throws when no hook is configured, since the request cannot be served.
   */
  public async resolveCustomRequest(kind: Fr, payload: Fr[]): Promise<Fr[]> {
    const hook: ResolveCustomRequest | undefined = this.hooks?.resolveCustomRequest;
    if (!hook) {
      throw new Error('Cannot serve a request: no resolveCustomRequest hook is configured');
    }
    const contractClassId = await this.#getCurrentContractClassId(this.contractAddress);
    return hook({ contractAddress: this.contractAddress, contractClassId, kind, payload });
  }

  /**
   * Asks the wallet's {@link AuthorizeClassicalOffchainDelivery} hook to authorize delivering a message to `recipient`
   * offchain with no post-quantum secret. Authorizes it when no hook is configured.
   *
   * @throws If the hook denies the authorization.
   */
  public async authorizeClassicalOffchainDelivery(recipient: AztecAddress): Promise<void> {
    const hook: AuthorizeClassicalOffchainDelivery | undefined = this.hooks?.authorizeClassicalOffchainDelivery;
    if (!hook) {
      return;
    }

    const contractClassId = await this.#getCurrentContractClassId(this.contractAddress);
    const response = await hook({ contractAddress: this.contractAddress, contractClassId, recipient });
    if (!response.authorized) {
      const reason = response.reason ? `: ${response.reason}` : '';
      throw new Error(
        `Classical offchain delivery denied${reason}. ${this.contractAddress} attempted to deliver a message to ` +
          `${recipient}, who has not registered a post-quantum public key. ` +
          `See https://docs.aztec.network/errors/16`,
      );
    }
  }

  /**
   * Resolves the messaging secret strategy for a message via the wallet's {@link ResolveMessagingSecretStrategy} hook,
   * or {@link defaultMessagingSecretStrategy} when no hook is configured. The contract receives a ready-to-use
   * {@link ResolvedMessagingSecretStrategy}.
   */
  public async resolveMessagingSecretStrategyV2(
    sender: AztecAddress,
    recipient: AztecAddress,
    deliveryMode: OnchainDeliveryMode,
    { existingHandshake, hasPostQuantumPublicKey }: RecipientInfo,
  ): Promise<ResolvedMessagingSecretStrategy> {
    const strategy = await this.#chooseMessagingSecretStrategy({
      contractAddress: this.contractAddress,
      sender,
      recipient,
      deliveryMode,
      existingHandshake: existingHandshake.value,
      recipientTskAvailable: isAllowedScope(recipient, this.scopes) && (await this.keyStore.hasAccount(recipient)),
      recipientHasPostQuantumPublicKey: hasPostQuantumPublicKey,
    });
    return this.#toResolvedMessagingSecretStrategy(strategy, sender, recipient, deliveryMode);
  }

  async #chooseMessagingSecretStrategy(
    request: Omit<MessagingSecretStrategyRequest, 'contractClassId'>,
  ): Promise<MessagingSecretStrategy> {
    const hook: ResolveMessagingSecretStrategy | undefined = this.hooks?.resolveMessagingSecretStrategy;
    if (!hook) {
      return defaultMessagingSecretStrategy(request);
    }

    const contractClassId = await this.#getCurrentContractClassId(this.contractAddress);
    const strategy = await hook({ ...request, contractClassId });
    // This only gives the wallet a clear error before proving: the Noir circuit constrains the resolved strategy
    // against the delivery mode, which is what keeps an unavailable strategy from backing a delivery.
    if (!isMessagingSecretStrategyAvailable(request, strategy)) {
      throw new Error(
        `The resolveMessagingSecretStrategy hook chose the ${strategy.type} strategy, which ` +
          `${this.#whyMessagingSecretStrategyIsUnavailable(request, strategy)}, for a message from ${request.sender} ` +
          `to ${request.recipient} in contract ${request.contractAddress}`,
      );
    }
    return strategy;
  }

  #whyMessagingSecretStrategyIsUnavailable(
    request: Omit<MessagingSecretStrategyRequest, 'contractClassId'>,
    strategy: MessagingSecretStrategy,
  ): string {
    switch (strategy.type) {
      case 'existing-handshake':
        return 'needs the sender to have established a handshake with the recipient';
      case 'recipient-tsk':
        return isAllowedScope(request.recipient, this.scopes)
          ? "needs PXE to hold the recipient's keys"
          : "needs the recipient to be in the execution's scopes";
      case 'address-derived':
      case 'arbitrary-secret':
        return `is not available for ${request.deliveryMode} delivery`;
      case 'new-non-interactive-handshake':
      case 'new-interactive-handshake':
        throw new Error(`The ${strategy.type} messaging secret strategy is always available`);
      default: {
        const _exhaustive: never = strategy;
        throw new Error(`Unhandled messaging secret strategy: ${(_exhaustive as MessagingSecretStrategy).type}`);
      }
    }
  }

  /**
   * Resolves the class id the given contract runs at this simulation's anchor block.
   */
  async #getCurrentContractClassId(address: AztecAddress): Promise<Fr> {
    const classId = await this.anchoredContractData.getCurrentClassId(address);
    if (classId === undefined) {
      throw new Error(`Cannot resolve the current contract class for ${address}`);
    }
    return classId;
  }

  /**
   * Resolves a wallet-provided {@link MessagingSecretStrategy} into either a handshake for the contract to reuse or
   * establish, or a messaging secret ready to use.
   */
  async #toResolvedMessagingSecretStrategy(
    strategy: MessagingSecretStrategy,
    sender: AztecAddress,
    recipient: AztecAddress,
    deliveryMode: OnchainDeliveryMode,
  ): Promise<ResolvedMessagingSecretStrategy> {
    switch (strategy.type) {
      case 'existing-handshake':
        return { type: 'existing-handshake' };
      case 'new-non-interactive-handshake':
        return { type: 'new-non-interactive-handshake' };
      case 'new-interactive-handshake':
        return { type: 'new-interactive-handshake' };
      case 'address-derived': {
        const secret = await this.#computeAddressDerivedSecret(sender, recipient);
        if (secret === undefined) {
          // Callers must validate the recipient before reaching here, so an invalid one is unexpected.
          throw new Error(`Cannot derive an address-derived messaging secret for invalid recipient ${recipient}`);
        }
        return { type: 'unconstrained-secret', secret };
      }
      case 'recipient-tsk': {
        assertAllowedScope(recipient, this.scopes);
        const recipientTsk = await this.keyStore.getMasterTaggingSecretKey(recipient);
        const messagingSecret = await MessagingSecret.computeFromRecipientTsk(
          recipientTsk,
          this.contractAddress,
          recipient,
          deliveryMode,
        );
        return { type: 'recipient-tsk', secret: messagingSecret.secret };
      }
      case 'arbitrary-secret': {
        // App-silo the raw arbitrary secret point here so wallets never replicate the derivation.
        const messagingSecret = await MessagingSecret.computeFromArbitrarySecret(
          strategy.secret,
          this.contractAddress,
          recipient,
        );
        return { type: 'unconstrained-secret', secret: messagingSecret.secret };
      }
    }
  }

  /**
   * Returns the sender-side address-derived messaging secret for `(sender, recipient)`.
   *
   * The caller obtains an index via {@link getNextTaggingIndex} and computes the final tag itself.
   * The only expected `None` case is an invalid recipient address; missing sender data fails while deriving.
   *
   * @param sender - The address sending the log
   * @param recipient - The address receiving the log
   * @returns The address-derived messaging secret, or `None` if the recipient is invalid.
   */
  public async getAddressDerivedMessagingSecret(sender: AztecAddress, recipient: AztecAddress): Promise<Option<Fr>> {
    const secret = await this.#computeAddressDerivedSecret(sender, recipient);

    if (secret === undefined) {
      this.logger.warn(`Computing a messaging secret for invalid recipient ${recipient} - returning no secret`, {
        contractAddress: this.contractAddress,
      });
      return Option.none();
    }

    return Option.some(secret);
  }

  /**
   * Derives the app-siloed, recipient-directional secret from the sender's and recipient's address keys via ECDH.
   * Returns undefined if the recipient is not a valid address.
   */
  async #computeAddressDerivedSecret(sender: AztecAddress, recipient: AztecAddress): Promise<Fr | undefined> {
    assertAllowedScope(sender, this.scopes);

    const senderCompleteAddress = await this.getCompleteAddressOrFail(sender);
    const senderIvsk = await this.keyStore.getMasterIncomingViewingSecretKey(sender);
    const messagingSecret = await MessagingSecret.computeAddressDerived({
      localAddress: senderCompleteAddress,
      localIvsk: senderIvsk,
      externalAddress: recipient,
      app: this.contractAddress,
      recipient,
    });

    return messagingSecret?.secret;
  }

  /**
   * Returns the next sender-side tagging index for a given secret and delivery mode.
   *
   * @param secret - The messaging secret to allocate an index for.
   * @param deliveryMode - The sender-side index namespace.
   * @returns The next index to use for this secret.
   */
  public async getNextTaggingIndex(secret: Fr, deliveryMode: OnchainDeliveryMode): Promise<number> {
    const messagingSecret = new MessagingSecret(secret, this.contractAddress, deliveryMode);
    const index = await this.#reserveNextIndexForSecret(messagingSecret);
    this.logger.debug(
      `Incrementing ${deliveryMode} tagging index for secret in contract ${this.contractAddress} to ${index}`,
    );
    return index;
  }

  /** Resolves the next index for a given messaging secret, syncing from chain if it is missing from the in-tx cache. */
  async #reserveNextIndexForSecret(secret: MessagingSecret): Promise<number> {
    const index = await this.#getIndexToUseForSecret(secret);
    this.taggingIndexCache.setLastUsedIndex(secret, index);
    return index;
  }

  async #getIndexToUseForSecret(secret: MessagingSecret): Promise<number> {
    // If we have the tagging index in the cache, we use it. If not we obtain it from the execution data provider.
    const lastUsedIndexInTx = this.taggingIndexCache.getLastUsedIndex(secret);

    if (lastUsedIndexInTx !== undefined) {
      return lastUsedIndexInTx + 1;
    } else {
      // This is a messaging secret we've not yet used in this tx, so first sync our store to make sure its indices
      // are up to date. We do this here because this store is not synced as part of the global sync because
      // that'd be wasteful as most messaging secrets are not used in each tx.
      const [{ finalized }, anchor] = await allToCompletion([
        this.l2TipsStore.getL2Tips(),
        this.anchorBlockHeader.toBlockParameter(),
      ]);
      await syncSenderTaggingIndexes(
        secret,
        this.aztecNode,
        this.senderTaggingStore,
        this.caches.siloedTags,
        finalized.block.number,
        anchor,
        this.changeSetId,
      );

      const lastUsedIndex = await this.senderTaggingStore.getLastUsedIndex(secret, this.changeSetId);
      // If lastUsedIndex is undefined, we've never used this secret, so start from 0
      // Otherwise, the next index to use is one past the last used index
      return lastUsedIndex === undefined ? 0 : lastUsedIndex + 1;
    }
  }

  /**
   * Store values in the execution cache.
   * @param values - Values to store.
   * @returns The hash of the values.
   */
  public setHashPreimage(values: Fr[], hash: Fr) {
    return this.executionCache.store(values, hash);
  }

  /**
   * Gets values from the execution cache.
   * @param hash - Hash of the values.
   * @returns The values.
   */
  public getHashPreimage(hash: Fr): Promise<Fr[]> {
    const preimage = this.executionCache.getPreimage(hash);
    if (!preimage) {
      throw new Error(`Preimage for hash ${hash.toString()} not found in cache`);
    }
    return Promise.resolve(preimage);
  }

  /**
   * Keep track of the new note created during execution.
   * It can be used in subsequent calls (or transactions when chaining txs is possible).
   * @param owner - The owner of the note.
   * @param storageSlot - The storage slot.
   * @param randomness - The randomness injected into the note.
   * @param noteTypeId - The type ID of the note.
   * @param noteItems - The items to be included in a Note.
   * @param noteHash - A hash of the new note.
   * @returns
   */
  public notifyCreatedNote(
    owner: AztecAddress,
    storageSlot: Fr,
    randomness: Fr,
    noteTypeId: NoteSelector,
    noteItems: Fr[],
    noteHash: Fr,
    counter: number,
  ) {
    this.logger.debug(`Notified of new note with inner hash ${noteHash}`, {
      contractAddress: this.callContext.contractAddress,
      storageSlot,
      randomness,
      noteTypeId,
      counter,
    });

    const note = new Note(noteItems);
    this.noteCache.addNewNote(
      {
        contractAddress: this.callContext.contractAddress,
        owner,
        storageSlot,
        randomness,
        noteNonce: Fr.ZERO, // Nonce cannot be known during private execution.
        note,
        siloedNullifier: undefined, // Siloed nullifier cannot be known for newly created note.
        noteHash,
        isPending: true, // This note has just been created and hence is not settled yet.
      },
      counter,
    );
    this.newNotes.push(NoteAndSlot.from({ note, storageSlot, randomness, noteTypeId }));
  }

  /**
   * Adding a siloed nullifier into the current set of all pending nullifiers created
   * within the current transaction/execution.
   * @param innerNullifier - The pending nullifier to add in the list (not yet siloed by contract address).
   * @param noteHash - A hash of the new note.
   */
  public async notifyNullifiedNote(innerNullifier: Fr, noteHash: Fr, counter: number) {
    const nullifiedNoteHashCounter = await this.noteCache.nullifyNote(
      this.callContext.contractAddress,
      innerNullifier,
      noteHash,
    );
    if (nullifiedNoteHashCounter !== undefined) {
      this.noteHashNullifierCounterMap.set(nullifiedNoteHashCounter, counter);
    }
  }

  /**
   * Adding a siloed nullifier into the current set of all pending nullifiers created
   * within the current transaction/execution.
   * @param innerNullifier - The pending nullifier to add in the list (not yet siloed by contract address).
   * @param noteHash - A hash of the new note.
   */
  public notifyCreatedNullifier(innerNullifier: Fr) {
    this.logger.debug(`Notified of new inner nullifier ${innerNullifier}`, { contractAddress: this.contractAddress });
    return this.noteCache.nullifierCreated(this.callContext.contractAddress, innerNullifier);
  }

  /**
   * Check if a nullifier has been emitted in the same transaction, i.e. if notifyCreatedNullifier has been
   * called for this inner nullifier from the contract with the specified address.
   * @param innerNullifier - The inner nullifier to check.
   * @param contractAddress - Address of the contract that emitted the nullifier.
   * @returns A boolean indicating whether the nullifier is pending or not.
   */
  public async isNullifierPending(innerNullifier: Fr, contractAddress: AztecAddress): Promise<boolean> {
    const siloedNullifier = await siloNullifier(contractAddress, innerNullifier);
    const isNullifierPending = this.noteCache.getNullifiers(contractAddress).has(siloedNullifier.toBigInt());
    return Promise.resolve(isNullifierPending);
  }

  /**
   * Emit a contract class log.
   * This fn exists because we only carry a poseidon hash through the kernels, and need to
   * keep the preimage in ts for later.
   * @param contractAddress - The address of the contract emitting the log.
   * @param message - The log fields, zero-padded to `CONTRACT_CLASS_LOG_SIZE_IN_FIELDS`.
   * @param length - How many of the fields are meaningful, trailing zeros excluded.
   * @param counter - The contract class log's counter.
   */
  public notifyCreatedContractClassLog(contractAddress: AztecAddress, message: Fr[], length: number, counter: number) {
    const log = ContractClassLog.from({
      contractAddress,
      fields: new ContractClassLogFields(message),
      emittedLength: length,
    });
    this.contractClassLogs.push(new CountedContractClassLog(log, counter));
    const text = log.toBuffer().toString('hex');
    this.logger.verbose(
      `Emitted log from ContractClassRegistry: "${text.length > 100 ? text.slice(0, 100) + '...' : text}"`,
    );
  }

  #checkValidStaticCall(childExecutionResult: PrivateCallExecutionResult) {
    if (
      childExecutionResult.publicInputs.noteHashes.claimedLength > 0 ||
      childExecutionResult.publicInputs.nullifiers.claimedLength > 0 ||
      childExecutionResult.publicInputs.l2ToL1Msgs.claimedLength > 0 ||
      childExecutionResult.publicInputs.privateLogs.claimedLength > 0 ||
      childExecutionResult.publicInputs.contractClassLogsHashes.claimedLength > 0
    ) {
      throw new Error(`Static call cannot update the state, emit L2->L1 messages or generate logs`);
    }
  }

  /**
   * Calls a private function as a nested execution.
   * @param targetContractAddress - The address of the contract to call.
   * @param functionSelector - The function selector of the function to call.
   * @param argsHash - The arguments hash to pass to the function.
   * @param sideEffectCounter - The side effect counter at the start of the call.
   * @param isStaticCall - Whether the call is a static call.
   * @returns The execution result.
   */
  async callPrivateFunction(
    targetContractAddress: AztecAddress,
    functionSelector: FunctionSelector,
    argsHash: Fr,
    sideEffectCounter: number,
    isStaticCall: boolean,
  ) {
    if (!this.simulator) {
      // In practice it is only when creating inline private contexts in a Noir test using TXE that we create an
      // instance of this class without a simulator.
      throw new Error('No simulator provided, cannot perform a nested private call');
    }

    const simulatorSetupTimer = new Timer();
    this.logger.debug(
      `Calling private function ${targetContractAddress}:${functionSelector} from ${this.callContext.contractAddress}`,
    );

    isStaticCall = isStaticCall || this.callContext.isStaticCall;

    await this.contractSyncService.ensureContractSynced({
      contract: targetContractAddress,
      functionToInvokeAfterSync: functionSelector,
      utilityExecutor: this.utilityExecutor,
      anchorBlockHeader: this.anchorBlockHeader,
      changeSetId: this.changeSetId,
      scopes: this.scopes,
      triggeredBy: { address: this.callContext.contractAddress, selector: this.callContext.functionSelector },
    });

    const targetArtifact = await this.anchoredContractData.getFunctionArtifactWithDebugMetadata(
      targetContractAddress,
      functionSelector,
    );
    if (!targetArtifact) {
      throw new Error(
        `Cannot call ${targetContractAddress}:${functionSelector}: the contract is not registered. ` +
          `Register it via wallet.registerContract(...).`,
      );
    }

    const derivedTxContext = this.txContext.clone();

    const derivedCallContext = await this.deriveCallContext(targetContractAddress, targetArtifact, isStaticCall);

    const privateExecutionOracle = new PrivateExecutionOracle({
      argsHash,
      txContext: derivedTxContext,
      protocolNullifier: this.protocolNullifier,
      callContext: derivedCallContext,
      anchorBlockHeader: this.anchorBlockHeader,
      utilityExecutor: this.utilityExecutor,
      authWitnesses: this.authWitnesses,
      capsules: this.capsules,
      executionCache: this.executionCache,
      noteCache: this.noteCache,
      taggingIndexCache: this.taggingIndexCache,
      anchoredContractData: this.anchoredContractData,
      noteStore: this.noteStore,
      keyStore: this.keyStore,
      addressStore: this.addressStore,
      aztecNode: this.aztecNode,
      senderTaggingStore: this.senderTaggingStore,
      recipientTaggingStore: this.recipientTaggingStore,
      messagingSecretSourcesStore: this.messagingSecretSourcesStore,
      caches: this.caches,
      capsuleService: this.capsuleService,
      factService: this.factService,
      privateEventStore: this.privateEventStore,
      txResolver: this.txResolver,
      contractSyncService: this.contractSyncService,
      changeSetId: this.changeSetId,
      totalPublicCalldataCount: this.totalPublicCalldataCount,
      sideEffectCounter,
      log: this.logger,
      scopes: this.scopes,
      senderForTags: this.defaultSenderForTags,
      simulator: this.simulator,
      hooks: this.hooks,
      l2TipsStore: this.l2TipsStore,
      transientArrayService: this.transientArrayService,
    });

    const setupTime = simulatorSetupTimer.ms();

    const childExecutionResult = await executePrivateFunction(
      this.simulator,
      privateExecutionOracle,
      targetArtifact,
      targetContractAddress,
      functionSelector,
    );

    // Propagate the nested call's calldata count so the parent sees its increments on subsequent enqueues.
    this.totalPublicCalldataCount = privateExecutionOracle.getTotalPublicCalldataCount();

    if (isStaticCall) {
      this.#checkValidStaticCall(childExecutionResult);
    }

    this.nestedExecutionResults.push(childExecutionResult);

    const publicInputs = childExecutionResult.publicInputs;

    // Add simulator overhead to this call
    if (childExecutionResult.profileResult) {
      childExecutionResult.profileResult.timings.witgen += setupTime;
    }

    return {
      endSideEffectCounter: publicInputs.endSideEffectCounter,
      returnsHash: publicInputs.returnsHash,
    };
  }

  /** Validates the calldata preimage exists in the cache and checks cumulative calldata size is within limits. */
  public assertValidPublicCalldata(calldataHash: Fr) {
    const calldata = this.executionCache.getPreimage(calldataHash);
    if (!calldata) {
      throw new Error('Calldata for public call not found in cache');
    }

    this.totalPublicCalldataCount += calldata.length;
    if (this.totalPublicCalldataCount > MAX_FR_CALLDATA_TO_ALL_ENQUEUED_CALLS) {
      throw new Error(`Too many total args to all enqueued public calls! (> ${MAX_FR_CALLDATA_TO_ALL_ENQUEUED_CALLS})`);
    }
    return Promise.resolve();
  }

  public getTotalPublicCalldataCount(): number {
    return this.totalPublicCalldataCount;
  }

  public notifyRevertiblePhaseStart(minRevertibleSideEffectCounter: number): Promise<void> {
    return this.noteCache.setMinRevertibleSideEffectCounter(minRevertibleSideEffectCounter);
  }

  public isExecutionInRevertiblePhase(sideEffectCounter: number): Promise<boolean> {
    return Promise.resolve(this.noteCache.isSideEffectCounterRevertible(sideEffectCounter));
  }

  /**
   * Derives the call context for a nested execution.
   * @param targetContractAddress - The address of the contract being called.
   * @param targetArtifact - The artifact of the function being called.
   * @param isStaticCall - Whether the call is a static call.
   * @returns The derived call context.
   */
  private async deriveCallContext(
    targetContractAddress: AztecAddress,
    targetArtifact: FunctionArtifact,
    isStaticCall = false,
  ) {
    return new CallContext(
      this.contractAddress,
      targetContractAddress,
      await FunctionSelector.fromNameAndParameters(targetArtifact.name, targetArtifact.parameters),
      isStaticCall,
    );
  }

  public getDebugFunctionName() {
    return this.anchoredContractData.getDebugFunctionName(this.contractAddress, this.callContext.functionSelector);
  }

  protected override get callerContext() {
    return this.callContext.isStaticCall ? 'private view' : 'private';
  }
}
