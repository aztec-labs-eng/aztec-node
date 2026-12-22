import {
  ARCHIVE_HEIGHT,
  L1_TO_L2_MSG_TREE_HEIGHT,
  type NOTE_HASH_TREE_HEIGHT,
  PRIVATE_LOG_CIPHERTEXT_LEN,
} from '@aztec-labs/constants';
import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { chunk, times, uniqueBy } from '@aztec-labs/foundation/collection';
import { Aes128 } from '@aztec-labs/foundation/crypto/aes128';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type GrumpkinScalar, Point } from '@aztec-labs/foundation/curves/grumpkin';
import { LogLevels, type Logger, createLogger } from '@aztec-labs/foundation/log';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import { MembershipWitness } from '@aztec-labs/foundation/trees';
import type { KeyStore } from '@aztec-labs/key-store';
import {
  type CircuitSimulator,
  ExecutionError,
  extractCallStack,
  resolveAssertionMessageFromError,
  toACVMWitness,
  witnessMapToFields,
} from '@aztec-labs/simulator/client';
import { StandardContractAddress } from '@aztec-labs/standard-contracts/data';
import { type FunctionCall, FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { AuthWitness } from '@aztec-labs/stdlib/auth-witness';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash, type BlockParameter, type L2TipsProvider } from '@aztec-labs/stdlib/block';
import type { CompleteAddress, ContractInstancePreimageWithAddress, PartialAddress } from '@aztec-labs/stdlib/contract';
import { siloNullifier } from '@aztec-labs/stdlib/hash';
import { type AztecNode, MAX_RPC_LEN } from '@aztec-labs/stdlib/interfaces/client';
import type { KeyValidationRequest } from '@aztec-labs/stdlib/kernel';
import {
  KemCiphertext,
  KemPublicKey,
  P521PublicKey,
  PublicKeys,
  computeAddressSecret,
  deriveP521SharedSecret,
  derivePostQuantumKeyPair,
  hashPublicKey,
  mlKemDecapsulate,
  mlKemEncapsulate,
  p521Ecdh,
} from '@aztec-labs/stdlib/keys';
import {
  FlatPublicLogs,
  MessagingSecret,
  type MessagingSecretKind,
  appSiloEcdhSharedSecret,
  computeAppSiloedHybridSharedSecret,
  computeHybridSharedSecret,
} from '@aztec-labs/stdlib/logs';
import {
  type UnsiloedMessageNullifier,
  getL1ToL2MessageWitness,
  lookUpL1ToL2MessageWitness,
} from '@aztec-labs/stdlib/messaging';
import { NoteStatus } from '@aztec-labs/stdlib/note';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import {
  type BlockHeader,
  CallContext,
  type Capsule,
  type OffchainEffect,
  type TxEffect,
  type TxHash,
  type TxReceipt,
} from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';

import type { ContractSyncService } from '../../contract/contract_sync_service.js';
import { createContractLogger, logContractMessage, stripAztecnrLogPrefix } from '../../contract_logging.js';
import { EventService, type EventValidationTxData } from '../../events/event_service.js';
import type { UtilityCallAuthorizationRequest } from '../../hooks/authorize_utility_call.js';
import type { ExecutionHooks } from '../../hooks/index.js';
import {
  LogService,
  type RetrievedTaggedLog,
  type RetrievedTaggedLogWithMessagingSecret,
} from '../../logs/log_service.js';
import { type TxOnchainContext, TxResolverService } from '../../messages/tx_resolver_service.js';
import { NoteService, type NoteValidationTxData } from '../../notes/note_service.js';
import { ORACLE_VERSION_MAJOR, ORACLE_VERSION_MINOR, isOracleVersionAtLeast } from '../../oracle_version.js';
import type { PxeCaches } from '../../pxe_caches.js';
import type { AddressStore } from '../../storage/address_store/address_store.js';
import { assertAllowedScope } from '../../storage/allowed_scopes.js';
import type { CapsuleService } from '../../storage/capsule_store/capsule_service.js';
import { FactCollectionKey, FactCollectionTypeKey, anchoredTipBlockNumbers } from '../../storage/fact_store/index.js';
import type { BlockReference, FactScope, FactService } from '../../storage/fact_store/index.js';
import type { NoteStore } from '../../storage/note_store/note_store.js';
import type { PrivateEventStore } from '../../storage/private_event_store/private_event_store.js';
import type { ChangeSetId } from '../../storage/staged_write_coordinator.js';
import type { MessagingSecretSourcesStore } from '../../storage/tagging_store/messaging_secret_sources_store.js';
import type { RecipientTaggingStore } from '../../storage/tagging_store/recipient_tagging_store.js';
import type { AnchoredContractData } from '../anchored_contract_data.js';
import { EphemeralArrayService } from '../ephemeral_array_service.js';
import {
  copyEphemeralArrays,
  extractEphemeralArrayContents,
  getParameterTypes,
  getReturnTypes,
} from '../ephemeral_array_values.js';
import type { ExecutionNoteCache } from '../execution_note_cache.js';
import { BoundedVec } from '../noir-structs/bounded_vec.js';
import type { EmbeddedCurvePoint } from '../noir-structs/embedded_curve_point.js';
import { EphemeralArray } from '../noir-structs/ephemeral_array.js';
import type { EventValidationRequest } from '../noir-structs/event_validation_request.js';
import { type FactCollection, toNoirFactCollection } from '../noir-structs/fact_collection.js';
import type { FieldChunks } from '../noir-structs/field_chunks.js';
import type { LogRetrievalRequest } from '../noir-structs/log_retrieval_request.js';
import type { LogRetrievalResponse } from '../noir-structs/log_retrieval_response.js';
import { LEGACY_STREAM_KINDS } from '../noir-structs/messaging_secret_kind.js';
import type { MlKemEncapsulationResultData } from '../noir-structs/ml_kem_encapsulation_result_data.js';
import type { NoteData } from '../noir-structs/note_data.js';
import type { NoteOrigin } from '../noir-structs/note_origin.js';
import type { NoteValidationRequest } from '../noir-structs/note_validation_request.js';
import {
  type NullifierMembershipWitnessData,
  toNullifierMembershipWitnessData,
} from '../noir-structs/nullifier_membership_witness_data.js';
import type { NullifierStatus } from '../noir-structs/nullifier_status.js';
import { Option } from '../noir-structs/option.js';
import type { P521EcdhResultData } from '../noir-structs/p521_ecdh_result_data.js';
import type { PendingTaggedLog } from '../noir-structs/pending_tagged_log.js';
import type { ProvidedSecret } from '../noir-structs/provided_secret.js';
import type { PublicDataWitnessData } from '../noir-structs/public_data_witness_data.js';
import type { ResolvedTx } from '../noir-structs/resolved_tx.js';
import type { TxEffectData } from '../noir-structs/tx_effect_data.js';
import type { TxEffectWithBlockData } from '../noir-structs/tx_effect_with_block_data.js';
import type { UtilityContext } from '../noir-structs/utility_context.js';
import { pickNotes } from '../pick_notes.js';
import type { TransientArrayService } from '../transient_array_service.js';
import { buildACIRCallback } from './acir_callback.js';
import type { IMiscOracle, IUtilityExecutionOracle } from './interfaces.js';

/** Args for UtilityExecutionOracle constructor. */
export type UtilityExecutionOracleArgs = {
  callContext: CallContext;
  /** List of transient auth witnesses to be used during this simulation */
  authWitnesses: AuthWitness[];
  capsules: Capsule[]; // TODO(#12425): Rename to transientCapsules
  anchorBlockHeader: BlockHeader;
  anchoredContractData: AnchoredContractData;
  noteStore: NoteStore;
  keyStore: KeyStore;
  addressStore: AddressStore;
  aztecNode: AztecNode;
  recipientTaggingStore: RecipientTaggingStore;
  messagingSecretSourcesStore: MessagingSecretSourcesStore;
  caches: PxeCaches;
  capsuleService: CapsuleService;
  factService: FactService;
  privateEventStore: PrivateEventStore;
  txResolver: TxResolverService;
  contractSyncService: ContractSyncService;
  l2TipsStore: L2TipsProvider;
  changeSetId: ChangeSetId;
  /**
   * The pending notes and nullifiers of the transaction this function runs in, or `undefined` when it runs outside of
   * one, as a top-level utility function does.
   */
  noteCache: ExecutionNoteCache | undefined;
  log?: ReturnType<typeof createLogger>;
  scopes: AztecAddress[];
  simulator: CircuitSimulator;
  hooks?: ExecutionHooks;
  /** Needed to trigger contract synchronization before nested cross-contract calls. */
  utilityExecutor: (call: FunctionCall, scopes: AztecAddress[]) => Promise<void>;
  transientArrayService: TransientArrayService;
  /** Holds the ephemeral arrays of the function's call frame. */
  ephemeralArrayService: EphemeralArrayService;
};

/**
 * The oracle for an execution of utility contract functions.
 */
export class UtilityExecutionOracle implements IMiscOracle, IUtilityExecutionOracle {
  isMisc = true as const;
  isUtility = true as const;

