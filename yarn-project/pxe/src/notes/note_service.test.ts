import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { KeyStore } from '@aztec-labs/key-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash, randomDataInBlock } from '@aztec-labs/stdlib/block';
import type { CompleteAddress } from '@aztec-labs/stdlib/contract';
import { computeUniqueNoteHash, siloNoteHash, siloNullifier } from '@aztec-labs/stdlib/hash';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { deriveKeys } from '@aztec-labs/stdlib/keys';
import { NoteDao, NoteStatus } from '@aztec-labs/stdlib/note';
import { makeBlockHeader } from '@aztec-labs/stdlib/testing';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import { TxEffect, TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';

import type { NoteValidationRequest } from '../contract_function_simulator/noir-structs/note_validation_request.js';
import { NoteStore } from '../storage/note_store/note_store.js';
import type { ChangeSetId } from '../storage/staged_write_coordinator.js';
import { NoteService, type NoteValidationTxData } from './note_service.js';

describe('NoteService', () => {
  let noteStore: NoteStore;
  let keyStore: KeyStore;
  let aztecNode: ReturnType<typeof mock<AztecNode>>;
  const syncedBlockNumber = 42;
  let recipient: CompleteAddress;
  let contractAddress: AztecAddress;

  let noteService: NoteService;

  const makeNoteService = (scopes: AztecAddress[], blockNumber = BlockNumber(syncedBlockNumber)) =>
    new NoteService(noteStore, aztecNode, makeBlockHeader(0, { blockNumber }), contractAddress, scopes, 'test');

  const makeNote = (overrides: Partial<NoteDao> = {}) =>
    NoteDao.random({ contractAddress, l2BlockNumber: BlockNumber(syncedBlockNumber), ...overrides });

  const setSyncedBlockNumber = (blockNumber: BlockNumber) => {
    noteService = makeNoteService([recipient.address], blockNumber);
  };

  const mockAllNullifiersFound = () => {
    aztecNode.findLeavesIndexes.mockImplementation((_referenceBlock, _treeId, leaves) =>
      Promise.resolve(leaves.map(() => randomDataInBlock(123n))),
    );
  };

  beforeEach(async () => {
    const store = await openTmpStore('test');
    keyStore = new KeyStore(store);
    noteStore = new NoteStore(store);
    noteStore.beginChangeSet('test');
    aztecNode = mock<AztecNode>();

    contractAddress = await AztecAddress.random();

    recipient = await keyStore.addAccount(await deriveKeys(new Fr(69)), Fr.random());

    const notes = await noteStore.getNotes({ contractAddress, scopes: [recipient.address] }, 'test');
    expect(notes).toHaveLength(0);

    const accounts = await keyStore.getAccounts();
    expect(accounts).toHaveLength(1);

    setSyncedBlockNumber(BlockNumber(syncedBlockNumber));
  });

  it('should remove notes that have been nullified', async () => {
    const noteDao = await makeNote();

    // Spy on the noteStore.applyNullifiers to later on have additional guarantee that we really removed
    // the note.
    jest.spyOn(noteStore, 'applyNullifiers');

    await noteStore.addNotes([noteDao], recipient.address, 'test');

    // Set up the nullifier in the merkle tree
    const nullifierIndex = randomDataInBlock(123n);
    aztecNode.findLeavesIndexes.mockResolvedValue([nullifierIndex]);

    await noteService.syncNoteNullifiers();

    const remainingNotes = await noteStore.getNotes(
      {
        contractAddress,
        status: NoteStatus.ACTIVE,
        scopes: [recipient.address],
      },
      'test',
    );
    expect(remainingNotes).toHaveLength(0);

    // Verify the note was removed by checking the spy
    expect(noteStore.applyNullifiers).toHaveBeenCalledTimes(1);

    // Verify that the changes persist after change set commit
    {
      await noteStore.commitChangeSet('test');
      noteStore.beginChangeSet('fresh-change-set');
      const remainingNotes = await noteStore.getNotes(
        {
          contractAddress,
          status: NoteStatus.ACTIVE,
          scopes: [recipient.address],
        },
        'fresh-change-set',
      );
      expect(remainingNotes).toHaveLength(0);
    }
  });

  it('should keep notes that have not been nullified', async () => {
    const noteDao = await makeNote();

    await noteStore.addNotes([noteDao], recipient.address, 'test');

    // No nullifier found in merkle tree
    aztecNode.findLeavesIndexes.mockResolvedValue([undefined]);

    await noteService.syncNoteNullifiers();

    const remainingNotes = await noteStore.getNotes(
      {
        contractAddress,
        status: NoteStatus.ACTIVE,
        scopes: [recipient.address],
      },
      'test',
    );
    expect(remainingNotes).toHaveLength(1);
    expect(remainingNotes[0]).toEqual(noteDao);

    // Verify that the changes persist after change set commit
    {
      await noteStore.commitChangeSet('test');
      noteStore.beginChangeSet('fresh-change-set');
      const remainingNotes = await noteStore.getNotes(
        {
          contractAddress,
          status: NoteStatus.ACTIVE,
          scopes: [recipient.address],
        },
        'fresh-change-set',
      );
      expect(remainingNotes).toHaveLength(1);
      expect(remainingNotes[0]).toEqual(noteDao);
    }
  });

  // Verifies that notes are not marked as nullified when their nullifier only exists in blocks that haven't been
  // synced yet. We mock the nullifier to only exist in blocks beyond our current sync point, then verify the note
  // is not removed by applyNullifiers.
  it('should not remove notes if nullifier is in unsynced blocks', async () => {
    const noteDao = await makeNote();

    await noteStore.addNotes([noteDao], recipient.address, 'test');

    // Mock nullifier to only exist after synced block
    aztecNode.findLeavesIndexes.mockImplementation(blockNum => {
      if (typeof blockNum === 'number' && blockNum > syncedBlockNumber) {
        return Promise.resolve([randomDataInBlock(0n)]);
      }
      return Promise.resolve([undefined]);
    });

    await noteService.syncNoteNullifiers();

    // Verify note still exists
    const remainingNotes = await noteStore.getNotes(
      {
        contractAddress,
        status: NoteStatus.ACTIVE,
        scopes: [recipient.address],
      },
      'test',
    );
    expect(remainingNotes).toHaveLength(1);
    expect(remainingNotes[0]).toEqual(noteDao);

    // Verify that the changes persist after change set commit
    {
      await noteStore.commitChangeSet('test');
      noteStore.beginChangeSet('fresh-change-set');
      const remainingNotes = await noteStore.getNotes(
        {
          contractAddress,
          status: NoteStatus.ACTIVE,
          scopes: [recipient.address],
        },
        'fresh-change-set',
      );
      expect(remainingNotes).toHaveLength(1);
      expect(remainingNotes[0]).toEqual(noteDao);
    }
  });

  it('should remove nullified notes of all its scopes', async () => {
    const otherAccount = await AztecAddress.random();
    await noteStore.addNotes([await makeNote()], recipient.address, 'test');
    await noteStore.addNotes([await makeNote()], otherAccount, 'test');
    mockAllNullifiersFound();

    const scopes = [recipient.address, otherAccount];
    await makeNoteService(scopes).syncNoteNullifiers();

    expect(await noteStore.getNotes({ contractAddress, status: NoteStatus.ACTIVE, scopes }, 'test')).toEqual([]);
    // The nullifiers of all scopes are looked up in a single batched call.
    expect(aztecNode.findLeavesIndexes).toHaveBeenCalledTimes(1);
  });

  it('should keep nullified notes outside its scopes', async () => {
    const otherAccount = await AztecAddress.random();
    const otherAccountNote = await makeNote();
    await noteStore.addNotes([await makeNote()], recipient.address, 'test');
    await noteStore.addNotes([otherAccountNote], otherAccount, 'test');
    mockAllNullifiersFound();

    await makeNoteService([recipient.address]).syncNoteNullifiers();

    const activeNotes = await noteStore.getNotes(
      { contractAddress, status: NoteStatus.ACTIVE, scopes: [recipient.address, otherAccount] },
      'test',
    );
    expect(activeNotes).toEqual([otherAccountNote]);
  });

  it('should keep nullified notes of other contracts', async () => {
    const otherContract = await AztecAddress.random();
    const otherContractNote = await makeNote({ contractAddress: otherContract });
    await noteStore.addNotes([otherContractNote], recipient.address, 'test');
    mockAllNullifiersFound();

    await noteService.syncNoteNullifiers();

    const activeNotes = await noteStore.getNotes(
      { contractAddress: otherContract, status: NoteStatus.ACTIVE, scopes: [recipient.address] },
      'test',
    );
    expect(activeNotes).toEqual([otherContractNote]);
  });

  it('should keep nullified notes created after the anchor block', async () => {
    const noteAfterAnchor = await makeNote({ l2BlockNumber: BlockNumber(syncedBlockNumber + 1) });
    await noteStore.addNotes([await makeNote(), noteAfterAnchor], recipient.address, 'test');
    mockAllNullifiersFound();

    await noteService.syncNoteNullifiers();

    const activeNotes = await noteStore.getNotes(
      { contractAddress, status: NoteStatus.ACTIVE, scopes: [recipient.address] },
      'test',
    );
    expect(activeNotes).toEqual([noteAfterAnchor]);
  });

  it('should keep all nullified notes if it has no scopes', async () => {
    const noteDao = await makeNote();
    await noteStore.addNotes([noteDao], recipient.address, 'test');
    mockAllNullifiersFound();

    await makeNoteService([]).syncNoteNullifiers();

    const activeNotes = await noteStore.getNotes(
      { contractAddress, status: NoteStatus.ACTIVE, scopes: [recipient.address] },
      'test',
    );
    expect(activeNotes).toEqual([noteDao]);
  });

  describe('getNotes', () => {
    let storageSlot: Fr;
    let otherAccount: AztecAddress;
    let recipientNote: NoteDao;
    let otherAccountNote: NoteDao;

    beforeEach(async () => {
      storageSlot = Fr.random();
      otherAccount = await AztecAddress.random();
      recipientNote = await makeNote({ storageSlot });
      otherAccountNote = await makeNote({ storageSlot });
      await noteStore.addNotes([recipientNote], recipient.address, 'test');
      await noteStore.addNotes([otherAccountNote], otherAccount, 'test');
    });

    async function getNoteHashes(scopes: AztecAddress[], status = NoteStatus.ACTIVE) {
      const notes = await makeNoteService(scopes).getNotes(undefined, storageSlot, status);
      return notes.map(note => note.noteHash);
    }

    it('should return notes of all its scopes', async () => {
      const noteHashes = await getNoteHashes([recipient.address, otherAccount]);

      expect(noteHashes).toHaveLength(2);
      expect(noteHashes).toEqual(expect.arrayContaining([recipientNote.noteHash, otherAccountNote.noteHash]));
    });

    it('should not return notes outside its scopes', async () => {
      expect(await getNoteHashes([recipient.address])).toEqual([recipientNote.noteHash]);
    });

    it('should not return notes of another contract', async () => {
      const otherContractNote = await makeNote({ contractAddress: await AztecAddress.random(), storageSlot });
      await noteStore.addNotes([otherContractNote], recipient.address, 'test');

      expect(await getNoteHashes([recipient.address])).toEqual([recipientNote.noteHash]);
    });

    it('should return no notes if it has no scopes', async () => {
      expect(await getNoteHashes([])).toEqual([]);
    });

    it('should return notes created up to the anchor block', async () => {
      const noteBeforeAnchor = await makeNote({ storageSlot, l2BlockNumber: BlockNumber(syncedBlockNumber - 1) });
      const noteAtAnchor = recipientNote;
      await noteStore.addNotes([noteBeforeAnchor], recipient.address, 'test');

      expect(await getNoteHashes([recipient.address])).toEqual([noteBeforeAnchor.noteHash, noteAtAnchor.noteHash]);
    });

    it.each(['ACTIVE', 'ACTIVE_OR_NULLIFIED'] as const)(
      'should not return notes created after the anchor block (status %s)',
      async statusName => {
        const noteAfterAnchor = await makeNote({ storageSlot, l2BlockNumber: BlockNumber(syncedBlockNumber + 1) });
        await noteStore.addNotes([noteAfterAnchor], recipient.address, 'test');

        expect(await getNoteHashes([recipient.address], NoteStatus[statusName])).toEqual([recipientNote.noteHash]);
      },
    );

    it('should consider a note nullified if its nullifier was emitted after the anchor block', async () => {
      const nullifierBlockNumber = BlockNumber(syncedBlockNumber + 1);
      aztecNode.findLeavesIndexes.mockResolvedValue([
        { data: 123n, l2BlockNumber: nullifierBlockNumber, l2BlockHash: BlockHash.random() },
      ]);
      await makeNoteService([recipient.address], nullifierBlockNumber).syncNoteNullifiers();

      expect(await getNoteHashes([recipient.address], NoteStatus.ACTIVE)).toEqual([]);
      expect(await getNoteHashes([recipient.address], NoteStatus.ACTIVE_OR_NULLIFIED)).toEqual([
        recipientNote.noteHash,
      ]);
    });
  });

  describe('getSettledNoteOrigin', () => {
    const blockNumber = BlockNumber(7);
    const blockHash = BlockHash.random();
    let note: NoteDao;

    beforeEach(async () => {
      note = await makeNote({ l2BlockNumber: blockNumber, l2BlockHash: blockHash.toString() });
      await noteStore.addNotes([note], recipient.address, 'test');
    });

    it('should return the tx and block of the note with the given hash and nonce', async () => {
      const sameHashOtherNonce = await makeNote({ noteHash: note.noteHash });
      await noteStore.addNotes([sameHashOtherNonce], recipient.address, 'test');

      expect(await noteService.getSettledNoteOrigin(note.noteHash, note.noteNonce)).toEqual({
        txHash: note.txHash.hash,
        block: { blockNumber, blockHash: blockHash.toFr() },
      });
    });

    it('should return the origin of a nullified note', async () => {
      mockAllNullifiersFound();
      await noteService.syncNoteNullifiers();
      expect(
        await noteStore.getNotes({ contractAddress, status: NoteStatus.ACTIVE, scopes: [recipient.address] }, 'test'),
      ).toEqual([]);

      expect(await noteService.getSettledNoteOrigin(note.noteHash, note.noteNonce)).toEqual({
        txHash: note.txHash.hash,
        block: { blockNumber, blockHash: blockHash.toFr() },
      });
    });

    it('should return undefined if no note has the given hash', async () => {
      expect(await noteService.getSettledNoteOrigin(Fr.random(), note.noteNonce)).toBeUndefined();
    });

    it('should return undefined if no note has the given nonce', async () => {
      expect(await noteService.getSettledNoteOrigin(note.noteHash, Fr.random())).toBeUndefined();
    });

    it('should return undefined for a note of another contract', async () => {
      const otherContractNote = await makeNote({ contractAddress: await AztecAddress.random() });
      await noteStore.addNotes([otherContractNote], recipient.address, 'test');

      expect(
        await noteService.getSettledNoteOrigin(otherContractNote.noteHash, otherContractNote.noteNonce),
      ).toBeUndefined();
    });

    it('should return undefined for a note outside its scopes', async () => {
      const otherAccount = await AztecAddress.random();
      const service = makeNoteService([otherAccount]);
      expect(await service.getSettledNoteOrigin(note.noteHash, note.noteNonce)).toBeUndefined();
    });

    it('should return the origin of a note created in the anchor block', async () => {
      const service = makeNoteService([recipient.address], blockNumber);
      expect(await service.getSettledNoteOrigin(note.noteHash, note.noteNonce)).toEqual({
        txHash: note.txHash.hash,
        block: { blockNumber, blockHash: blockHash.toFr() },
      });
    });

    it('should return undefined for a note created after the anchor block', async () => {
      const service = makeNoteService([recipient.address], BlockNumber(blockNumber - 1));
      expect(await service.getSettledNoteOrigin(note.noteHash, note.noteNonce)).toBeUndefined();
    });
  });

  describe('validateAndStoreNotes', () => {
    // Recipient is different from the owner because recipient refers to the
    // recipient of the message containing the note, while owner refers to the
    // owner of the note.
    let owner: AztecAddress;
    let storageSlot: Fr;
    let randomness: Fr;
    let noteNonce: Fr;
    let content: Fr[];

    let noteHash: Fr;
    let uniqueNoteHash: Fr;
    let nullifier: Fr;

    let txHash: TxHash;
    let txEffect: TxEffect;
    let validationTxData: NoteValidationTxData;
    let blockNumber: BlockNumber;

    let buildRequest: (overrides?: Partial<NoteValidationRequest>) => NoteValidationRequest;

    // beforeEach sets up the happy path case, so error modes are tested
    // by minimally failing happy path conditions
    beforeEach(async () => {
      noteHash = Fr.random();
      nullifier = Fr.random();
      txHash = TxHash.random();
      owner = await AztecAddress.random();
      storageSlot = Fr.random();
      randomness = Fr.random();
      noteNonce = Fr.random();
      content = [Fr.random(), Fr.random()];

      uniqueNoteHash = await computeUniqueNoteHash(noteNonce, await siloNoteHash(contractAddress, noteHash));

      blockNumber = BlockNumber(42);

      txEffect = TxEffect.from({
        ...(await TxEffect.random()),
        noteHashes: [uniqueNoteHash],
      });

      validationTxData = {
        l2BlockNumber: blockNumber,
        l2BlockHash: BlockHash.random(),
        noteHashes: txEffect.noteHashes,
        txIndexInBlock: 0,
      };

      /* Happy path context conditions:
       ** - PXE is sync'd to _at least_ block including tx
       ** - Node knows tx effect (passed in via the prefetched map)
       ** - Node knows unique note hash (and siloed nullifier if requested)
       */
      setSyncedBlockNumber(blockNumber);

      buildRequest = (overrides = {}) => ({
        contractAddress: overrides.contractAddress ?? contractAddress,
        owner: overrides.owner ?? owner,
        storageSlot: overrides.storageSlot ?? storageSlot,
        randomness: overrides.randomness ?? randomness,
        noteNonce: overrides.noteNonce ?? noteNonce,
        content: overrides.content ?? content,
        noteHash: overrides.noteHash ?? noteHash,
        nullifier: overrides.nullifier ?? nullifier,
        txHash: overrides.txHash ?? txHash,
      });

      aztecNode.findLeavesIndexes.mockImplementation((_queryBlockParam, _treeId, leaves) => {
        // By default the notes are not yet nullified.
        return Promise.resolve(leaves.map(() => undefined));
      });
    });

    it('should store note if it exists in a tx effect', async () => {
      await noteService.validateAndStoreNotes([buildRequest()], recipient.address, defaultValidationTxDataMap());

      // Verify note was stored
      const notes = await noteStore.getNotes({ contractAddress, scopes: [recipient.address] }, 'test');

      expect(notes).toHaveLength(1);
      expect(notes[0].noteHash.equals(noteHash)).toBe(true);

      // Verify note is still stored after committing the change set
      {
        await noteStore.commitChangeSet('test');
        noteStore.beginChangeSet('fresh-change-set');

        const notes = await noteStore.getNotes({ contractAddress, scopes: [recipient.address] }, 'fresh-change-set');

        expect(notes).toHaveLength(1);
        expect(notes[0].noteHash.equals(noteHash)).toBe(true);
      }
    });

    it('should throw if the scope is not allowed', async () => {
      const scope = await AztecAddress.random();
      await expect(
        noteService.validateAndStoreNotes([buildRequest()], scope, defaultValidationTxDataMap()),
      ).rejects.toThrow(`Scope ${scope} is not in the allowed scopes list`);
    });

    it('should throw if a note is of another contract', async () => {
      const otherContract = await AztecAddress.random();
      await expect(
        noteService.validateAndStoreNotes(
          [buildRequest({ contractAddress: otherContract })],
          recipient.address,
          defaultValidationTxDataMap(),
        ),
      ).rejects.toThrow(`Contract ${contractAddress} is not allowed to act as ${otherContract}`);
    });

    it('should throw if tx hash does not exist', async () => {
      await expect(
        noteService.validateAndStoreNotes(
          [buildRequest({ txHash: TxHash.random() })],
          recipient.address,
          defaultValidationTxDataMap(),
        ),
      ).rejects.toThrow(/Could not find tx effect/);
    });

    it('should throw if note was not emitted in the tx', async () => {
      await expect(
        noteService.validateAndStoreNotes(
          [buildRequest({ noteHash: Fr.random() })],
          recipient.address,
          defaultValidationTxDataMap(),
        ),
      ).rejects.toThrow(/is not present in tx/);
    });

    it('should throw if tx was mined after synced block number', async () => {
      setSyncedBlockNumber(BlockNumber(blockNumber - 1));

      await expect(
        noteService.validateAndStoreNotes([buildRequest()], recipient.address, defaultValidationTxDataMap()),
      ).rejects.toThrow(/Obtained a newer tx effect for .* for a note validation request than the anchor block/);
    });

    it('should batch findLeavesIndexes across notes', async () => {
      // Two notes from the same tx so we can reuse the validationTxData; each carries its own unique note hash.
      const otherNoteHash = Fr.random();
      const otherNullifier = Fr.random();
      const otherNoteNonce = Fr.random();
      const otherUniqueNoteHash = await computeUniqueNoteHash(
        otherNoteNonce,
        await siloNoteHash(contractAddress, otherNoteHash),
      );

      const sharedTxData: NoteValidationTxData = {
        ...validationTxData,
        noteHashes: [uniqueNoteHash, otherUniqueNoteHash],
      };
      const map = new Map([[txHash.toString(), sharedTxData]]);

      await noteService.validateAndStoreNotes(
        [
          buildRequest(),
          buildRequest({ noteHash: otherNoteHash, nullifier: otherNullifier, noteNonce: otherNoteNonce }),
        ],
        recipient.address,
        map,
      );

      // Both notes should have been looked up in a single batched call.
      expect(aztecNode.findLeavesIndexes).toHaveBeenCalledTimes(1);
      const [, , leaves] = aztecNode.findLeavesIndexes.mock.calls[0];
      expect(leaves).toHaveLength(2);
    });

    it('should nullify note if nullifier index is found', async () => {
      const siloedNullifier = await siloNullifier(contractAddress, nullifier);
      const nullifierIndex = randomDataInBlock(123n);

      // Override the mock to return a nullifier index (indicating the note has been nullified)
      aztecNode.findLeavesIndexes.mockImplementation((_queryBlockNum, treeId, leaves) => {
        return Promise.resolve(
          leaves.map(leaf =>
            treeId == MerkleTreeId.NULLIFIER_TREE && leaf.equals(siloedNullifier) ? nullifierIndex : undefined,
          ),
        );
      });

      await noteService.validateAndStoreNotes([buildRequest()], recipient.address, defaultValidationTxDataMap());

      const verifyNoteNullifiedInChangeSetContext = async (changeSetId: ChangeSetId) => {
        // Now we verify that the note is stored as nullified by checking it can be retrieved only with
        // the ACTIVE_OR_NULLIFIED status on the input.
        const allNotes = await noteStore.getNotes(
          {
            contractAddress,
            scopes: [recipient.address],
            status: NoteStatus.ACTIVE_OR_NULLIFIED,
          },
          changeSetId,
        );
        expect(allNotes).toHaveLength(1);
        expect(allNotes[0].noteHash.equals(noteHash)).toBe(true);

        const activeNotes = await noteStore.getNotes(
          {
            contractAddress,
            scopes: [recipient.address],
            status: NoteStatus.ACTIVE,
          },
          changeSetId,
        );
        expect(activeNotes).toHaveLength(0);
      };

      // Verify store behaves correctly pre and post commit
      await verifyNoteNullifiedInChangeSetContext('test');
      await noteStore.commitChangeSet('test');
      noteStore.beginChangeSet('fresh-change-set');
      await verifyNoteNullifiedInChangeSetContext('fresh-change-set');
    });

    function defaultValidationTxDataMap() {
      return new Map([[txHash.toString(), validationTxData]]);
    }
  });
});
