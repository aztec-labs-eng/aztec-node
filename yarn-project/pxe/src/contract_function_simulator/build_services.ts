import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { EventService } from '../events/event_service.js';
import { KeyService } from '../keys/key_service.js';
import { LogService } from '../logs/log_service.js';
import { NoteService } from '../notes/note_service.js';
import { CapsuleService } from '../storage/capsule_store/capsule_service.js';
import { FactService } from '../storage/fact_store/index.js';
import type { ContractFunctionSimulatorArgs, ContractSimulatorRunOpts } from './contract_function_simulator.js';

/**
 * Builds the services that both private and utility oracles access the stores through during a single call frame. They
 * are limited to the data of `contractAddress` and to `scopes`, anchored at `anchorBlockHeader`, and stage their writes
 * in `changeSetId`, so each call frame needs its own.
 */
export function buildServices({
  noteStore,
  capsuleStore,
  factStore,
  privateEventStore,
  recipientTaggingStore,
  messagingSecretSourcesStore,
  addressStore,
  keyStore,
  l2TipsStore,
  caches,
  aztecNode,
  contractAddress,
  anchorBlockHeader,
  scopes,
  changeSetId,
}: Pick<
  ContractFunctionSimulatorArgs,
  | 'noteStore'
  | 'capsuleStore'
  | 'factStore'
  | 'privateEventStore'
  | 'recipientTaggingStore'
  | 'messagingSecretSourcesStore'
  | 'addressStore'
  | 'keyStore'
  | 'l2TipsStore'
  | 'caches'
  | 'aztecNode'
> &
  Pick<ContractSimulatorRunOpts, 'anchorBlockHeader' | 'scopes' | 'changeSetId'> & { contractAddress: AztecAddress }) {
  const keyService = new KeyService(keyStore, addressStore, contractAddress, scopes);
  return {
    keyService,
    noteService: new NoteService(noteStore, aztecNode, anchorBlockHeader, contractAddress, scopes, changeSetId),
    capsuleService: new CapsuleService(capsuleStore, contractAddress, scopes, changeSetId),
    factService: new FactService(factStore, l2TipsStore, contractAddress, scopes, changeSetId),
    logService: new LogService(
      aztecNode,
      anchorBlockHeader,
      l2TipsStore,
      keyService,
      recipientTaggingStore,
      caches.siloedTags,
      messagingSecretSourcesStore,
      contractAddress,
      scopes,
      changeSetId,
    ),
    eventService: new EventService(anchorBlockHeader, privateEventStore, contractAddress, scopes, changeSetId),
  };
}