  private contractLogger: Logger | undefined;
  private aztecnrLogger: Logger | undefined;
  private offchainEffects: OffchainEffect[] = [];
  private readonly ephemeralArrayService: EphemeralArrayService;
  protected readonly transientArrayService: TransientArrayService;
  /** Keyed by tx hash string. */
  private readonly txReceiptsCache = new Map<string, Promise<TxReceipt<{ includeTxEffect: true }>>>();
  /**
   * Information that can be used to validate the existence of a note or an event, keyed by tx hash string. It is
   * populated by the node queries that precede validation (tagged log retrieval, tx resolution), which already return
   * everything validation needs, so validating a note or event created in one of those txs costs no node roundtrip.
   * Notes and events reached through other paths (e.g. offchain inbox messages) still need a receipt.
   */
  private readonly validationTxDataCache = new Map<string, ValidationTxData>();

  // We store oracle version to be able to show a nice error message when an oracle handler is missing.
  private contractOracleVersion: { major: number; minor: number } | undefined;

  protected readonly callContext: CallContext;
  protected readonly authWitnesses: AuthWitness[];
  protected readonly capsules: Capsule[];
  protected readonly anchorBlockHeader: BlockHeader;
  protected readonly anchoredContractData: AnchoredContractData;
  protected readonly noteStore: NoteStore;
  protected readonly keyStore: KeyStore;
  protected readonly addressStore: AddressStore;
  protected readonly aztecNode: AztecNode;
  protected readonly recipientTaggingStore: RecipientTaggingStore;
  protected readonly messagingSecretSourcesStore: MessagingSecretSourcesStore;
  protected readonly caches: PxeCaches;
  protected readonly capsuleService: CapsuleService;
  protected readonly factService: FactService;
  protected readonly privateEventStore: PrivateEventStore;
  protected readonly txResolver: TxResolverService;
  protected readonly contractSyncService: ContractSyncService;
  protected readonly l2TipsStore: L2TipsProvider;
  protected readonly changeSetId: ChangeSetId;
  protected readonly noteCache: ExecutionNoteCache | undefined;
  protected logger: ReturnType<typeof createLogger>;
  protected readonly scopes: AztecAddress[];
  protected readonly simulator: CircuitSimulator;
  protected readonly hooks: ExecutionHooks | undefined;
  protected readonly utilityExecutor: (call: FunctionCall, scopes: AztecAddress[]) => Promise<void>;

  constructor(args: UtilityExecutionOracleArgs) {
    this.callContext = args.callContext;
    this.authWitnesses = args.authWitnesses;
    this.capsules = args.capsules;
    this.anchorBlockHeader = args.anchorBlockHeader;
    this.anchoredContractData = args.anchoredContractData;
    this.noteStore = args.noteStore;
    this.keyStore = args.keyStore;
    this.addressStore = args.addressStore;
    this.aztecNode = args.aztecNode;
    this.recipientTaggingStore = args.recipientTaggingStore;
    this.messagingSecretSourcesStore = args.messagingSecretSourcesStore;
    this.caches = args.caches;
    this.capsuleService = args.capsuleService;
    this.factService = args.factService;
    this.privateEventStore = args.privateEventStore;
    this.txResolver = args.txResolver;
    this.contractSyncService = args.contractSyncService;
    this.l2TipsStore = args.l2TipsStore;
    this.changeSetId = args.changeSetId;
    this.noteCache = args.noteCache;
    this.logger = args.log ?? createLogger('simulator:client_view_context');
    this.scopes = args.scopes;
    this.simulator = args.simulator;
    this.hooks = args.hooks;
    this.utilityExecutor = args.utilityExecutor;
    this.transientArrayService = args.transientArrayService;
    this.ephemeralArrayService = args.ephemeralArrayService;
  }

  public assertCompatibleOracleVersion(major: number, minor: number): void {
    if (major !== ORACLE_VERSION_MAJOR) {
      const hint =
        major > ORACLE_VERSION_MAJOR
          ? 'The contract was compiled with a newer version of Aztec.nr than your private environment supports. Upgrade your private environment to a compatible version.'
          : 'The contract was compiled with an older version of Aztec.nr than your private environment supports. Recompile the contract with a compatible version of Aztec.nr.';
      throw new Error(
        `Incompatible private environment version: ${hint} See https://docs.aztec.network/errors/8 (expected oracle major version ${ORACLE_VERSION_MAJOR}, got ${major})`,
      );
    }

    this.contractOracleVersion = { major, minor };
  }

  public assertOracleVersionAtLeast(major: number, minor: number): void {
    if (!isOracleVersionAtLeast(major, minor)) {
      throw new Error(
        `Incompatible private environment version: the contract requires oracle version ${major}.${minor}, but this private environment only supports up to ${ORACLE_VERSION_MAJOR}.${ORACLE_VERSION_MINOR}. Upgrade your private environment to a compatible version. See https://docs.aztec.network/errors/8`,
      );
    }
  }

  // Prefixed with "nonOracleFunction" as it is not used as an oracle handler.
  public nonOracleFunctionGetContractOracleVersion(): { major: number; minor: number } | undefined {
    return this.contractOracleVersion;
  }

  public getRandomField(): Fr {
    return Fr.random();
  }

  public getUtilityContext(): UtilityContext {
    return {
      blockHeader: this.anchorBlockHeader,
      contractAddress: this.callContext.contractAddress,
      msgSender: this.callContext.msgSender,
    };
  }

  /**
   * Retrieve keys associated with a specific master public key and app address.
   * @param pkMHash - The master public key hash.
   * @param _keyIndex - Sent by the Noir oracle caller but unused here; kept to match the oracle signature.
   * @returns The key validation request, or none if no account in scope has a key with this hash.
   */
  public async getKeyValidationRequestV2(pkMHash: Fr, _keyIndex: Fr): Promise<Option<KeyValidationRequest>> {
    let hasAccess = false;
    for (let i = 0; i < this.scopes.length && !hasAccess; i++) {
      if (await this.keyStore.accountHasKey(this.scopes[i], pkMHash)) {
        hasAccess = true;
      }
    }
    if (!hasAccess) {
      return Option.none();
    }
    return Option.some(await this.keyStore.getKeyValidationRequest(pkMHash, this.contractAddress));
  }

