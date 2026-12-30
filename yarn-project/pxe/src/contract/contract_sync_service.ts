import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray, uniqueBy } from '@aztec-labs/foundation/collection';
import type { Logger } from '@aztec-labs/foundation/log';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import { Semaphore } from '@aztec-labs/foundation/queue';
import { isProtocolContract } from '@aztec-labs/protocol-contracts';
import { type FunctionCall, FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import type { ContractSyncConfig } from '../config/index.js';
import { NoteService } from '../notes/note_service.js';
import type { OperationContributor } from '../operation_lifecycle.js';
import type { ContractStore } from '../storage/contract_store/contract_store.js';
import type { NoteStore } from '../storage/note_store/note_store.js';
import type { Rollbackable } from '../storage/rollbackable.js';
import type { ChangeSetId } from '../storage/staged_write_coordinator.js';
import { type CallKey, ContractCallGraph, type ContractFunction, toCallKey } from './contract_call_graph.js';
import type { ContractClassService } from './contract_class_service.js';
import { syncScope } from './helpers.js';

/**
 * Maximum number of scope syncs running concurrently within a single sync call. Sized to trade off parallelism
 * on non-ACIR work (node RPC, note store reads) against memory pressure from concurrent circuit execution.
 */
export const MAX_CONCURRENT_SCOPE_SYNCS = 5;

/**
 * Selector of the macro-generated `sync_state` utility function, which is the same for every contract.
 * Pinned against a compiled artifact in tests, so a macro signature change fails there.
 */
export const SYNC_STATE_SELECTOR = FunctionSelector.fromString('0x418ef5da');

/**
 * Service for syncing the private state of contracts. It uses a cache to avoid redundant sync operations: a contract is
 * not synced again for an anchor block at or below the one it was last synced at.
 *
 * Contributes to every synced operation (see {@link OperationContributor}): its syncs write into the operation's change
 * set, so it settles them before the change set is decided and releases its per-change-set state on the outcome.
 */
export class ContractSyncService implements OperationContributor, Rollbackable {
  // Tracks contracts synced since last wipe. The cache is keyed per individual scope address
  // (`contractAddress:scopeAddress`). The promise resolves when the contract is synced.
  private readonly syncedContracts: Map<SyncKey, { anchorBlockNumber: BlockNumber; promise: Promise<void> }> =
    new Map();

  // Per-change-set speculation state, dropped when the change set commits or discards.
  private readonly speculationByChangeSet: Map<ChangeSetId, ChangeSetSpeculation> = new Map();

  // Predicts a function's callees from the calls observed in past operations, driving speculative sync.
  private readonly callGraph: ContractCallGraph;

  constructor(
    private aztecNode: AztecNode,
    private contractStore: ContractStore,
    private contractClassService: ContractClassService,
    private noteStore: NoteStore,
    private log: Logger,
    { concurrentContractSyncEnabled }: ContractSyncConfig,
  ) {
    this.callGraph = new ContractCallGraph(concurrentContractSyncEnabled);
  }

  /**
   * Ensures a contract's private state is synchronized.
   * Scopes already synced at the given anchor block or a later one are not synced again.
   */
  async ensureContractSynced({
    contract,
    functionToInvokeAfterSync,
    utilityExecutor,
    anchorBlockHeader,
    changeSetId,
    scopes,
    triggeredBy,
  }: ContractSyncRequest): Promise<void> {
    // A call is recorded only when both functions are known: the invoked callee and the caller that triggered it.
    if (functionToInvokeAfterSync && triggeredBy) {
      this.callGraph.recordCall({
        changeSetId,
        caller: triggeredBy,
        callee: { address: contract, selector: functionToInvokeAfterSync },
      });
    }

    await this.#startSyncIfNeeded(
      contract,
      functionToInvokeAfterSync,
      utilityExecutor,
      anchorBlockHeader,
      changeSetId,
      scopes,
    );
  }

  /**
   * Waits until every speculative sync the change set fired has finished, then rejects if any failed, so the change set
   * discards instead of committing. This is needed because a sync that fails midway can leave partial staged writes,
   * and a speculative failure might not be surfaced by any request.
   */
  async settle(changeSetId: ChangeSetId): Promise<void> {
    // A speculative sync's execution can fire more speculative syncs mid-drain, so loop until no new promises
    // appear, and only escalate once nothing is still writing.
    const { syncs } = this.#speculationForChangeSet(changeSetId);
    const failures: unknown[] = [];
    while (syncs.length > 0) {
      const results = await Promise.allSettled(syncs.splice(0));
      failures.push(...results.filter(result => result.status === 'rejected').map(result => result.reason));
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        'Speculative syncs failed, so the operation must discard its staged writes instead of committing',
      );
    }
  }

  /** Clears sync cache entries for the given scopes of a contract. */
  invalidateContractForScopes(contractAddress: AztecAddress, scopes: AztecAddress[]): void {
    if (scopes.length === 0) {
      return;
    }
    scopes.forEach(scope => this.syncedContracts.delete(toKey(contractAddress, scope)));
  }

  /**
   * Clears sync cache entries of the contracts synced above `toBlock`. The rest remain valid: a sync only stores data
   * from blocks up to the one it ran at.
   */
  rollbackToBlock(toBlock: number): Promise<void> {
    for (const [key, { anchorBlockNumber }] of this.syncedContracts) {
      if (anchorBlockNumber > toBlock) {
        this.syncedContracts.delete(key);
      }
    }
    return Promise.resolve();
  }

  /**
   * Clears sync cache, so that every contract is synced again when next needed. This is required when past syncs may
   * have missed data at any block.
   */
  wipe(): void {
    this.log.debug(`Wiping contract sync cache (${this.syncedContracts.size} entries)`);
    this.syncedContracts.clear();
  }

  onOperationEnd(changeSetId: ChangeSetId, outcome: 'committed' | 'discarded'): void {
    if (outcome === 'committed') {
      this.callGraph.learn(changeSetId);
    } else {
      // We clear the synced contracts cache here because, when the change set is discarded, any associated database
      // writes from the sync are also undone.
      this.syncedContracts.clear();
      this.callGraph.discard(changeSetId);
    }
    this.speculationByChangeSet.delete(changeSetId);
  }

  /**
   * For each distinct unsynced scope, creates a promise that waits on:
   *  1. Note nullifier sync (shared, batched across all unsynced scopes).
   *  2. Per-scope sync (individual, semaphore-bounded).
   * When concurrent contract sync is enabled, the predicted direct callees of the invoked function and of the
   * contract's `sync_state` start speculatively too, once the contract's own syncs have started (see
   * {@link #speculativelySync}).
   * @returns A promise that resolves once every requested scope is synced, including syncs already in flight from
   * concurrent calls. Speculative syncs are not included: those are only awaited by a later request that needs
   * their contract, or by the change set's {@link settle}.
   */
  async #startSyncIfNeeded(
    contractAddress: AztecAddress,
    functionToInvokeAfterSync: FunctionSelector | null,
    utilityExecutor: (call: FunctionCall, scopes: AztecAddress[]) => Promise<any>,
    anchorBlockHeader: BlockHeader,
    changeSetId: ChangeSetId,
    scopes: AztecAddress[],
  ): Promise<void> {
    // A duplicated scope must be synced and awaited once: a second sync's promise would replace the first one's in the
    // cache, leaving the first unawaited, and awaiting a failed sync twice rejects with an AggregateError instead of
    // the sync's own error.
    // TODO(F-930): deduplicate once in the constructor, when the service binds its scopes per run.
    const distinctScopes = uniqueBy(scopes, scope => scope.toString());
    const anchorBlockNumber = anchorBlockHeader.getBlockNumber();
    const scopesToSync = distinctScopes.filter(scope => {
      const lastSync = this.syncedContracts.get(toKey(contractAddress, scope));
      return lastSync === undefined || lastSync.anchorBlockNumber < anchorBlockNumber;
    });
    if (scopesToSync.length > 0) {
      this.log.debug(`Syncing contract ${contractAddress} for ${scopesToSync.length} scope(s)`);

      const syncNullifiersPromise = this.#syncNoteNullifiers(
        contractAddress,
        anchorBlockHeader,
        changeSetId,
        scopesToSync,
      );

      // We build a new semaphore for each sync call, so it rate-limits the scopes within that single call. We do
      // this so that if these scope syncs trigger nested syncs, the nested ones can execute without causing a deadlock.
      const syncSlot = new Semaphore(MAX_CONCURRENT_SCOPE_SYNCS);

      for (const scope of scopesToSync) {
        const key = toKey(contractAddress, scope);
        const syncScopePromise = runBounded(syncSlot, () =>
          syncScope(
            contractAddress,
            this.contractStore,
            this.contractClassService,
            anchorBlockHeader,
            utilityExecutor,
            scope,
          ),
        );
        // This cached promise is what every later request for this scope awaits, and both branches write staged data,
        // so it must run both to completion even when one fails.
        const promise = allToCompletion([syncNullifiersPromise, syncScopePromise])
          .then(() => {})
          .catch(err => {
            // The sync failed, so we delete the entry that marks the contract as synced at this anchor block. The next
            // request will then retry.
            this.syncedContracts.delete(key);
            throw err;
          });
        this.syncedContracts.set(key, { anchorBlockNumber, promise });
      }
    }

    // `sync_state` itself calls other contracts (e.g. most contract syncs query the handshake registry), so its
    // predicted callees start syncing alongside the contract's own syncs.
    this.#speculativelySync(
      contractAddress,
      SYNC_STATE_SELECTOR,
      utilityExecutor,
      anchorBlockHeader,
      changeSetId,
      distinctScopes,
    );
    this.#speculativelySync(
      contractAddress,
      functionToInvokeAfterSync,
      utilityExecutor,
      anchorBlockHeader,
      changeSetId,
      distinctScopes,
    );

    await this.#awaitSync(contractAddress, distinctScopes);
  }

  /**
   * Starts the syncs of the contracts the given function is predicted to call (see {@link ContractCallGraph} for how
   * predictions are learned). Each started sync speculates from its own function in turn, so the whole predicted call
   * tree syncs in parallel with the contract instead of one contract at a time as execution reaches it.
   *
   * A wrong prediction is cheap: the extra node requests are batched into round trips the operation already makes, and
   * the synced data simply goes unused.
   */
  #speculativelySync(
    contractAddress: AztecAddress,
    functionToInvokeAfterSync: FunctionSelector | null,
    utilityExecutor: (call: FunctionCall, scopes: AztecAddress[]) => Promise<any>,
    anchorBlockHeader: BlockHeader,
    changeSetId: ChangeSetId,
    scopes: AztecAddress[],
  ): void {
    // Without a function there is no key to predict from (the request is a direct read).
    if (!functionToInvokeAfterSync) {
      return;
    }
    const speculation = this.#speculationForChangeSet(changeSetId);
    const caller: ContractFunction = { address: contractAddress, selector: functionToInvokeAfterSync };
    for (const callee of this.callGraph.predictDirectCallees(caller)) {
      // The change set's set of already-speculated functions stops the recursion when the predicted graph has a cycle.
      if (speculation.speculated.has(toCallKey(callee))) {
        continue;
      }
      speculation.speculated.add(toCallKey(callee));
      const syncPromise = this.#startSyncIfNeeded(
        callee.address,
        callee.selector,
        utilityExecutor,
        anchorBlockHeader,
        changeSetId,
        scopes,
      );
      speculation.syncs.push(syncPromise);
      // `settle` only escalates these failures at the end of the change set: catch here so one does not become an
      // unhandled rejection before then, and log it.
      syncPromise.catch(err => {
        this.log.warn(`Speculative sync of ${callee.address} failed`, { changeSetId, err });
      });
    }
  }

  /** Syncs note nullifiers across all unsynced scopes in a single batched call. */
  async #syncNoteNullifiers(
    contractAddress: AztecAddress,
    anchorBlockHeader: BlockHeader,
    changeSetId: ChangeSetId,
    scopes: AztecAddress[],
  ): Promise<void> {
    // Protocol contracts don't have private state to sync
    if (isProtocolContract(contractAddress)) {
      return;
    }
    // This runs in parallel with per-scope sync (which also writes to the note store). That's safe because
    // the note store handles concurrent operations.
    const noteService = new NoteService(
      this.noteStore,
      this.aztecNode,
      anchorBlockHeader,
      contractAddress,
      scopes,
      changeSetId,
    );
    await noteService.syncNoteNullifiers();
  }

  #speculationForChangeSet(changeSetId: ChangeSetId): ChangeSetSpeculation {
    let speculation = this.speculationByChangeSet.get(changeSetId);
    if (!speculation) {
      speculation = { speculated: new Set(), syncs: [] };
      this.speculationByChangeSet.set(changeSetId, speculation);
    }
    return speculation;
  }

  /** Collects all relevant scope promises (including in-flight ones from concurrent calls) and awaits them. */
  async #awaitSync(contractAddress: AztecAddress, scopes: AztecAddress[]): Promise<void> {
    const promises = compactArray(
      scopes.map(scope => this.syncedContracts.get(toKey(contractAddress, scope))?.promise),
    );
    await allToCompletion(promises);
  }
}

