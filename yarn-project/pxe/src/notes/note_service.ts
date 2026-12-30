import { chunk, compactArray } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { AnchoredBlockParameter, DataInBlock, InBlock } from '@aztec-labs/stdlib/block';
import { computeUniqueNoteHash, siloNoteHash, siloNullifier } from '@aztec-labs/stdlib/hash';
import { type AztecNode, MAX_RPC_LEN } from '@aztec-labs/stdlib/interfaces/client';
import { Note, NoteDao, NoteStatus } from '@aztec-labs/stdlib/note';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import type { NoteOrigin } from '../contract_function_simulator/noir-structs/note_origin.js';
import type { NoteValidationRequest } from '../contract_function_simulator/noir-structs/note_validation_request.js';
import type { NotesFilter } from '../notes_filter.js';
import { assertAllowedScope } from '../storage/allowed_scopes.js';
import { assertOwnContract } from '../storage/assert_own_contract.js';
import type { NoteStore } from '../storage/note_store/note_store.js';
import type { ChangeSetId } from '../storage/staged_write_coordinator.js';

/**
 * Wraps a NoteStore, limiting every operation to the notes of `contractAddress` stored under one of `scopes` and
 * created up to the anchor block.
 */
export class NoteService {
  constructor(
    private readonly noteStore: NoteStore,
    private readonly aztecNode: AztecNode,
    private readonly anchorBlockHeader: BlockHeader,
    private readonly contractAddress: AztecAddress,
    private readonly scopes: AztecAddress[],
    private readonly changeSetId: ChangeSetId,
  ) {}

  /**
   * Retrieves the contract's notes that are stored in the database for a given storage slot.
   *
   * Only returns notes stored under the service's scopes. If it has no scopes, it returns no notes.
   *
   * @param owner - The owner of the notes. If undefined, returns notes for all known owners.
   * @param status - The status of notes to fetch.
   */
  public async getNotes(owner: AztecAddress | undefined, storageSlot: Fr, status: NoteStatus) {
    const noteDaos = await this.#getNoteDaos({ owner, storageSlot, status });
    return noteDaos.map(
      ({ contractAddress, owner, storageSlot, randomness, noteNonce, note, noteHash, siloedNullifier }) => ({
        contractAddress,
        owner,
        storageSlot,
        randomness,
        noteNonce,
        note,
        noteHash,
        isPending: false, // Note service deals only with settled notes
        siloedNullifier,
      }),
    );
  }

  /**
   * Returns the tx and block in which a settled note of the contract was created, or `undefined` if no such note is
   * stored under the service's scopes. Nullified notes are also returned.
   */
  public async getSettledNoteOrigin(noteHash: Fr, noteNonce: Fr): Promise<NoteOrigin | undefined> {
    // The store is only indexed by contract, so this scans all of the contract's notes. The query is rare enough and
    // stores are small enough that this is not a concern.
    const notes = await this.#getNoteDaos({ status: NoteStatus.ACTIVE_OR_NULLIFIED });
    const note = notes.find(note => note.noteHash.equals(noteHash) && note.noteNonce.equals(noteNonce));

    return (
      note && {
        txHash: note.txHash.hash,
        block: { blockNumber: note.l2BlockNumber, blockHash: Fr.fromHexString(note.l2BlockHash) },
      }
    );
  }

  /**
   * Looks for nullifiers of active contract notes and marks them as nullified if a nullifier is found.
   *
   * Fetches notes from the NoteStore and checks which nullifiers are present in the
   * onchain nullifier Merkle tree - up to the latest locally synced block. We use the
   * locally synced block instead of querying the chain's 'latest' block to ensure correctness:
   * notes are only marked nullified once their corresponding nullifier has been included in a
   * block up to which the PXE has synced.
   * This allows recent nullifications to be processed even if the node is not an archive node.
   *
   * Only checks notes stored under the service's scopes.
   */
  public async syncNoteNullifiers(): Promise<void> {
    const anchor = await this.anchorBlockHeader.toBlockParameter();

    const contractNotes = await this.#getNoteDaos({ status: NoteStatus.ACTIVE });

    if (contractNotes.length === 0) {
      return;
    }

    const nullifiersToCheck = contractNotes.map(note => note.siloedNullifier);
    const nullifierIndexes = await this.#findNullifierIndexes(anchor, nullifiersToCheck);

    const foundNullifiers = compactArray(
      nullifiersToCheck.map((nullifier, i) => {
        if (nullifierIndexes[i] !== undefined) {
          return { ...nullifierIndexes[i], ...{ data: nullifier } } as DataInBlock<Fr>;
        }
      }),
    ) as DataInBlock<Fr>[];

    await this.noteStore.applyNullifiers(foundNullifiers, this.changeSetId);
  }