  /**
   * Fetches the index and sibling path of a leaf at a given block from the note hash tree.
   * @param blockHash - The hash of a block that contains the note hash tree root in which to find the
   * membership witness.
   * @param noteHash - The note hash to find in the note hash tree.
   * @returns The membership witness containing the leaf index and sibling path
   */
  public async getNoteHashMembershipWitness(
    blockHash: BlockHash,
    noteHash: Fr,
  ): Promise<MembershipWitness<typeof NOTE_HASH_TREE_HEIGHT>> {
    const witness = await this.#queryWithBlockHashNotAfterAnchor(blockHash, referenceBlock =>
      this.aztecNode.getNoteHashMembershipWitness(referenceBlock, noteHash),
    );
    if (!witness) {
      throw new Error(`Note hash ${noteHash} not found in the note hash tree at block ${blockHash.toString()}.`);
    }
    return witness;
  }

  /**
   * Fetches the index and sibling path of a block hash in the archive tree.
   *
   * Block hashes are the leaves of the archive tree. Each time a new block is added to the chain,
   * its block hash is appended as a new leaf to the archive tree.
   *
   * @param referenceBlockHash - The hash of a block that contains the archive tree root in which to find the membership
   * witness.
   * @param blockHash - The block hash to find in the archive tree.
   * @returns The membership witness containing the leaf index and sibling path
   */
  public async getBlockHashMembershipWitness(
    referenceBlockHash: BlockHash,
    blockHash: BlockHash,
  ): Promise<Option<MembershipWitness<typeof ARCHIVE_HEIGHT>>> {
    // Note that we validate that the reference block hash is at or before the anchor block - we don't test the block
    // hash at all. If the block hash did not exist by the reference block hash, then the node will not return the
    // membership witness as there is none.
    const witness = await this.#queryWithBlockHashNotAfterAnchor(referenceBlockHash, referenceBlock =>
      this.aztecNode.getBlockHashMembershipWitness(referenceBlock, blockHash),
    );
    return witness ? Option.some(witness) : Option.none();
  }

  /** Returns whether each block hash is present in the archive tree at the referenced block. */
  public async areBlockHashesInArchive(
    referenceBlockHash: BlockHash,
    blockHashes: EphemeralArray<BlockHash>,
  ): Promise<EphemeralArray<boolean>> {
    const hashes = blockHashes.readAll(this.ephemeralArrayService);
    const memberships = await this.#queryWithBlockHashNotAfterAnchor(referenceBlockHash, referenceBlock =>
      allToCompletion(
        hashes.map(blockHash => this.aztecNode.getBlockHashMembershipWitness(referenceBlock, blockHash).then(Boolean)),
      ),
    );
    return EphemeralArray.fromValues(this.ephemeralArrayService, memberships);
  }

  /**
   * Returns a nullifier membership witness for a given nullifier at a given block.
   * @param blockHash - The block hash at which to get the index.
   * @param nullifier - Nullifier we try to find witness for.
   * @returns The nullifier membership witness (if found).
   */
  public async getNullifierMembershipWitness(
    blockHash: BlockHash,
    nullifier: Fr,
  ): Promise<NullifierMembershipWitnessData> {
    const witness = await this.#queryWithBlockHashNotAfterAnchor(blockHash, referenceBlock =>
      this.aztecNode.getNullifierMembershipWitness(referenceBlock, nullifier),
    );
    if (!witness) {
      throw new Error(`Nullifier membership witness not found at block ${blockHash.toString()}.`);
    }
    return toNullifierMembershipWitnessData(witness);
  }

  /**
   * Returns a low nullifier membership witness for a given nullifier at a given block.
   * @param blockHash - The block hash at which to get the index.
   * @param nullifier - Nullifier we try to find the low nullifier witness for.
   * @returns The low nullifier membership witness (if found).
   * @remarks Low nullifier witness can be used to perform a nullifier non-inclusion proof by leveraging the "linked
   * list structure" of leaves and proving that a lower nullifier is pointing to a bigger next value than the nullifier
   * we are trying to prove non-inclusion for.
   */
  public async getLowNullifierMembershipWitness(
    blockHash: BlockHash,
    nullifier: Fr,
  ): Promise<NullifierMembershipWitnessData> {
    const witness = await this.#queryWithBlockHashNotAfterAnchor(blockHash, referenceBlock =>
      this.aztecNode.getLowNullifierMembershipWitness(referenceBlock, nullifier),
    );
    if (!witness) {
      throw new Error(
        `Low nullifier witness not found for nullifier ${nullifier} at block hash ${blockHash.toString()}.`,
      );
    }
    return toNullifierMembershipWitnessData(witness);
  }

  /**
   * Returns a public data tree witness for a given leaf slot at a given block.
   * @param blockHash - The block hash at which to get the index.
   * @param leafSlot - The slot of the public data tree to get the witness for.
   * @returns - The witness
   */
  public async getPublicDataWitness(blockHash: BlockHash, leafSlot: Fr): Promise<PublicDataWitnessData> {
    const witness = await this.#queryWithBlockHashNotAfterAnchor(blockHash, referenceBlock =>
      this.aztecNode.getPublicDataWitness(referenceBlock, leafSlot),
    );
    if (!witness) {
      throw new Error(`Public data witness not found for slot ${leafSlot} at block hash ${blockHash.toString()}.`);
    }
    return {
      index: witness.index,
      leafPreimage: witness.leafPreimage,
      siblingPath: witness.siblingPath.toTuple(),
    };
  }

  /**
   * Fetches a block header of a given block.
   * @param blockNumber - The number of a block of which to get the block header.
   * @returns Block extracted from a block with block number `blockNumber`.
   */
  public async getBlockHeader(blockNumber: BlockNumber): Promise<BlockHeader> {
    const anchorBlockNumber = this.anchorBlockHeader.getBlockNumber();
    if (blockNumber > anchorBlockNumber) {
      throw new Error(`Block number ${blockNumber} is higher than current block ${anchorBlockNumber}`);
    }

    // Most contracts query state at the "current" block, which is the anchor. Skip the RPC when we can.
    if (blockNumber === anchorBlockNumber) {
      return this.anchorBlockHeader;
    }

    const block = await this.aztecNode.getBlock(blockNumber);
    if (!block?.header) {
      throw new Error(`Block header not found for block ${blockNumber}.`);
    }
    return block.header;
  }

  /**
   * Retrieve the public keys and partial address associated to a given address.
   * @param account - The account address.
   * @returns The public keys and partial address, or `undefined` if the account is not registered.
   */
  public async getPublicKeysAndPartialAddress(
    account: AztecAddress,
  ): Promise<Option<{ publicKeys: PublicKeys; partialAddress: PartialAddress }>> {
    const completeAddress = await this.addressStore.getCompleteAddress(account);
    if (!completeAddress) {
      return Option.none();
    }
    return Option.some({ publicKeys: completeAddress.publicKeys, partialAddress: completeAddress.partialAddress });
  }

  protected async getCompleteAddressOrFail(account: AztecAddress): Promise<CompleteAddress> {
    const completeAddress = await this.addressStore.getCompleteAddress(account);
    if (!completeAddress) {
      throw new Error(
        `No public key registered for address ${account}.
        Register it by calling wallet.registerSender(...).\nSee docs for context: https://docs.aztec.network/errors/14`,
      );
    }
    return completeAddress;
  }

  /**
   * Returns a contract instance associated with an address or throws if not found.
   * @param address - Address.
   * @returns A contract instance.
   */
  public async getContractInstance(address: AztecAddress): Promise<ContractInstancePreimageWithAddress> {
    const instance = await this.anchoredContractData.getContractInstance(address);
    if (!instance) {
      throw new Error(`No contract instance found for address ${address.toString()}`);
    }
    return instance;
  }

  /**
   * Returns an auth witness for the given message hash from the list of transient witnesses for this transaction.
   * @param messageHash - Hash of the message to authenticate.
   * @returns Authentication witness for the requested message hash, or undefined if not found.
   */
  public getAuthWitness(messageHash: Fr): Promise<Fr[]> {
    const witness = this.authWitnesses.find(w => w.requestHash.equals(messageHash))?.witness;
    if (!witness) {
      throw new Error(`Unknown auth witness for message hash ${messageHash}`);
    }
    return Promise.resolve(witness);
  }

  /**
   * Gets some notes for a contract address and storage slot.
   * Returns a flattened array containing filtered notes.
   *
   * @remarks
   * Check for pending notes with matching slot.
   * Real notes coming from DB will have a leafIndex which
   * represents their index in the note hash tree.
   *
   * @param owner - The owner of the notes. If undefined, returns notes for all owners.
   * @param storageSlot - The storage slot.
   * @param numSelects - The number of valid selects in selectBy and selectValues.
   * @param selectBy - An array of indices of the fields to selects.
   * @param selectValues - The values to match.
   * @param selectComparators - The comparators to use to match values.
   * @param sortBy - An array of indices of the fields to sort.
   * @param sortOrder - The order of the corresponding index in sortBy. (1: DESC, 2: ASC, 0: Do nothing)
   * @param limit - The number of notes to retrieve per query.
   * @param offset - The starting index for pagination.
   * @param status - The status of notes to fetch.
   * @returns Array of note data.
   */
  public async getNotes(
    owner: Option<AztecAddress>,
    storageSlot: Fr,
    numSelects: number,
    selectByIndexes: number[],
    selectByOffsets: number[],
    selectByLengths: number[],
    selectValues: Fr[],
    selectComparators: number[],
    sortByIndexes: number[],
    sortByOffsets: number[],
    sortByLengths: number[],
    sortOrder: number[],
    limit: number,
    offset: number,
    status: NoteStatus,
    maxNotes: number,
    packedHintedNoteLength: number,
  ): Promise<BoundedVec<NoteData>> {
    const picked = await this.#pickNotesWithOffsetAndLimit(
      owner,
      storageSlot,
      numSelects,
      selectByIndexes,
      selectByOffsets,
      selectByLengths,
      selectValues,
      selectComparators,
      sortByIndexes,
      sortByOffsets,
      sortByLengths,
      sortOrder,
      status,
      { offset, limit },
    );
    return BoundedVec.from({ data: picked, maxLength: maxNotes, elementSize: packedHintedNoteLength });
  }

  /**
   * Gets every note for a contract address and storage slot that matches the selection, sorted as requested.
   *
   * Takes the same selection, sorting and status arguments as {@link getNotes}.
   */
  public async getAllNotes(
    owner: Option<AztecAddress>,
    storageSlot: Fr,
    numSelects: number,
    selectByIndexes: number[],
    selectByOffsets: number[],
    selectByLengths: number[],
    selectValues: Fr[],
    selectComparators: number[],
    sortByIndexes: number[],
    sortByOffsets: number[],
    sortByLengths: number[],
    sortOrder: number[],
    status: NoteStatus,
  ): Promise<EphemeralArray<NoteData>> {
    const picked = await this.#pickNotesWithOffsetAndLimit(
      owner,
      storageSlot,
      numSelects,
      selectByIndexes,
      selectByOffsets,
      selectByLengths,
      selectValues,
      selectComparators,
      sortByIndexes,
      sortByOffsets,
      sortByLengths,
      sortOrder,
      status,
      { offset: 0, limit: 0 },
    );
    return EphemeralArray.fromValues(this.ephemeralArrayService, picked);
  }

  /**
   * Returns the notes {@link getNotes} matches, paged by `offset` and `limit`.
   *
   * Skips the first `offset` notes and keeps at most `limit` (0 keeps all). Only {@link getNotes} pages, because its
   * callers read the notes into an array of fixed size; {@link getAllNotes} passes 0 for both to get every note.
   */
  async #pickNotesWithOffsetAndLimit(
    owner: Option<AztecAddress>,
    storageSlot: Fr,
    numSelects: number,
    selectByIndexes: number[],
    selectByOffsets: number[],
    selectByLengths: number[],
    selectValues: Fr[],
    selectComparators: number[],
    sortByIndexes: number[],
    sortByOffsets: number[],
    sortByLengths: number[],
    sortOrder: number[],
    status: NoteStatus,
    { offset, limit }: { offset: number; limit: number },
  ): Promise<NoteData[]> {
    // Nullified pending notes are already removed from the list.
    const pendingNotes = this.noteCache?.getNotes(this.contractAddress, owner.value, storageSlot) ?? [];
    const pendingNullifiers = this.noteCache?.getNullifiers(this.contractAddress) ?? new Set<bigint>();

    const noteService = new NoteService(this.noteStore, this.aztecNode, this.anchorBlockHeader, this.changeSetId);
    const dbNotes = await noteService.getNotes(this.contractAddress, owner.value, storageSlot, status, this.scopes);
    const dbNotesFiltered = dbNotes.filter(n => !pendingNullifiers.has((n.siloedNullifier as Fr).value));

    const picked = pickNotes<NoteData>([...dbNotesFiltered, ...pendingNotes], {
      selects: selectByIndexes.slice(0, numSelects).map((index, i) => ({
        selector: { index, offset: selectByOffsets[i], length: selectByLengths[i] },
        value: selectValues[i],
        comparator: selectComparators[i],
      })),
      sorts: sortByIndexes.map((index, i) => ({
        selector: { index, offset: sortByOffsets[i], length: sortByLengths[i] },
        order: sortOrder[i],
      })),
      limit,
      offset,
    });

    this.logger.debug(
      `Returning ${picked.length} notes for ${this.contractAddress} at ${storageSlot}: ${picked
        .map(n => `${n.noteNonce.toString()}:[${n.note.items.map(i => i.toString()).join(',')}]`)
        .join(', ')}`,
    );

    return picked;
  }

  /**
   * Returns the tx and block in which a settled note of the executing contract was created, or `None` if no such note
   * is known. Nullified notes are also returned.
   */
  public async getSettledNoteOrigin(
    noteHash: Fr,
    contractAddress: AztecAddress,
    noteNonce: Fr,
  ): Promise<Option<NoteOrigin>> {
    this.#assertOwnContract(contractAddress);

    // The store is only indexed by contract, so this scans all of the contract's notes. The query is rare enough and
    // stores are small enough that this is not a concern.
    const notes = await this.noteStore.getNotes(
      { contractAddress, status: NoteStatus.ACTIVE_OR_NULLIFIED, scopes: this.scopes },
      this.changeSetId,
    );
    const note = notes.find(note => note.noteHash.equals(noteHash) && note.noteNonce.equals(noteNonce));

    return note
      ? Option.some({
          txHash: note.txHash.hash,
          block: { blockNumber: note.l2BlockNumber, blockHash: Fr.fromHexString(note.l2BlockHash) },
        })
      : Option.none();
  }

  /**
   * Returns the status of each inner nullifier, aligned with the input. A nullifier in the nullifier tree at the anchor
   * block exists, with the block it was inserted in. A nullifier the transaction this function runs in emitted before
   * this call exists, with no origin block.
   */
  public async getNullifierStatuses(innerNullifiers: EphemeralArray<Fr>): Promise<EphemeralArray<NullifierStatus>> {
    const siloedNullifiers = await allToCompletion(
      innerNullifiers
        .readAll(this.ephemeralArrayService)
        .map(innerNullifier => siloNullifier(this.contractAddress, innerNullifier)),
    );

    this.logger.debug(`Checking existence of ${siloedNullifiers.length} nullifiers`, {
      contractAddress: this.contractAddress,
      siloedNullifiers,
    });

    const pendingNullifiers = this.noteCache?.getNullifiers(this.contractAddress) ?? new Set<bigint>();
    const isPending = siloedNullifiers.map(nullifier => pendingNullifiers.has(nullifier.toBigInt()));
    const settledStatuses = await this.#getSettledNullifierStatuses(siloedNullifiers.filter((_, i) => !isPending[i]));

    const pendingStatus: NullifierStatus = { exists: true, originBlock: Option.none() };
    let nextSettled = 0;
    const statuses = isPending.map(pending => (pending ? pendingStatus : settledStatuses[nextSettled++]));
    return EphemeralArray.fromValues(this.ephemeralArrayService, statuses);
  }

  /** Looks up siloed nullifiers in the nullifier tree at the anchor block, returning one status per input. */
  async #getSettledNullifierStatuses(siloedNullifiers: Fr[]): Promise<NullifierStatus[]> {
    const anchor = await this.anchorBlockHeader.toBlockParameter();
    const leaves = (
      await allToCompletion(
        chunk(siloedNullifiers, MAX_RPC_LEN).map(batch =>
          this.aztecNode.findLeavesIndexes(anchor, MerkleTreeId.NULLIFIER_TREE, batch),
        ),
      )
    ).flat();
    return leaves.map(
      (leaf): NullifierStatus =>
        leaf
          ? {
              exists: true,
              originBlock: Option.some({ blockNumber: leaf.l2BlockNumber, blockHash: leaf.l2BlockHash.toFr() }),
            }
          : { exists: false, originBlock: Option.none() },
    );
  }

  /**
   * Returns the membership witness of an L1 to L2 message.
   * @param messageHash - Hash of the message.
   * @param nullifier - When present, the unsiloed nullifier of the message and the address to silo it with. The witness
   * is only returned if the siloed nullifier is absent from the nullifier tree, i.e. the message has not been consumed.
   * @returns The l1 to l2 membership witness (index of message in the tree and sibling path).
   */
  public async getL1ToL2MembershipWitnessV2(messageHash: Fr, nullifier: Option<UnsiloedMessageNullifier>) {
    const [messageIndex, siblingPath] = await getL1ToL2MessageWitness(
      this.aztecNode,
      messageHash,
      nullifier.value,
      await this.anchorBlockHeader.toBlockParameter(),
    );

    return new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, messageIndex, siblingPath.toTuple());
  }

  /**
   * Returns the membership witness of an L1 to L2 message, or none if there is no such message.
   * @param messageHash - Hash of the message.
   * @param nullifier - When present, the unsiloed nullifier of the message and the address to silo it with. The witness
   * is only returned if the siloed nullifier is absent from the nullifier tree, i.e. the message has not been consumed.
   * @returns The l1 to l2 membership witness (index of message in the tree and sibling path), or none.
   */
  public async tryGetL1ToL2MembershipWitness(
    messageHash: Fr,
    nullifier: Option<UnsiloedMessageNullifier>,
  ): Promise<Option<MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>>> {
    const anchor = await this.anchorBlockHeader.toBlockParameter();
    const lookup = await lookUpL1ToL2MessageWitness(this.aztecNode, messageHash, nullifier.value, anchor);
    if (lookup.type !== 'found') {
      return Option.none();
    }

    const [messageIndex, siblingPath] = lookup.witness;
    return Option.some(new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, messageIndex, siblingPath.toTuple()));
  }

  /**
   * Read the public storage data.
   * @param blockHash - The block hash to read storage at.
   * @param contractAddress - The address to read storage from.
   * @param startStorageSlot - The starting storage slot.
   * @param numberOfElements - Number of elements to read from the starting storage slot.
   */
  public getFromPublicStorage(
    blockHash: BlockHash,
    contractAddress: AztecAddress,
    startStorageSlot: Fr,
    numberOfElements: number,
  ) {
    return this.#queryWithBlockHashNotAfterAnchor(blockHash, async referenceBlock => {
      const slots = times(numberOfElements, i => new Fr(startStorageSlot.toBigInt() + BigInt(i)));
      const values = await allToCompletion(
        slots.map(storageSlot => this.aztecNode.getPublicStorageAt(referenceBlock, contractAddress, storageSlot)),
      );

      this.logger.debug(
        `Oracle storage read: start=${startStorageSlot.toString()} count=${numberOfElements} ` +
          `address=${contractAddress.toString()} values=[${values.join(', ')}]`,
      );

      return values;
    });
  }

  /**
   * Returns a per-contract logger whose output is prefixed with `contract:<name>(<addrAbbrev>)`.
   */
  async #getContractLogger(): Promise<Logger> {
    if (!this.contractLogger) {
      // Purpose of instanceId is to distinguish logs from different instances of the same component. It makes sense
      // to re-use changeSetId as instanceId here as executions of different PXE operations are isolated.
      this.contractLogger = await createContractLogger(
        this.contractAddress,
        addr => this.anchoredContractData.getDebugContractName(addr),
        'user',
        { instanceId: this.changeSetId },
      );
    }
    return this.contractLogger;
  }

  /**
   * Returns a per-contract logger whose output is prefixed with `aztecnr:<name>(<addrAbbrev>)`.
   */
  async #getAztecnrLogger(): Promise<Logger> {
    if (!this.aztecnrLogger) {
      // Purpose of instanceId is to distinguish logs from different instances of the same component. It makes sense
      // to re-use changeSetId as instanceId here as executions of different PXE operations are isolated.
      this.aztecnrLogger = await createContractLogger(
        this.contractAddress,
        addr => this.anchoredContractData.getDebugContractName(addr),
        'aztecnr',
        { instanceId: this.changeSetId },
      );
    }
    return this.aztecnrLogger;
  }

  public async log(level: number, message: string, _fieldsSize: number, fields: Fr[]): Promise<void> {
    if (!LogLevels[level]) {
      throw new Error(`Invalid log level: ${level}`);
    }

    const { kind, message: strippedMessage } = stripAztecnrLogPrefix(message);

    const logger = kind == 'aztecnr' ? await this.#getAztecnrLogger() : await this.#getContractLogger();
    logContractMessage(logger, LogLevels[level], strippedMessage, fields);
  }

  /** Fetches pending tagged logs into a freshly allocated ephemeral array and returns it. */
  public getPendingTaggedLogsV6(
    scope: AztecAddress,
    secretKinds: BoundedVec<MessagingSecretKind>,
    providedSecrets: EphemeralArray<ProvidedSecret>,
  ): Promise<EphemeralArray<PendingTaggedLog>> {
    return this.#getPendingTaggedLogs(scope, secretKinds.data, [], providedSecrets);
  }

  /** Fetches the pending tagged logs of legacy streams into a freshly allocated ephemeral array and returns it. */
  public getPendingTaggedLogsFromLegacyStreams(
    scope: AztecAddress,
    providedSecrets: EphemeralArray<ProvidedSecret>,
  ): Promise<EphemeralArray<PendingTaggedLog>> {
    return this.#getPendingTaggedLogs(scope, [], LEGACY_STREAM_KINDS, providedSecrets);
  }

  async #getPendingTaggedLogs(
    scope: AztecAddress,
    secretKinds: MessagingSecretKind[],
    legacySecretKinds: MessagingSecretKind[],
    providedSecrets: EphemeralArray<ProvidedSecret>,
  ): Promise<EphemeralArray<PendingTaggedLog>> {
    const secrets = providedSecrets
      .readAll(this.ephemeralArrayService)
      .map(ps => new MessagingSecret(ps.secret, this.contractAddress, ps.mode));

    const logService = this.#createLogService();
    const retrievedLogs = await logService.fetchTaggedLogs(
      this.contractAddress,
      scope,
      secretKinds,
      legacySecretKinds,
      secrets,
    );

    this.#cacheValidationTxData(retrievedLogs);

    return EphemeralArray.fromValues(this.ephemeralArrayService, retrievedLogs.map(toPendingTaggedLog));
  }

  #createLogService(): LogService {
    return new LogService(
      this.aztecNode,
      this.anchorBlockHeader,
      this.l2TipsStore,
      this.keyStore,
      this.recipientTaggingStore,
      this.caches.siloedTags,
      this.messagingSecretSourcesStore,
      this.addressStore,
      this.scopes,
      this.changeSetId,
      this.logger.getBindings(),
    );
  }

  public async validateAndStoreEnqueuedNotesAndEvents(
    noteValidationRequests: EphemeralArray<NoteValidationRequest>,
    eventValidationRequests: EphemeralArray<EventValidationRequest>,
    scope: AztecAddress,
  ) {
    await this.#processValidationRequests(
      noteValidationRequests.readAll(this.ephemeralArrayService),
      eventValidationRequests.readAll(this.ephemeralArrayService),
      scope,
    );
  }

  async #processValidationRequests(
    noteValidationRequests: NoteValidationRequest[],
    eventValidationRequests: EventValidationRequest[],
    scope: AztecAddress,
  ) {
    // The PXE cannot check a note's owner, content and nullifier against its note hash, since only the note's contract
    // knows how these derive from one another. It trusts each contract to describe its own notes instead, so a
    // contract must not be able to describe those of another. Events need no such restriction, as their commitment
    // binds their whole content in a format the PXE knows.
    for (const { contractAddress } of noteValidationRequests) {
      this.#assertOwnContract(contractAddress);
    }

    const validationTxData = await this.#getValidationTxData([
      ...noteValidationRequests.map(r => r.txHash),
      ...eventValidationRequests.map(r => r.txHash),
    ]);

    const noteService = new NoteService(this.noteStore, this.aztecNode, this.anchorBlockHeader, this.changeSetId);
    const eventService = new EventService(this.anchorBlockHeader, this.privateEventStore, this.changeSetId);

    await allToCompletion([
      noteService.validateAndStoreNotes(noteValidationRequests, scope, validationTxData),
      eventService.validateAndStoreEvents(eventValidationRequests, scope, validationTxData),
    ]);
  }

  public async getLogsByTagV2(
    requests: EphemeralArray<LogRetrievalRequest>,
  ): Promise<EphemeralArray<EphemeralArray<LogRetrievalResponse>>> {
    const logRetrievalRequests = requests.readAll(this.ephemeralArrayService);
    const logService = this.#createLogService();

    const retrievedLogsPerRequest = await logService.fetchLogsByTag(this.contractAddress, logRetrievalRequests);

    this.#cacheValidationTxData(retrievedLogsPerRequest.flat());

    // Create an inner ephemeral array for each request's matching logs, then wrap all slots in an outer array.
    const innerArrays = retrievedLogsPerRequest.map(retrievedLogs =>
      EphemeralArray.fromValues(this.ephemeralArrayService, retrievedLogs.map(toLogRetrievalResponse)),
    );

    return EphemeralArray.fromValues(this.ephemeralArrayService, innerArrays);
  }

  /** Given an array of tx hashes, returns an aligned array of tx info if the tx is available. */
  public async getResolvedTxs(requests: EphemeralArray<Fr>): Promise<EphemeralArray<Option<ResolvedTx>>> {
    const txHashes = requests.readAll(this.ephemeralArrayService);

    const resolved = await this.txResolver.resolveTxs(txHashes, this.anchorBlockHeader.getBlockNumber());

    this.#cacheValidationTxData(resolved.filter(tx => tx !== null));

    const options = resolved.map(tx => (tx ? Option.some(toResolvedTx(tx)) : Option.none<ResolvedTx>()));
    return EphemeralArray.fromValues(this.ephemeralArrayService, options);
  }

  /**
   * Fetches the effects of a transaction by its hash. Returns null if the tx is not found or is beyond the anchor
   * block.
   */
  public async getTxEffect(txHash: TxHash): Promise<Option<TxEffectData>> {
    if (txHash.hash.isZero()) {
      throw new Error('Invalid tx hash passed into aztec_utl_getTxEffect oracle handler');
    }

    return await this.#getTxEffectOption(txHash);
  }

  /** Fetches transaction effects for all hashes, preserving request order. */
  public getTxEffects(txHashes: EphemeralArray<TxHash>): Promise<EphemeralArray<Option<TxEffectData>>> {
    return this.#getTxEffectsBatch(txHashes, 'aztec_utl_getTxEffects', txHash => this.#getTxEffectOption(txHash));
  }

  /** Fetches transaction effects for all hashes, preserving request order, each paired with its block. */
  public getTxEffectsWithBlock(
    txHashes: EphemeralArray<TxHash>,
  ): Promise<EphemeralArray<Option<TxEffectWithBlockData>>> {
    return this.#getTxEffectsBatch(txHashes, 'aztec_utl_getTxEffectsWithBlock', txHash =>
      this.#getTxEffectWithBlockOption(txHash),
    );
  }

  public setCapsule(contractAddress: AztecAddress, slot: Fr, capsule: Fr[], scope: AztecAddress): Promise<void> {
    this.#assertOwnContract(contractAddress);
    return this.capsuleService.setCapsule(contractAddress, slot, capsule, this.changeSetId, scope);
  }

  public async getCapsule(
    contractAddress: AztecAddress,
    slot: Fr,
    tSize: number,
    scope: AztecAddress,
  ): Promise<Option<Fr[]>> {
    this.#assertOwnContract(contractAddress);
    const values = await this.capsuleService.getCapsule(contractAddress, slot, this.changeSetId, scope, this.capsules);
    return values ? Option.some(values) : Option.none({ length: tSize });
  }

  public deleteCapsule(contractAddress: AztecAddress, slot: Fr, scope: AztecAddress): Promise<void> {
    this.#assertOwnContract(contractAddress);
    return this.capsuleService.deleteCapsule(contractAddress, slot, this.changeSetId, scope);
  }

  public copyCapsule(
    contractAddress: AztecAddress,
    srcSlot: Fr,
    dstSlot: Fr,
    numEntries: number,
    scope: AztecAddress,
  ): Promise<void> {
    this.#assertOwnContract(contractAddress);
    return this.capsuleService.copyCapsule(contractAddress, srcSlot, dstSlot, numEntries, this.changeSetId, scope);
  }

  /**
   * Asserts that `contractAddress` is the executing contract, as a contract can only act as itself.
   */
  #assertOwnContract(contractAddress: AztecAddress): void {
    if (!contractAddress.equals(this.contractAddress)) {
      throw new Error(`Contract ${this.contractAddress} is not allowed to act as ${contractAddress}`);
    }
  }

  /**
   * Records a fact into a collection. A `Some` origin block makes the fact retractable (pruned on reorg of that
   * block), a `None` origin block makes it non-retractable, surviving reorgs.
   */
  public recordFact(
    contractAddress: AztecAddress,
    scope: FactScope,
    factCollectionTypeId: Fr,
    factCollectionId: Fr,
    factTypeId: Fr,
    payload: EphemeralArray<Fr>,
    originBlock: Option<BlockReference>,
  ): Promise<void> {
    this.#assertOwnContract(contractAddress);
    return this.factService.recordFact(
      new FactCollectionKey(contractAddress, scope, factCollectionTypeId, factCollectionId),
      factTypeId,
      payload.readAll(this.ephemeralArrayService),
      originBlock.isSome() ? originBlock.value : undefined,
      this.changeSetId,
    );
  }

  /**
   * Deletes a fact collection, removing all its facts. A no-op if no such collection exists.
   */
  public deleteFactCollection(
    contractAddress: AztecAddress,
    scope: FactScope,
    factCollectionTypeId: Fr,
    factCollectionId: Fr,
  ): Promise<void> {
    this.#assertOwnContract(contractAddress);
    return this.factService.deleteFactCollection(
      new FactCollectionKey(contractAddress, scope, factCollectionTypeId, factCollectionId),
      this.changeSetId,
    );
  }

  /**
   * Returns a fact collection.
   */
  public async getFactCollection(
    contractAddress: AztecAddress,
    scope: FactScope,
    factCollectionTypeId: Fr,
    factCollectionId: Fr,
  ): Promise<Option<FactCollection>> {
    this.#assertOwnContract(contractAddress);
    const tips = anchoredTipBlockNumbers(await this.l2TipsStore.getL2Tips(), this.anchorBlockHeader.getBlockNumber());
    const collection = await this.factService.getFactCollection(
      new FactCollectionKey(contractAddress, scope, factCollectionTypeId, factCollectionId),
      tips,
      this.changeSetId,
    );
    return collection
      ? Option.some(
          toNoirFactCollection(
            this.ephemeralArrayService,
            contractAddress,
            scope,
            factCollectionTypeId,
            factCollectionId,
            collection.facts,
          ),
        )
      : Option.none();
  }

  /** Returns every fact collection of `factCollectionTypeId`. */
  public async getFactCollectionsByType(
    contractAddress: AztecAddress,
    scope: FactScope,
    factCollectionTypeId: Fr,
  ): Promise<EphemeralArray<FactCollection>> {
    this.#assertOwnContract(contractAddress);
    const tips = anchoredTipBlockNumbers(await this.l2TipsStore.getL2Tips(), this.anchorBlockHeader.getBlockNumber());
    const collections = await this.factService.getFactCollectionsByType(
      new FactCollectionTypeKey(contractAddress, scope, factCollectionTypeId),
      tips,
      this.changeSetId,
    );
    return EphemeralArray.fromValues(
      this.ephemeralArrayService,
      collections.map(collection =>
        toNoirFactCollection(
          this.ephemeralArrayService,
          collection.key.contractAddress,
          collection.key.scope,
          collection.key.factCollectionTypeId,
          collection.key.factCollectionId,
          collection.facts,
        ),
      ),
    );
  }

  /**
   * Clears cached sync state for a contract for a set of scopes, forcing re-sync on the next query so that newly
   * stored notes or events are discovered.
   */
  public setContractSyncCacheInvalid(contractAddress: AztecAddress, scopes: BoundedVec<AztecAddress>): void {
    if (!contractAddress.equals(this.contractAddress)) {
      throw new Error(`Contract ${this.contractAddress} cannot invalidate sync cache of ${contractAddress}`);
    }
    this.contractSyncService.invalidateContractForScopes(contractAddress, scopes.data);
  }

  // TODO(#11849): consider replacing this oracle with a pure Noir implementation of aes decryption.
  public async decryptAes128(
    ciphertext: BoundedVec<number>,
    iv: number[],
    symKey: number[],
  ): Promise<Option<BoundedVec<number>>> {
    const capacity = ciphertext.maxLength;
    try {
      const aes128 = new Aes128();
      const plaintext = await aes128.decryptBufferCBC(
        Buffer.from(ciphertext.data),
        Buffer.from(iv),
        Buffer.from(symKey),
      );
      return Option.some(BoundedVec.from<number>({ data: [...plaintext], maxLength: capacity }));
    } catch {
      return Option.none({ maxLength: capacity });
    }
  }

  /**
   * Retrieves app-siloed shared secrets for multiple ephemeral public keys stored in an ephemeral array.
   * @param address - The recipient address.
   * @param ephPks - Ephemeral array containing the serialized Points.
   * @param contractAddress - The contract address for app-siloing (validated against execution context).
   * @returns A new ephemeral array containing the computed shared secrets, or an empty array when the PXE does not
   * hold the keys for `address`.
   * @throws If `address` is not in the execution's allowed scopes.
   */
  public async getSharedSecrets(
    address: AztecAddress,
    ephPks: EphemeralArray<EmbeddedCurvePoint>,
    contractAddress: AztecAddress,
  ): Promise<EphemeralArray<Fr>> {
    this.#assertOwnContract(contractAddress);

    const addressSecret = await this.#getAddressSecret(address);
    if (!addressSecret) {
      this.logger.warn(
        `Computing shared secrets for address ${address} whose keys are not held - returning no secrets`,
        {
          address,
          contractAddress: this.contractAddress,
        },
      );
      return EphemeralArray.fromValues<Fr>(this.ephemeralArrayService, []);
    }

    const ephPkPoints = ephPks.readAll(this.ephemeralArrayService);
    const secrets = await allToCompletion(
      ephPkPoints.map(({ x, y }) => appSiloEcdhSharedSecret(addressSecret, new Point(x, y), this.contractAddress)),
    );

    return EphemeralArray.fromValues(this.ephemeralArrayService, secrets);
  }

  /**
   * Encapsulates a KEM shared secret to a KEM public key, with `seed` for randomness.
   * @returns The KEM shared secret and its ciphertext, or none if `publicKey` is not a valid ML-KEM-768 public key.
   */
  public mlKemEncapsulate(publicKey: FieldChunks, seed: number[]): Option<MlKemEncapsulationResultData> {
    let key: KemPublicKey;
    try {
      key = KemPublicKey.fromFields(publicKey.fields);
    } catch {
      // The fields are not a valid KEM public key.
      return Option.none();
    }

    const encapsulation = mlKemEncapsulate(key, Buffer.from(seed));
    if (!encapsulation) {
      return Option.none();
    }

    return Option.some({
      sharedSecret: { fields: encapsulation.sharedSecret.toFields() },
      ciphertext: { fields: encapsulation.ciphertext.toFields() },
    });
  }

  /**
   * Performs a P-521 ECDH exchange with `publicKey`, with `seed` for randomness.
   * @returns The shared secret and the ephemeral public key, or none if `publicKey` is not the encoding of a point on
   * the curve.
   */
  public p521Ecdh(publicKey: FieldChunks, seed: number[]): Option<P521EcdhResultData> {
    let key: P521PublicKey;
    try {
      key = P521PublicKey.fromFields(publicKey.fields);
    } catch {
      // The fields are not the encoding of a P-521 public key.
      return Option.none();
    }

    const exchange = p521Ecdh(key, Buffer.from(seed));
    if (!exchange) {
      return Option.none();
    }

    return Option.some({
      sharedSecret: { fields: exchange.sharedSecret.toFields() },
      ephPk: { fields: exchange.ephPk.toFields() },
    });
  }

  /**
   * Computes `address`'s app-siloed hybrid shared secret for `ephPk` and `kemCiphertext`.
   * @throws If `address` is not in the execution's allowed scopes.
   */
  public async getHybridSharedSecret(
    address: AztecAddress,
    ephPk: FieldChunks,
    kemCiphertext: FieldChunks,
    contractAddress: AztecAddress,
  ): Promise<Option<Fr>> {
    this.#assertOwnContract(contractAddress);
    assertAllowedScope(address, this.scopes);

    if (!(await this.keyStore.hasAccount(address))) {
      this.logger.warn(
        `Computing a hybrid shared secret for address ${address} whose keys are not held - returning no secret`,
        {
          address,
          contractAddress: this.contractAddress,
        },
      );
      return Option.none();
    }

    let ephPublicKey: P521PublicKey;
    let ciphertext: KemCiphertext;
    try {
      ephPublicKey = P521PublicKey.fromFields(ephPk.fields);
      ciphertext = KemCiphertext.fromFields(kemCiphertext.fields);
    } catch {
      return Option.none();
    }

    const { publicKey, kemSecretKey, p521SecretKey } = derivePostQuantumKeyPair(
      await this.keyStore.getMasterTaggingSecretKey(address),
    );
    const p521SharedSecret = deriveP521SharedSecret(p521SecretKey, ephPublicKey);
    if (!p521SharedSecret) {
      return Option.none();
    }

    const hybridSharedSecret = await computeHybridSharedSecret(
      mlKemDecapsulate(ciphertext, kemSecretKey),
      p521SharedSecret,
      ephPublicKey,
      publicKey.p521PublicKey,
    );

    return Option.some(await computeAppSiloedHybridSharedSecret(hybridSharedSecret, this.contractAddress));
  }

  /**
   * Returns the secret key of the address point of `address`, or undefined when the PXE does not hold its keys. An
   * address can be in scope without them, e.g. when syncing a registered but non-owned account.
   * @throws If `address` is not in the execution's allowed scopes.
   */
  async #getAddressSecret(address: AztecAddress): Promise<GrumpkinScalar | undefined> {
    assertAllowedScope(address, this.scopes);

    const completeAddress = await this.addressStore.getCompleteAddress(address);
    if (!completeAddress) {
      return undefined;
    }
    const ivskM = await this.keyStore.getMasterSecretKey(await hashPublicKey(completeAddress.publicKeys.ivpkM));

    return computeAddressSecret(await completeAddress.getPreaddress(), ivskM);
  }

  public pushEphemeral(slot: Fr, elements: Fr[]): number {
    return this.ephemeralArrayService.push(slot, elements);
  }

  public popEphemeral(slot: Fr): Fr[] {
    return this.ephemeralArrayService.pop(slot);
  }

  public getEphemeral(slot: Fr, index: number): Fr[] {
    return this.ephemeralArrayService.get(slot, index);
  }

  public setEphemeral(slot: Fr, index: number, elements: Fr[]): void {
    this.ephemeralArrayService.set(slot, index, elements);
  }

  public getEphemeralLen(slot: Fr): number {
    return this.ephemeralArrayService.len(slot);
  }

  public removeEphemeral(slot: Fr, index: number): void {
    this.ephemeralArrayService.remove(slot, index);
  }

  public clearEphemeral(slot: Fr): void {
    this.ephemeralArrayService.clear(slot);
  }

  public pushTransient(slot: Fr, elements: Fr[]): number {
    return this.transientArrayService.push(this.contractAddress, slot, elements);
  }

  public popTransient(slot: Fr): Fr[] {
    return this.transientArrayService.pop(this.contractAddress, slot);
  }

  public getTransient(slot: Fr, index: number): Fr[] {
    return this.transientArrayService.get(this.contractAddress, slot, index);
  }

  public setTransient(slot: Fr, index: number, elements: Fr[]): void {
    this.transientArrayService.set(this.contractAddress, slot, index, elements);
  }

  public getTransientLen(slot: Fr): number {
    return this.transientArrayService.len(this.contractAddress, slot);
  }

  public removeTransient(slot: Fr, index: number): void {
    this.transientArrayService.remove(this.contractAddress, slot, index);
  }

  public clearTransient(slot: Fr): void {
    this.transientArrayService.clear(this.contractAddress, slot);
  }

  public emitOffchainEffect(data: Fr[]): Promise<void> {
    this.offchainEffects.push({ data, contractAddress: this.contractAddress });
    return Promise.resolve();
  }

  /**
   * Executes another utility function from within this one and returns its serialized return values.
   */
  public async callUtilityFunction(
    targetContractAddress: AztecAddress,
    functionSelector: FunctionSelector,
    args: Fr[],
  ): Promise<Fr[]> {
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

    if (!targetContractAddress.equals(this.contractAddress)) {
      // Preauthorized calls skip the hook, every other cross-contract call needs it.
      if (!(await isPreauthorizedUtilityCall(targetContractAddress, functionSelector))) {
        const [callerClassId, targetClassId] = await allToCompletion([
          this.anchoredContractData.getCurrentClassId(this.contractAddress),
          this.anchoredContractData.getCurrentClassId(targetContractAddress),
        ]);
        if (!callerClassId || !targetClassId) {
          throw new Error(
            `Cannot authorize utility call from ${this.contractAddress} to ${targetContractAddress}: ` +
              `${!callerClassId ? this.contractAddress : targetContractAddress} is not registered.`,
          );
        }
        const request: UtilityCallAuthorizationRequest = {
          caller: this.contractAddress,
          callerClassId,
          target: targetContractAddress,
          targetClassId,
          functionSelector,
          functionName: targetArtifact.name,
          // An ephemeral array's slot does not contain meaningful information for the wallet nor the end user: we
          // instead only extract its contents so that they can be inspected.
          args: extractEphemeralArrayContents(getParameterTypes(targetArtifact), args, this.ephemeralArrayService),
          callerContext: this.callerContext,
        };

        const response = this.hooks?.authorizeUtilityCall
          ? await this.hooks.authorizeUtilityCall(request)
          : { authorized: false, reason: 'No authorizeUtilityCall hook configured' };

        if (!response.authorized) {
          const reason = response.reason ? `: ${response.reason}` : '';
          throw new Error(
            `Cross-contract utility call denied${reason}. ${this.contractAddress} attempted to call ` +
              `${targetContractAddress}:${functionSelector} (${targetArtifact.name}). ` +
              `See https://docs.aztec.network/errors/11`,
          );
        }
      }

      await this.contractSyncService.ensureContractSynced({
        contract: targetContractAddress,
        functionToInvokeAfterSync: functionSelector,
        utilityExecutor: this.utilityExecutor,
        anchorBlockHeader: this.anchorBlockHeader,
        changeSetId: this.changeSetId,
        scopes: this.scopes,
        triggeredBy: { address: this.contractAddress, selector: this.callContext.functionSelector },
      });
    }

    this.logger.debug(
      `Calling nested utility function ${targetContractAddress}:${functionSelector} from ${this.contractAddress}`,
    );

    const calleeEphemeralArrayService = new EphemeralArrayService();
    const nestedOracle = new UtilityExecutionOracle({
      callContext: CallContext.from({
        msgSender: this.contractAddress,
        contractAddress: targetContractAddress,
        functionSelector,
        isStaticCall: true,
      }),
      authWitnesses: this.authWitnesses,
      capsules: this.capsules,
      anchorBlockHeader: this.anchorBlockHeader,
      anchoredContractData: this.anchoredContractData,
      noteStore: this.noteStore,
      keyStore: this.keyStore,
      addressStore: this.addressStore,
      aztecNode: this.aztecNode,
      recipientTaggingStore: this.recipientTaggingStore,
      messagingSecretSourcesStore: this.messagingSecretSourcesStore,
      caches: this.caches,
      capsuleService: this.capsuleService,
      factService: this.factService,
      privateEventStore: this.privateEventStore,
      txResolver: this.txResolver,
      contractSyncService: this.contractSyncService,
      l2TipsStore: this.l2TipsStore,
      changeSetId: this.changeSetId,
      noteCache: this.noteCache,
      scopes: this.scopes,
      simulator: this.simulator,
      hooks: this.hooks,
      utilityExecutor: this.utilityExecutor,
      log: this.logger,
      // Shared across the whole execution tree: nested utility frames inherit the caller's transient-array store.
      transientArrayService: this.transientArrayService,
      ephemeralArrayService: calleeEphemeralArrayService,
    });

    const calleeArgs = copyEphemeralArrays(
      getParameterTypes(targetArtifact),
      args,
      this.ephemeralArrayService,
      calleeEphemeralArrayService,
    );
    const initialWitness = toACVMWitness(0, calleeArgs);
    const acirExecutionResult = await this.simulator
      .executeUserCircuit(
        initialWitness,
        targetArtifact,
        buildACIRCallback(nestedOracle, { contractAddress: targetContractAddress }),
      )
      .catch((err: Error) => {
        err.message = resolveAssertionMessageFromError(err, targetArtifact);
        throw new ExecutionError(
          err.message,
          { contractAddress: targetContractAddress, functionSelector },
          extractCallStack(err, targetArtifact.debug),
          { cause: err },
        );
      });

    return copyEphemeralArrays(
      getReturnTypes(targetArtifact),
      witnessMapToFields(acirExecutionResult.returnWitness),
      calleeEphemeralArrayService,
      this.ephemeralArrayService,
    );
  }

  /** Returns offchain effects collected during execution. */
  public getOffchainEffects(): OffchainEffect[] {
    return this.offchainEffects;
  }

  /** Stores the onchain context of the given txs, so that validating the notes and events they created is free. */
  #cacheValidationTxData(txs: TxOnchainContext[]) {
    txs.forEach(tx => this.validationTxDataCache.set(tx.txHash.toString(), toValidationTxData(tx)));
  }

  /**
   * Returns the information needed to validate the notes and events created in the given txs, keyed by
   * `TxHash.toString()`. Txs already in {@link validationTxDataCache} cost no node request, and the rest are read from
   * the node. Txs with no tx effect are absent from the returned map.
   */
  async #getValidationTxData(txHashes: TxHash[]): Promise<Map<string, ValidationTxData>> {
    const known: [string, ValidationTxData][] = [];
    const misses: TxHash[] = [];
    for (const txHash of uniqueBy(txHashes, h => h.toString())) {
      const key = txHash.toString();
      const cached = this.validationTxDataCache.get(key);
      if (cached) {
        known.push([key, cached]);
      } else {
        misses.push(txHash);
      }
    }

    const fetched = await allToCompletion(misses.map(h => this.#getTxReceiptWithEffect(h)));
    return new Map([
      ...known,
      ...misses
        .map((h, i): [string, ValidationTxData | undefined] => {
          const receipt = fetched[i];
          if (!receipt.isMined() || !receipt.txEffect) {
            return [h.toString(), undefined];
          }
          return [
            h.toString(),
            {
              noteHashes: receipt.txEffect.noteHashes,
              nullifiers: receipt.txEffect.nullifiers,
              l2BlockNumber: receipt.blockNumber,
              l2BlockHash: receipt.blockHash,
              txIndexInBlock: receipt.txIndexInBlock,
            },
          ];
        })
        .filter((entry): entry is [string, ValidationTxData] => entry[1] !== undefined),
    ]);
  }

  /**
   * Reads a receipt with its effect, at most once per tx for the lifetime of this execution.
   *
   * A receipt is not cacheable in general, since pending, mined and dropped are all correct answers to the same call
   * over time. Within one execution it is: the execution is anchored at a fixed block, and validation runs in several
   * batches that name overlapping tx hashes, so re-reading would both cost extra requests and let one execution see a
   * tx as included in one batch and absent in the next.
   */
  #getTxReceiptWithEffect(txHash: TxHash) {
    const key = txHash.toString();
    let receipt = this.txReceiptsCache.get(key);
    if (!receipt) {
      receipt = this.aztecNode.getTxReceipt(txHash, { includeTxEffect: true }).catch(err => {
        this.txReceiptsCache.delete(key);
        throw err;
      });
      this.txReceiptsCache.set(key, receipt);
    }
    return receipt;
  }

  async #getTxEffectsBatch<T>(
    txHashes: EphemeralArray<TxHash>,
    oracleName: string,
    fetch: (txHash: TxHash) => Promise<Option<T>>,
  ): Promise<EphemeralArray<Option<T>>> {
    const hashes = txHashes.readAll(this.ephemeralArrayService);
    if (hashes.some(txHash => txHash.hash.isZero())) {
      throw new Error(`Invalid tx hash passed into ${oracleName} oracle handler`);
    }

    const uniqueTxHashes = uniqueBy(hashes, h => h.toString());
    const options = await allToCompletion(uniqueTxHashes.map(fetch));
    const optionsByHash = new Map(uniqueTxHashes.map((txHash, i) => [txHash.toString(), options[i]]));

    return EphemeralArray.fromValues(
      this.ephemeralArrayService,
      hashes.map(txHash => optionsByHash.get(txHash.toString())!),
    );
  }

  async #getTxEffectOption(txHash: TxHash): Promise<Option<TxEffectData>> {
    const withBlock = await this.#getTxEffectWithBlockOption(txHash);
    return withBlock.isSome() ? Option.some(withBlock.value.effect) : Option.none();
  }

  async #getTxEffectWithBlockOption(txHash: TxHash): Promise<Option<TxEffectWithBlockData>> {
    const receipt = await this.#getTxReceiptWithEffect(txHash);
    // TODO: getTxReceipt takes no block parameter, so this resolves the tx against the node's current tip and
    // then only compares block numbers. A reorg or a pruned proposed block below the anchor can seat a different block
    // at the same height, letting an effect from a block that is not on the anchor's chain through. Anchor by block
    // hash once the node exposes an anchored tx-effect lookup.
    if (!receipt.isMined() || !receipt.txEffect || receipt.blockNumber > this.anchorBlockHeader.getBlockNumber()) {
      return Option.none();
    }
    return Option.some({
      effect: this.#toTxEffectData(receipt.txEffect),
      block: { blockNumber: receipt.blockNumber, blockHash: receipt.blockHash.toFr() },
    });
  }

  #toTxEffectData(txEffect: TxEffect): TxEffectData {
    return {
      ...txEffect,
      revertCode: txEffect.revertCode.getCode(),
      publicLogs: FlatPublicLogs.fromLogs(txEffect.publicLogs),
      contractClassLogs: txEffect.contractClassLogs.map(log => ({
        contractAddress: log.contractAddress,
        fields: log.fields.toFields(),
        emittedLength: log.emittedLength,
      })),
    };
  }

  /**
   * Runs a query concurrently with a validation that the block hash is not ahead of the anchor block. `query` receives
   * the block parameter to name in its node call, which is `blockHash` itself except when it names the anchor: there
   * the anchor's height is at hand, so it travels with the hash and a node that has not seen the anchor yet can tell
   * a client one block ahead of it from one naming a block it will never have.
   *
   * Historical hashes keep their bare form deliberately. Their height is not known here, and a deliberate probe for a
   * block the node may have reorged away must stay a plain hash lookup.
   */
  async #queryWithBlockHashNotAfterAnchor<T>(
    blockHash: BlockHash,
    query: (referenceBlock: BlockParameter) => Promise<T>,
  ): Promise<T> {
    // Most contracts query state at the "current" block, which is the anchor. Skip the validation when we can.
    const anchorHash = await this.anchorBlockHeader.hash();
    if (blockHash.equals(anchorHash)) {
      return query(await this.anchorBlockHeader.toBlockParameter());
    }

    const [response] = await allToCompletion([
      query(blockHash),
      (async () => {
        const block = await this.aztecNode.getBlock(blockHash);
        const header = block?.header;
        if (!header) {
          throw new Error(`Could not find block header for block hash ${blockHash}`);
        }

        if (header.getBlockNumber() > this.anchorBlockHeader.getBlockNumber()) {
          throw new Error(
            `Made a node query with a reference block hash ${blockHash} with block number ${header.getBlockNumber()}, which is ahead of the anchor block number ${this.anchorBlockHeader.getBlockNumber()} (from anchor block hash ${anchorHash}).`,
          );
        }
      })(),
    ]);
    return response;
  }

  /** The execution context of the current call. */
  protected get callerContext(): 'private' | 'private view' | 'utility' {
    return 'utility';
  }

  /** The address of the contract whose function is being executed, from the call context. */
  protected get contractAddress(): AztecAddress {
    return this.callContext.contractAddress;
  }
}