/** A request to synchronize a contract's private state. */
type ContractSyncRequest = {
  /** The contract to sync. */
  contract: AztecAddress;
  /**
   * The function that will be invoked after the sync, or null when nothing will be invoked (e.g. reading
   * notes/events directly).
   */
  functionToInvokeAfterSync: FunctionSelector | null;
  /** Executes a utility function call under the given scopes. Syncs run each contract's sync_state through it. */
  utilityExecutor: (call: FunctionCall, scopes: AztecAddress[]) => Promise<any>;
  /** The anchor block to sync at. */
  anchorBlockHeader: BlockHeader;
  /** The change set requesting the sync. */
  changeSetId: ChangeSetId;
  /** Access scopes to pass through to the utility executor (affects whose account's private state is discovered). */
  scopes: AztecAddress[];
  /**
   * The function whose execution triggered this sync request, or undefined when the request is a change set's top-level
   * use (an entry call or a direct read) rather than a nested call.
   */
  triggeredBy: ContractFunction | undefined;
};

/** A change set's speculation state. */
type ChangeSetSpeculation = {
  /** Functions prediction already ran for, so the recursion stops on cycles in the predicted graph. */
  speculated: Set<CallKey>;
  /** Every sync fired by prediction, awaited by {@link settle} before the change set commits or discards. */
  syncs: Promise<void>[];
};

/** Key of a contract's sync cache entry for a single scope: `contractAddress:scopeAddress`. */
type SyncKey = `0x${string}:0x${string}`;

function toKey(contract: AztecAddress, scope: AztecAddress): SyncKey {
  return `${contract.toString()}:${scope.toString()}`;
}

/** Runs fn while holding a slot in the given semaphore, bounding concurrent scope syncs within a single call. */
async function runBounded<T>(syncSlot: Semaphore, fn: () => Promise<T>): Promise<T> {
  await syncSlot.acquire();
  try {
    return await fn();
  } finally {
    syncSlot.release();
  }
}
