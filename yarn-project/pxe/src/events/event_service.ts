import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { createLogger } from '@aztec-labs/foundation/log';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { InBlock } from '@aztec-labs/stdlib/block';
import { computePrivateEventCommitment, siloNullifier } from '@aztec-labs/stdlib/hash';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import type { EventValidationRequest } from '../contract_function_simulator/noir-structs/event_validation_request.js';
import { assertAllowedScope } from '../storage/allowed_scopes.js';
import { assertOwnContract } from '../storage/assert_own_contract.js';
import { PrivateEventStore } from '../storage/private_event_store/private_event_store.js';
import type { ChangeSetId } from '../storage/staged_write_coordinator.js';

/** Wraps a PrivateEventStore, only storing events of `contractAddress`, each under one of `scopes`. */
export class EventService {
  constructor(
    private readonly anchorBlockHeader: BlockHeader,
    private readonly privateEventStore: PrivateEventStore,
    private readonly contractAddress: AztecAddress,
    private readonly scopes: AztecAddress[],
    private readonly changeSetId: ChangeSetId,
    private readonly log = createLogger('pxe:event_service'),
  ) {}

  /**
   * Validates and stores a batch of private events against the pre-fetched onchain context of their txs.
   *
   * @param requests - The events to validate and store. Must all be events of the contract.
   * @param scope - The scope under which the events are being stored. Must be one of the service's scopes.
   * @param validationTxData - The onchain context of each request's tx, keyed by `TxHash.toString()`. Must contain
   * entries for every request's txHash; missing entries are treated as a node bug and cause an error.
   */
  public async validateAndStoreEvents(
    requests: EventValidationRequest[],
    scope: AztecAddress,
    validationTxData: ReadonlyMap<string, EventValidationTxData>,
  ): Promise<void> {
    // Storing an event for an account that is not in scope is not unsafe, as we only store events whose content we've
    // validated. We currently have no use case for it however, and so we forbid this to err on the side of safety: only
    // the stores of accounts in scope can be accessed during a run.
    assertAllowedScope(scope, this.scopes);

    // This is not technically needed for safety, as an event's commitment binds its whole content in a format the PXE
    // knows, so any contract could submit it. We don't currently have a use case for submitting the events of another
    // contract though, so we forbid it for consistency: no contract can store data for another one.
    for (const { contractAddress } of requests) {
      assertOwnContract(contractAddress, this.contractAddress);
    }

    if (requests.length === 0) {
      return;
    }

    const anchorBlockNumber = this.anchorBlockHeader.getBlockNumber();

    await allToCompletion(
      requests.map(req => this.#validateAndStoreEvent(req, scope, validationTxData, anchorBlockNumber)),
    );
  }

  async #validateAndStoreEvent(
    request: EventValidationRequest,
    scope: AztecAddress,
    validationTxData: ReadonlyMap<string, EventValidationTxData>,
    anchorBlockNumber: number,
  ): Promise<void> {
    const {
      contractAddress,
      eventTypeId: selector,
      randomness,
      serializedEvent: content,
      eventCommitment,
      txHash,
    } = request;

    // Unlike a note hash, whose derivation only the note's contract knows, an event commitment derives from the
    // event's content in a format the PXE knows. We therefore check the content ourselves instead of trusting the
    // request, which could otherwise bind arbitrary content to a legitimate tx nullifier and have the PXE show
    // arbitrary events.
    const recomputedCommitment = await computePrivateEventCommitment(randomness, selector.toField(), content);
    if (!recomputedCommitment.equals(eventCommitment)) {
      this.log.warn(
        `Skipping event whose content does not hash to the provided commitment. contract=${contractAddress}, selector=${selector}, eventCommitment=${eventCommitment}, txHash=${txHash}, recomputedCommitment=${recomputedCommitment}`,
      );
      return;
    }

    // While using 'latest' block number would be fine for private events since they cannot be accessed from Aztec.nr
    // (and thus we're less concerned about being ahead of the synced block), we use the synced block number to
    // maintain consistent behavior in the PXE. Additionally, events should never be ahead of the synced block here
    // since `fetchTaggedLogs` only processes logs up to the synced block.
    const siloedEventCommitment = await siloNullifier(contractAddress, eventCommitment);

    const txData = validationTxData.get(txHash.toString());
    if (!txData) {
      // We error out instead of just logging a warning and skipping the event because this would indicate a bug. This
      // is because the node has already served info about this tx either when obtaining the log (LogResult carries
      // the tx info) or when getting metadata for the offchain message (before the message got passed to `process_log`).
      throw new Error(`Could not find tx effect for tx hash ${txHash} when processing an event.`);
    }

    if (txData.l2BlockNumber > anchorBlockNumber) {
      // We should never process a message from a tx past the anchor block. If we got here, a preprocessing step made
      // a mistake.
      throw new Error(
        `Obtained a newer tx effect for ${txHash} for an event validation request than the anchor block ${anchorBlockNumber}. This is a bug as smart contracts should not issue event validation requests for events from blocks newer than the anchor block.`,
      );
    }

    // Find the index of the event commitment in the nullifiers array to determine event ordering within the tx
    const eventIndexInTx = txData.nullifiers.findIndex(n => n.equals(siloedEventCommitment));
    if (eventIndexInTx === -1) {
      // Unlike in NoteService, this might not be a bug since the commitment hasn't been verified yet in the message
      // processing pipeline. A malformed or malicious message could trigger this condition. Because of this we don't
      // error out and we just show a warning.
      this.log.warn(
        `Skipping event whose commitment is not present in its tx. siloedEventCommitment=${siloedEventCommitment}, contract=${contractAddress}, selector=${selector}, eventCommitment=${eventCommitment}, txHash=${txHash}`,
      );
      return;
    }

    return this.privateEventStore.storePrivateEventLog(
      selector,
      randomness,
      content,
      siloedEventCommitment,
      {
        contractAddress,
        scope,
        txHash,
        l2BlockNumber: txData.l2BlockNumber,
        l2BlockHash: txData.l2BlockHash,
        txIndexInBlock: txData.txIndexInBlock,
        eventIndexInTx,
      },
      this.changeSetId,
    );
  }
}

/** The onchain context of the tx an event validation request points at: where it was mined and its nullifiers. */
export type EventValidationTxData = InBlock & {
  nullifiers: Fr[];
  txIndexInBlock: number;
};