// Cross-contract utility calls that any contract may make without an `authorizeUtilityCall` hook. Aztec.nr makes these
// on the app's behalf, and each is safe to make for any app. The functions can differ between the versions of a contract,
// and what makes one safe holds in every version that has it.
const PREAUTHORIZED_UTILITY_CALLS: { versions: AztecAddress[]; signatures: string[] }[] = [
  {
    // Aztec.nr's message delivery and discovery read handshakes from the handshake registry.
    versions: Object.values(StandardContractAddress.HandshakeRegistry),
    signatures: [
      // Siloes every returned secret to `msg_sender`.
      'get_incoming_handshakes((Field))',
      // Siloes every returned secret to `msg_sender`.
      'get_outgoing_handshakes((Field),(Field))',
      // Only exposes ephemeral public keys, from which the shared secret cannot be derived without the recipient's
      // secret keys.
      'get_non_interactive_handshakes((Field),u32)',
      // Siloes every returned secret to `msg_sender`.
      'get_app_siloed_secrets((Field),(Field))',
    ],
  },
  {
    // Aztec.nr reads recipients' post-quantum public keys from the post-quantum public key registry.
    versions: Object.values(StandardContractAddress.PostQuantumPublicKeyRegistry),
    signatures: [
      // Only returns public keys.
      'get_post_quantum_public_key((Field))',
    ],
  },
];