  /**
   * Validates and stores a batch of notes against the pre-fetched onchain context of their txs.
   *
   * For each request we must verify that:
   *  - the note actually exists in the corresponding tx effect (and thus in the note hash tree), and
   *  - the note has not already been nullified.
   *
   * Failing to do either would result in circuits getting either non-existent notes and failing to produce inclusion
   * proofs for them, or getting nullified notes and producing duplicate nullifiers, both of which are catastrophic
   * failure modes.
   *
   * Note that adding a note and removing it is *not* equivalent to never adding it in the first place. A nullifier
   * emitted in a block that comes after note creation might result in the note being de-nullified by a chain reorg,
   * so we must store both the note hash and nullifier block information.
   *
   * @param requests - The notes to validate and store. Must all be notes of the contract.
   * @param scope - The scope under which the notes are being stored. Must be one of the service's scopes.
   * @param validationTxData - The onchain context of each request's tx, keyed by `TxHash.toString()`. Must contain
   * entries for every request's txHash; missing entries are treated as a node bug and cause an error.
   */
  public async validateAndStoreNotes(
    requests: NoteValidationRequest[],
    scope: AztecAddress,
    validationTxData: ReadonlyMap<string, NoteValidationTxData>,
  ): Promise<void> {
    // Storing a note for an account that is not in scope is not unsafe, as we only store notes that the contract
    // validated and that exist onchain. We currently have no use case for it however, and so we forbid this to err on
    // the side of safety: only the stores of accounts in scope can be accessed during a run.
    assertAllowedScope(scope, this.scopes);

    // The PXE cannot check a note's owner, content and nullifier against its note hash, since only the note's contract
    // knows how these derive from one another. It trusts each contract to describe its own notes instead, so a
    // contract must not be able to describe those of another.
    for (const { contractAddress } of requests) {
      assertOwnContract(contractAddress, this.contractAddress);
    }

    if (requests.length === 0) {
      return;
    }

    // We avoid making node queries at 'latest' since we don't want to process notes or nullifiers that only exist ahead
    // in time of the locally synced state.
    // Note that while this technically results in historical queries, we perform it at the latest locally synced block
    // number which *should* be recent enough to be available, even for non-archive nodes.
    // Also note that the note should never be ahead of the synced block here since `fetchTaggedLogs` only processes
    // logs up to the synced block making this only an additional safety check.
    const anchorBlockNumber = this.anchorBlockHeader.getBlockNumber();
    const anchor = await this.anchorBlockHeader.toBlockParameter();

    // By computing siloed and unique note hashes ourselves we prevent contracts from interfering with the note storage
    // of other contracts, which would constitute a security breach.
    const computed = await allToCompletion(
      requests.map(async ({ contractAddress, noteHash, nullifier, noteNonce }) => {
        const [siloedNoteHash, siloedNullifier] = await allToCompletion([
          siloNoteHash(contractAddress, noteHash),
          siloNullifier(contractAddress, nullifier),
        ]);
        const uniqueNoteHash = await computeUniqueNoteHash(noteNonce, siloedNoteHash);
        return { uniqueNoteHash, siloedNullifier };
      }),
    );

    const nullifierIndexes = await this.#findNullifierIndexes(
      anchor,
      computed.map(c => c.siloedNullifier),
    );

    const noteDaos: NoteDao[] = [];
    const foundNullifiers: DataInBlock<Fr>[] = [];

