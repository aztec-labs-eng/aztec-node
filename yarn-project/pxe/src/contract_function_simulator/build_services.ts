import { EventService } from '../events/event_service.js';
import { KeyService } from '../keys/key_service.js';
import { LogService } from '../logs/log_service.js';
import { NoteService } from '../notes/note_service.js';
import { CapsuleService } from '../storage/capsule_store/capsule_service.js';
import { FactService } from '../storage/fact_store/index.js';
import type { ContractFunctionSimulatorArgs, ContractSimulatorRunOpts } from './contract_function_simulator.js';

/**
 * Builds the services that both private and utility oracles access the stores through during a single run. They are
 * limited to `scopes`, anchored at `anchorBlockHeader`, and stage their writes in `changeSetId`, so each run needs its
 * own.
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
  Pick<ContractSimulatorRunOpts, 'anchorBlockHeader' | 'scopes' | 'changeSetId'>) {
  const keyService = new KeyService(keyStore, addressStore, scopes);
  return {
    keyService,
    noteService: new NoteService(noteStore, aztecNode, anchorBlockHeader, scopes, changeSetId),
    capsuleService: new CapsuleService(capsuleStore, scopes, changeSetId),
    factService: new FactService(factStore, l2TipsStore, scopes, changeSetId),
    logService: new LogService(
      aztecNode,
      anchorBlockHeader,
      l2TipsStore,
      keyService,
      recipientTaggingStore,
      caches.siloedTags,
      messagingSecretSourcesStore,
      scopes,
      changeSetId,
    ),
    eventService: new EventService(anchorBlockHeader, privateEventStore, scopes, changeSetId),
  };
}