async function doesSelectorHaveSignature(functionSelector: FunctionSelector, signature: string): Promise<boolean> {
  return functionSelector.equals(await FunctionSelector.fromSignature(signature));
}

/**
 * Whether a cross-contract utility call is one of the {@link PREAUTHORIZED_UTILITY_CALLS}.
 *
 * These calls are authorized by PXE for every wallet, without consulting the `authorizeUtilityCall` hook, so that
 * wallets don't need to know the registries exist in order to send and discover messages through them.
 */
async function isPreauthorizedUtilityCall(
  targetContractAddress: AztecAddress,
  functionSelector: FunctionSelector,
): Promise<boolean> {
  const calls = PREAUTHORIZED_UTILITY_CALLS.find(({ versions }) =>
    versions.some(version => version.equals(targetContractAddress)),
  );
  if (!calls) {
    return false;
  }

  const matches = await allToCompletion(
    calls.signatures.map(signature => doesSelectorHaveSignature(functionSelector, signature)),
  );
  return matches.some(Boolean);
}

function toPendingTaggedLog(retrievedLog: RetrievedTaggedLogWithMessagingSecret): PendingTaggedLog {
  return {
    log: retrievedLog.logData,
    context: toResolvedTx(retrievedLog),
    messagingSecret: retrievedLog.messagingSecret.secret,
  };
}