    for (let i = 0; i < requests.length; i++) {
      const { contractAddress, owner, storageSlot, randomness, noteNonce, content, noteHash, txHash } = requests[i];
      const { uniqueNoteHash, siloedNullifier } = computed[i];
      const nullifierIndex = nullifierIndexes[i];

      const txData = validationTxData.get(txHash.toString());
      if (!txData) {
        // We error out instead of just logging a warning and skipping the note because this would indicate a bug. This
        // is because the node has already served info about this tx either when obtaining the log (LogResult carries
        // the tx info) or when getting metadata for the offchain message (before the message got passed to
        // `process_log`).
        throw new Error(`Could not find tx effect for tx hash ${txHash} when processing a note.`);
      }

      if (txData.l2BlockNumber > anchorBlockNumber) {
        // If the message was delivered onchain, this would indicate a bug: log sync should never load logs from blocks
        // newer than the anchor block. If the note came via an offchain message, it would likely also be a bug, since
        // we sync a new anchor block before calling `process_message`. For this not to be a bug, the message would
        // need to come from a newer block than the anchor served by the node, implying the node isn't properly synced.
        //     We therefore error out here rather than assuming the offchain message was constructed by a malicious
        // sender with the intention of bricking recipient's PXE (if we assumed that we would just ignore the message).
        throw new Error(
          `Obtained a newer tx effect for ${txHash} for a note validation request than the anchor block ${anchorBlockNumber}. This is a bug as we should not ever be processing a note from a newer block than the anchor block.`,
        );
      }

      // Find the index of the note hash in the noteHashes array to determine note ordering within the tx
      const noteIndexInTx = txData.noteHashes.findIndex(nh => nh.equals(uniqueNoteHash));
      if (noteIndexInTx === -1) {
        // Similar to the comment above - we error out as this would indicate a bug in nonce discovery.
        throw new Error(`Note hash ${noteHash} (uniqued as ${uniqueNoteHash}) is not present in tx ${txHash}`);
      }

      noteDaos.push(
        new NoteDao(
          new Note(content),
          contractAddress,
          owner,
          storageSlot,
          randomness,
          noteNonce,
          noteHash,
          siloedNullifier,
          txHash,
          txData.l2BlockNumber,
          txData.l2BlockHash.toString(),
          txData.txIndexInBlock,
          noteIndexInTx,
        ),
      );

      if (nullifierIndex !== undefined) {
        // We found a nullifier index which implies that the note has already been nullified.
        const { data: _, ...blockHashAndNum } = nullifierIndex;
        foundNullifiers.push({ data: siloedNullifier, ...blockHashAndNum });
      }
    }

    await this.noteStore.addNotes(noteDaos, scope, this.changeSetId);

    if (foundNullifiers.length > 0) {
      await this.noteStore.applyNullifiers(foundNullifiers, this.changeSetId);
    }
  }

  /**
   * Retrieves the contract's notes created up to the anchor block.
   *
   * A note created after the anchor block is left out, since its existence cannot be proven at that block. A note
   * counts as nullified once its nullifier has been recorded, even if it was emitted after the anchor block, since a
   * transaction that nullified it again would be invalid.
   */
  async #getNoteDaos(filter: Pick<NotesFilter, 'owner' | 'storageSlot'> & { status: NoteStatus }): Promise<NoteDao[]> {
    const noteDaos = await this.noteStore.getNotes(
      { ...filter, contractAddress: this.contractAddress, scopes: this.scopes },
      this.changeSetId,
    );
    return noteDaos.filter(note => note.l2BlockNumber <= this.anchorBlockHeader.getBlockNumber());
  }

  async #findNullifierIndexes(anchor: AnchoredBlockParameter, siloedNullifiers: Fr[]) {
    const batches = chunk(siloedNullifiers, MAX_RPC_LEN);
    return (
      await allToCompletion(
        batches.map(batch => this.aztecNode.findLeavesIndexes(anchor, MerkleTreeId.NULLIFIER_TREE, batch)),
      )
    ).flat();
  }
}

/** The onchain context of the tx a note validation request points at: where it was mined and its note hashes. */
export type NoteValidationTxData = InBlock & {
  noteHashes: Fr[];
  txIndexInBlock: number;
};