function toResolvedTx(tx: TxOnchainContext): ResolvedTx {
  const { txHash, blockNumber, blockHash, noteHashes, nullifiers } = tx;
  return {
    txHash,
    uniqueNoteHashesInTx: noteHashes,
    firstNullifierInTx: nullifiers[0],
    blockNumber,
    blockHash: blockHash.toFr(),
  };
}

function toLogRetrievalResponse(retrievedLog: RetrievedTaggedLog): LogRetrievalResponse {
  const { logData, txHash, blockNumber, blockHash, blockTimestamp, noteHashes, nullifiers } = retrievedLog;
  return {
    // Skip the tag, and clip to the wire cap: public logs can exceed PRIVATE_LOG_CIPHERTEXT_LEN, which is the fixed
    // size of the oracle's BoundedVec slot. A no-op for private logs, which are already within the cap.
    logPayload: logData.slice(1, 1 + PRIVATE_LOG_CIPHERTEXT_LEN),
    txHash,
    uniqueNoteHashesInTx: noteHashes,
    firstNullifierInTx: nullifiers[0],
    blockNumber,
    blockTimestamp,
    blockHash,
  };
}

function toValidationTxData(tx: TxOnchainContext): ValidationTxData {
  const { blockNumber, blockHash, txIndexInBlock, noteHashes, nullifiers } = tx;
  return { noteHashes, nullifiers, l2BlockNumber: blockNumber, l2BlockHash: blockHash, txIndexInBlock };
}

/** The onchain context of a tx served to note and event validation: the union of what the two services read. */
type ValidationTxData = NoteValidationTxData & EventValidationTxData;
