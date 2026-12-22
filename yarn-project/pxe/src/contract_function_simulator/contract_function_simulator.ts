import { CircuitKind } from '@aztec-foundation/bb.js';

import {
  AVM_EMITNOTEHASH_BASE_L2_GAS,
  AVM_EMITNULLIFIER_BASE_L2_GAS,
  AVM_SENDL2TOL1MSG_BASE_L2_GAS,
  DA_GAS_PER_FIELD,
  DEFAULT_UPDATE_DELAY,
  FIXED_AVM_STARTUP_L2_GAS,
  L2_GAS_PER_CONTRACT_CLASS_LOG,
  L2_GAS_PER_L2_TO_L1_MSG,
  L2_GAS_PER_NOTE_HASH,
  L2_GAS_PER_NULLIFIER,
  L2_GAS_PER_PRIVATE_LOG,
  MAX_CONTRACT_CLASS_LOGS_PER_TX,
  MAX_ENQUEUED_CALLS_PER_TX,
  MAX_L2_TO_L1_MSGS_PER_TX,
  MAX_NOTE_HASHES_PER_TX,
  MAX_NOTE_HASH_READ_REQUESTS_PER_TX,
  MAX_NULLIFIERS_PER_TX,
  MAX_NULLIFIER_READ_REQUESTS_PER_TX,
  MAX_PRIVATE_LOGS_PER_TX,
  MAX_TX_LIFETIME,
  PRIVATE_TX_L2_GAS_OVERHEAD,
  PUBLIC_DATA_WRITE_LENGTH,
  PUBLIC_TX_L2_GAS_OVERHEAD,
  TX_DA_GAS_OVERHEAD,
} from '@aztec-labs/constants';
import { minBigint } from '@aztec-labs/foundation/bigint';
import { arrayNonEmptyLength, padArrayEnd } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { allToCompletion } from '@aztec-labs/foundation/promise';
import { Timer } from '@aztec-labs/foundation/timer';
import type { KeyStore } from '@aztec-labs/key-store';
import { getVKTreeRoot } from '@aztec-labs/noir-protocol-circuits-types/vk-tree';
import { protocolContractsHash } from '@aztec-labs/protocol-contracts';
import {
  type CircuitSimulator,
  ExecutionError,
  createSimulationError,
  extractCallStack,
  resolveAssertionMessageFromError,
  toACVMWitness,
  witnessMapToFields,
} from '@aztec-labs/simulator/client';
import type { FunctionCall } from '@aztec-labs/stdlib/abi';
import { FunctionSelector, FunctionType } from '@aztec-labs/stdlib/abi';
import type { AuthWitness } from '@aztec-labs/stdlib/auth-witness';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { BlockParameter, L2TipsProvider } from '@aztec-labs/stdlib/block';
import { Gas } from '@aztec-labs/stdlib/gas';
import {
  computeNoteHashNonce,
  computeSiloedPrivateLogFirstField,
  computeUniqueNoteHash,
  siloNoteHash,
  siloNullifier,
} from '@aztec-labs/stdlib/hash';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import {
  ClaimedLengthArray,
  PartialPrivateTailPublicInputsForPublic,
  PartialPrivateTailPublicInputsForRollup,
  type PrivateExecutionStep,
  type PrivateKernelExecutionProofOutput,
  PrivateKernelTailCircuitPublicInputs,
  PrivateLogData,
  PrivateToPublicAccumulatedData,
  PrivateToRollupAccumulatedData,
  PublicCallRequest,
  ReadRequestActionEnum,
  ScopedLogHash,
  ScopedNoteHash,
  ScopedNullifier,
  ScopedReadRequest,
  buildTransientDataHints,
  getNoteHashReadRequestResetActions,
  getNullifierReadRequestResetActions,
} from '@aztec-labs/stdlib/kernel';
import { PrivateLog } from '@aztec-labs/stdlib/logs';
import { ScopedL2ToL1Message } from '@aztec-labs/stdlib/messaging';
import { ChonkProof } from '@aztec-labs/stdlib/proofs';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import {
  BlockHeader,
  CallContext,
  type ContractOverrides,
  HashedValues,
  type OffchainEffect,
  PrivateExecutionResult,
  TxConstantData,
  TxExecutionRequest,
  collectNested,
  collectNoteHashNullifierCounterMap,
  getFinalMinRevertibleSideEffectCounter,
} from '@aztec-labs/stdlib/tx';

import type { ContractClassService } from '../contract/contract_class_service.js';
import type { ContractSyncService } from '../contract/contract_sync_service.js';
import { EventService } from '../events/event_service.js';
import type { ExecutionHooks, ResolveExpirationAndPadding, TxSideEffectCounts } from '../hooks/index.js';
import { LogService } from '../logs/log_service.js';
import type { TxResolverService } from '../messages/tx_resolver_service.js';
import { NoteService } from '../notes/note_service.js';
import { applyExpirationAndPaddingHook, makePadding } from '../private_kernel/hints/expiration_and_padding.js';
import {
  getUpdatedClassIdHints,
  getUpdatedClassIdHintsOfCalledContracts,
} from '../private_kernel/private_kernel_inputs_provider.js';
import type { PxeCaches } from '../pxe_caches.js';
import type { AddressStore } from '../storage/address_store/address_store.js';
import { CapsuleService } from '../storage/capsule_store/capsule_service.js';
import type { CapsuleStore } from '../storage/capsule_store/capsule_store.js';
import type { ContractStore } from '../storage/contract_store/contract_store.js';
import { FactService } from '../storage/fact_store/index.js';
import type { FactStore } from '../storage/fact_store/index.js';
import type { NoteStore } from '../storage/note_store/note_store.js';
import type { PrivateEventStore } from '../storage/private_event_store/private_event_store.js';
import type { ChangeSetId } from '../storage/staged_write_coordinator.js';
import type { MessagingSecretSourcesStore } from '../storage/tagging_store/messaging_secret_sources_store.js';
import type { RecipientTaggingStore } from '../storage/tagging_store/recipient_tagging_store.js';
import type { SenderTaggingStore } from '../storage/tagging_store/sender_tagging_store.js';
import { AnchoredContractData } from './anchored_contract_data.js';
import { EphemeralArrayService } from './ephemeral_array_service.js';
import {
  extractEphemeralArrayContents,
  getParameterTypes,
  getReturnTypes,
  storeEphemeralArrayContents,
} from './ephemeral_array_values.js';
import { ExecutionNoteCache } from './execution_note_cache.js';
import { ExecutionTaggingIndexCache } from './execution_tagging_index_cache.js';
import { HashedValuesCache } from './hashed_values_cache.js';
import { buildACIRCallback } from './oracle/acir_callback.js';
import { executePrivateFunction } from './oracle/private_execution.js';
import { PrivateExecutionOracle } from './oracle/private_execution_oracle.js';
import { UtilityExecutionOracle } from './oracle/utility_execution_oracle.js';
import { TransientArrayService } from './transient_array_service.js';

/** Options for ContractFunctionSimulator.run. */
export type ContractSimulatorRunOpts = {
  /** The address calling the function. Can be replaced to simulate a call from another contract or account. */
  msgSender?: AztecAddress;
  /** The block header to use as base state for this run. */
  anchorBlockHeader: BlockHeader;
  /** The address used as a tagging sender when emitting private logs. */
  senderForTags?: AztecAddress;
  /** The accounts whose notes we can access in this call. */
  scopes: AztecAddress[];
  /** The change set ID for staged writes. */
  changeSetId: ChangeSetId;
};

/** Args for ContractFunctionSimulator constructor. */
export type ContractFunctionSimulatorArgs = {
  contractStore: ContractStore;
  contractClassService: ContractClassService;
  /** Per-simulation contract overrides. */
  overrides?: ContractOverrides;
  noteStore: NoteStore;
  keyStore: KeyStore;
  addressStore: AddressStore;
  aztecNode: AztecNode;
  l2TipsStore: L2TipsProvider;
  senderTaggingStore: SenderTaggingStore;
  recipientTaggingStore: RecipientTaggingStore;
  messagingSecretSourcesStore: MessagingSecretSourcesStore;
  caches: PxeCaches;
  capsuleStore: CapsuleStore;
  factStore: FactStore;
  privateEventStore: PrivateEventStore;
  simulator: CircuitSimulator;
  contractSyncService: ContractSyncService;
  txResolver: TxResolverService;
  hooks?: ExecutionHooks;
};

/**
 * The contract function simulator.
 */
export class ContractFunctionSimulator {
  private readonly log: Logger;
  private readonly contractStore: ContractStore;
  private readonly contractClassService: ContractClassService;
  private readonly overrides: ContractOverrides | undefined;
  private readonly noteStore: NoteStore;
  private readonly keyStore: KeyStore;
  private readonly addressStore: AddressStore;
  private readonly aztecNode: AztecNode;
  private readonly l2TipsStore: L2TipsProvider;
  private readonly senderTaggingStore: SenderTaggingStore;
  private readonly recipientTaggingStore: RecipientTaggingStore;
  private readonly messagingSecretSourcesStore: MessagingSecretSourcesStore;
  private readonly caches: PxeCaches;
  private readonly capsuleStore: CapsuleStore;
  private readonly factStore: FactStore;
  private readonly privateEventStore: PrivateEventStore;
  private readonly simulator: CircuitSimulator;
  private readonly contractSyncService: ContractSyncService;
  private readonly txResolver: TxResolverService;
  private readonly hooks: ExecutionHooks | undefined;

  constructor(args: ContractFunctionSimulatorArgs) {
    this.contractStore = args.contractStore;
    this.contractClassService = args.contractClassService;
    this.overrides = args.overrides;
    this.noteStore = args.noteStore;
    this.keyStore = args.keyStore;
    this.addressStore = args.addressStore;
    this.aztecNode = args.aztecNode;
    this.l2TipsStore = args.l2TipsStore;
    this.senderTaggingStore = args.senderTaggingStore;
    this.recipientTaggingStore = args.recipientTaggingStore;
    this.messagingSecretSourcesStore = args.messagingSecretSourcesStore;
    this.caches = args.caches;
    this.capsuleStore = args.capsuleStore;
    this.factStore = args.factStore;
    this.privateEventStore = args.privateEventStore;
    this.simulator = args.simulator;
    this.contractSyncService = args.contractSyncService;
    this.txResolver = args.txResolver;
    this.hooks = args.hooks;
    this.log = createLogger('simulator');
  }

  /**
   * Runs a private function.
   * @param request - The transaction request.
   */
  public async run(
    request: TxExecutionRequest,
    {
      msgSender = AztecAddress.NULL_MSG_SENDER,
      anchorBlockHeader,
      senderForTags,
      scopes,
      changeSetId,
    }: ContractSimulatorRunOpts,
  ): Promise<PrivateExecutionResult> {
    const simulatorSetupTimer = new Timer();

    const contractAddress = request.origin;

    const anchoredContractData = new AnchoredContractData(
      this.contractStore,
      this.contractClassService,
      anchorBlockHeader,
      this.overrides,
    );

    const entryPointArtifact = await anchoredContractData.getFunctionArtifactWithDebugMetadata(
      contractAddress,
      request.functionSelector,
    );
    if (!entryPointArtifact) {
      throw new Error(
        `Cannot run function ${request.functionSelector} on ${contractAddress}: the contract is not registered. ` +
          `Register it via wallet.registerContract(...).`,
      );
    }

    if (entryPointArtifact.functionType !== FunctionType.PRIVATE) {
      throw new Error(`Cannot run ${entryPointArtifact.functionType} function as private`);
    }

    // reserve the first side effect for the tx hash (inserted by the private kernel)
    const startSideEffectCounter = 2;

    const callContext = new CallContext(
      msgSender,
      contractAddress,
      await FunctionSelector.fromNameAndParameters(entryPointArtifact.name, entryPointArtifact.parameters),
      entryPointArtifact.isStatic,
    );

    if (request.salt.isZero()) {
      // Zero is what an unset field looks like. The kernel accepts it, so a wallet that never set the salt would see
      // its first transaction succeed and every later one from this origin rejected as a duplicate nullifier.
      this.log.warn(
        'Tx request salt is zero. The salt is the transaction nonce: draw it fresh per transaction, or every other ' +
          `transaction from ${request.origin} with a zero salt will collide with this one on the protocol nullifier.`,
      );
    }
    const protocolNullifier = await request.toTxRequest().computeProtocolNullifier();
    const noteCache = new ExecutionNoteCache(protocolNullifier);
    const taggingIndexCache = new ExecutionTaggingIndexCache();

    // One shared transient store for the whole execution tree rooted at this transaction. Threaded into every child
    // private oracle and inherited by nested utility frames, so that frames of the same contract see each other's
    // transient arrays, then discarded when run() returns.
    const transientArrayService = new TransientArrayService();

    const privateExecutionOracle = new PrivateExecutionOracle({
      argsHash: request.firstCallArgsHash,
      txContext: request.txContext,
      protocolNullifier,
      callContext,
      anchorBlockHeader,
      utilityExecutor: async (call, execScopes) => {
        await this.runUtility(call, [], anchorBlockHeader, execScopes, changeSetId);
      },
      authWitnesses: request.authWitnesses,
      capsules: request.capsules,
      executionCache: HashedValuesCache.create(request.argsOfCalls),
      noteCache,
      taggingIndexCache,
      anchoredContractData,
      keyStore: this.keyStore,
      addressStore: this.addressStore,
      aztecNode: this.aztecNode,
      senderTaggingStore: this.senderTaggingStore,
      caches: this.caches,
      ...this.#buildServices(anchorBlockHeader, scopes, changeSetId),
      txResolver: this.txResolver,
      contractSyncService: this.contractSyncService,
      changeSetId,
      totalPublicCalldataCount: 0,
      sideEffectCounter: startSideEffectCounter,
      scopes,
      senderForTags,
      simulator: this.simulator,
      l2TipsStore: this.l2TipsStore,
      hooks: this.hooks,
      transientArrayService,
      ephemeralArrayService: new EphemeralArrayService(),
    });

    const setupTime = simulatorSetupTimer.ms();

    try {
      // Note: any nested private function calls are made recursively within this
      // function call. So this execution result is the result of executing _all_
      // private functions of this tx (the results of those executions are contained
      // within executionResult.nestedExecutionResults).
      const executionResult = await executePrivateFunction(
        this.simulator,
        privateExecutionOracle,
        entryPointArtifact,
        contractAddress,
        request.functionSelector,
      );
      const simulatorTeardownTimer = new Timer();

      const firstNullifierHint = noteCache.getNonceGenerator();

      const publicCallRequests = collectNested([executionResult], r =>
        r.publicInputs.publicCallRequests
          .getActiveItems()
          .map(r => r.inner)
          .concat(r.publicInputs.publicTeardownCallRequest.isEmpty() ? [] : [r.publicInputs.publicTeardownCallRequest]),
      );
      const publicFunctionsCalldata = await allToCompletion(
        publicCallRequests.map(async r => {
          const calldata = await privateExecutionOracle.getHashPreimage(r.calldataHash);
          return new HashedValues(calldata, r.calldataHash);
        }),
      );

      const teardownTime = simulatorTeardownTimer.ms();

      // Add simulator overhead to topmost call in the stack
      if (executionResult.profileResult) {
        executionResult.profileResult.timings.witgen += setupTime + teardownTime;
      }

      // Not to be confused with a PrivateCallExecutionResult. This is a superset
      // of the PrivateCallExecutionResult, containing also firstNullifierHint
      // and publicFunctionsCalldata.
      return new PrivateExecutionResult(executionResult, firstNullifierHint, publicFunctionsCalldata);
    } catch (err) {
      throw createSimulationError(err instanceof Error ? err : new Error('Unknown error during private execution'));
    }
  }

  /**
   * Runs a utility function.
   * @param call - The function call to execute.
   * @returns A return value of the utility function in a form as returned by the simulator (Noir fields)
   */
  public async runUtility(
    call: FunctionCall,
    authwits: AuthWitness[],
    anchorBlockHeader: BlockHeader,
    scopes: AztecAddress[],
    changeSetId: ChangeSetId,
  ): Promise<{ result: Fr[]; offchainEffects: OffchainEffect[] }> {
    const anchoredContractData = new AnchoredContractData(
      this.contractStore,
      this.contractClassService,
      anchorBlockHeader,
      this.overrides,
    );

    const entryPointArtifact = await anchoredContractData.getFunctionArtifactWithDebugMetadata(call.to, call.selector);
    if (!entryPointArtifact) {
      throw new Error(
        `Cannot run function ${call.selector} on ${call.to}: the contract is not registered. ` +
          `Register it via wallet.registerContract(...).`,
      );
    }

    if (entryPointArtifact.functionType !== FunctionType.UTILITY) {
      throw new Error(`Cannot run ${entryPointArtifact.functionType} function as utility`);
    }

    const utilityExecutor = async (syncCall: FunctionCall, execScopes: AztecAddress[]) => {
      await this.runUtility(syncCall, [], anchorBlockHeader, execScopes, changeSetId);
    };

    const ephemeralArrayService = new EphemeralArrayService();
    const oracle = new UtilityExecutionOracle({
      callContext: CallContext.from({
        msgSender: AztecAddress.NULL_MSG_SENDER,
        contractAddress: call.to,
        functionSelector: call.selector,
        isStaticCall: true,
      }),
      authWitnesses: authwits,
      capsules: [],
      anchorBlockHeader,
      anchoredContractData,
      keyStore: this.keyStore,
      addressStore: this.addressStore,
      aztecNode: this.aztecNode,
      ...this.#buildServices(anchorBlockHeader, scopes, changeSetId),
      txResolver: this.txResolver,
      contractSyncService: this.contractSyncService,
      changeSetId,
      noteCache: undefined,
      scopes,
      simulator: this.simulator,
      hooks: this.hooks,
      utilityExecutor,
      // Execution-tree root (top-level utility run or contract sync): own store; nested frames inherit it.
      transientArrayService: new TransientArrayService(),
      ephemeralArrayService,
    });

    try {
      this.log.verbose(`Executing utility function ${entryPointArtifact.name}`, {
        contract: call.to,
        selector: call.selector,
      });

      const args = storeEphemeralArrayContents(getParameterTypes(entryPointArtifact), call.args, ephemeralArrayService);
      const initialWitness = toACVMWitness(0, args);
      const acirExecutionResult = await this.simulator
        .executeUserCircuit(initialWitness, entryPointArtifact, buildACIRCallback(oracle, { contractAddress: call.to }))
        .catch((err: Error) => {
          err.message = resolveAssertionMessageFromError(err, entryPointArtifact);
          throw new ExecutionError(
            err.message,
            {
              contractAddress: call.to,
              functionSelector: call.selector,
            },
            extractCallStack(err, entryPointArtifact.debug),
            { cause: err },
          );
        });

      this.log.verbose(`Utility execution for ${call.to}.${call.selector} completed`);
      return {
        result: extractEphemeralArrayContents(
          getReturnTypes(entryPointArtifact),
          witnessMapToFields(acirExecutionResult.returnWitness),
          ephemeralArrayService,
        ),
        offchainEffects: oracle.getOffchainEffects(),
      };
    } catch (err) {
      throw createSimulationError(err instanceof Error ? err : new Error('Unknown error during private execution'));
    }
  }

  /**
   * The services that an oracle accesses the stores through during a single run. They are limited to `scopes`, anchored
   * at `anchorBlockHeader`, and stage their writes in `changeSetId`, so each run needs its own.
   */
  #buildServices(anchorBlockHeader: BlockHeader, scopes: AztecAddress[], changeSetId: ChangeSetId) {
    return {
      noteService: new NoteService(this.noteStore, this.aztecNode, anchorBlockHeader, scopes, changeSetId),
      capsuleService: new CapsuleService(this.capsuleStore, scopes, changeSetId),
      factService: new FactService(this.factStore, this.l2TipsStore, scopes, changeSetId),
      logService: new LogService(
        this.aztecNode,
        anchorBlockHeader,
        this.l2TipsStore,
        this.keyStore,
        this.recipientTaggingStore,
        this.caches.siloedTags,
        this.messagingSecretSourcesStore,
        this.addressStore,
        scopes,
        changeSetId,
      ),
      eventService: new EventService(anchorBlockHeader, this.privateEventStore, changeSetId),
    };
  }
}

class OrderedSideEffect<T> {
  sideEffect: T;
  counter: number;

  constructor(sideEffect: T, counter: number) {
    this.sideEffect = sideEffect;
    this.counter = counter;
  }
}

/**
 * Returns the latest expiration timestamp the kernels allow the tx of `privateExecutionResult` to publish: the earliest
 * of the timestamps its calls set and the time horizons of its called contracts' class ids, capped at `MAX_TX_LIFETIME`
 * after the anchor block.
 * @param privateExecutionResult - The result of the private execution.
 * @param node - AztecNode to read the called contracts' class id updates from, at the anchor block.
 */
export async function computeSimulatedMaxExpirationTimestamp(
  privateExecutionResult: PrivateExecutionResult,
  node: AztecNode,
): Promise<bigint> {
  const anchorBlockHeader = privateExecutionResult.entrypoint.publicInputs.anchorBlockHeader;
  const anchorBlockTimestamp = anchorBlockHeader.globalVariables.timestamp;

  // The kernels cap the expiration timestamp at the time horizon of each called contract's class id, so the tx can't
  // be included once a pending upgrade of a contract it ran takes effect.
  const updatedClassIdHints = await getUpdatedClassIdHintsOfCalledContracts(privateExecutionResult, address =>
    getUpdatedClassIdHints(node, anchorBlockHeader, address),
  );
  const classIdHorizons = [...updatedClassIdHints.values()].map(({ updatedClassIdValues }) =>
    updatedClassIdValues.getTimeHorizon(anchorBlockTimestamp, BigInt(DEFAULT_UPDATE_DELAY)),
  );

  // Just like kernels, a call's expiration timestamp only counts if the call sets it.
  const callExpirationTimestamps = collectNested([privateExecutionResult.entrypoint], execution => [
    execution.publicInputs.expirationTimestamp,
  ]).filter(timestamp => timestamp !== 0n);

  return minBigint(anchorBlockTimestamp + BigInt(MAX_TX_LIFETIME), ...classIdHorizons, ...callExpirationTimestamps);
}

/**
 * Generates the final public inputs of the tail kernel circuit, an empty Chonk proof
 * and the execution steps for a `PrivateExecutionResult` as if it had been
 * processed by the private kernel prover. This skips many of the checks performed by the kernels
 * (allowing state overrides) and is much faster, while still generating a valid
 * output that can be sent to the node for public simulation
 * @param privateExecutionResult - The result of the private execution.
 * @param debugFunctionNameGetter - A provider for contract data in order to get function names and debug info.
 * @param node - AztecNode for verifying settled read requests against the note hash and nullifier trees.
 * @param maxExpirationTimestamp - The latest expiration timestamp the tx may publish. For a tx that may be sent, this
 * must come from {@link computeSimulatedMaxExpirationTimestamp}.
 * @param opts.minRevertibleSideEffectCounterOverride - Optional override for the min revertible side effect counter.
 * Used by TXE to simulate account contract behavior (setting the counter before app execution).
 * @param opts.resolveExpirationAndPadding - The wallet's hook choosing the tx's expiry and padding.
 * @returns The simulated proving result.
 */
export async function generateSimulatedProvingResult(
  privateExecutionResult: PrivateExecutionResult,
  debugFunctionNameGetter: (contractAddress: AztecAddress, functionSelector: FunctionSelector) => Promise<string>,
  node: AztecNode,
  maxExpirationTimestamp: bigint,
  opts: {
    minRevertibleSideEffectCounterOverride?: number;
    resolveExpirationAndPadding?: ResolveExpirationAndPadding;
  } = {},
): Promise<PrivateKernelExecutionProofOutput<PrivateKernelTailCircuitPublicInputs>> {
  const taggedPrivateLogs: OrderedSideEffect<PrivateLogData>[] = [];
  const l2ToL1Messages: OrderedSideEffect<ScopedL2ToL1Message>[] = [];
  const contractClassLogsHashes: OrderedSideEffect<ScopedLogHash>[] = [];
  const publicCallRequests: OrderedSideEffect<PublicCallRequest>[] = [];
  const executionSteps: PrivateExecutionStep[] = [];

  // Unsiloed scoped arrays — used for squashing, read request verification,
  // and siloed at the end only for the surviving items
  const scopedNoteHashes: ScopedNoteHash[] = [];
  const scopedNullifiers: ScopedNullifier[] = [];

  // Read requests for verification
  const noteHashReadRequests: ScopedReadRequest[] = [];
  const nullifierReadRequests: ScopedReadRequest[] = [];

  let publicTeardownCallRequest;

  let feePayer = AztecAddress.zero();

  const executions = [privateExecutionResult.entrypoint];

  while (executions.length !== 0) {
    const execution = executions.shift()!;
    executions.unshift(...execution!.nestedExecutionResults);

    const { contractAddress } = execution.publicInputs.callContext;

    if (execution.publicInputs.isFeePayer) {
      if (!feePayer.isZero()) {
        throw new Error('Multiple fee payers found in private execution result');
      }
      feePayer = contractAddress;
    }

    scopedNoteHashes.push(
      ...execution.publicInputs.noteHashes
        .getActiveItems()
        .filter(nh => !nh.isEmpty())
        .map(nh => nh.scope(contractAddress)),
    );
    scopedNullifiers.push(...execution.publicInputs.nullifiers.getActiveItems().map(n => n.scope(contractAddress)));

    taggedPrivateLogs.push(
      ...(await allToCompletion(
        execution.publicInputs.privateLogs.getActiveItems().map(async metadata => {
          metadata.log.fields[0] = await computeSiloedPrivateLogFirstField(contractAddress, metadata.log.fields[0]);
          return new OrderedSideEffect(metadata, metadata.counter);
        }),
      )),
    );

    noteHashReadRequests.push(...execution.publicInputs.noteHashReadRequests.getActiveItems());
    nullifierReadRequests.push(...execution.publicInputs.nullifierReadRequests.getActiveItems());
    l2ToL1Messages.push(
      ...execution.publicInputs.l2ToL1Msgs
        .getActiveItems()
        .map(message => new OrderedSideEffect(message.message.scope(contractAddress), message.counter)),
    );
    contractClassLogsHashes.push(
      ...execution.publicInputs.contractClassLogsHashes
        .getActiveItems()
        .map(
          contractClassLogHash =>
            new OrderedSideEffect(contractClassLogHash.logHash.scope(contractAddress), contractClassLogHash.counter),
        ),
    );
    publicCallRequests.push(
      ...execution.publicInputs.publicCallRequests
        .getActiveItems()
        .map(callRequest => new OrderedSideEffect(callRequest.inner, callRequest.counter)),
    );

    if (publicTeardownCallRequest !== undefined && !execution.publicInputs.publicTeardownCallRequest.isEmpty()) {
      throw new Error('Trying to set multiple teardown requests');
    }

    publicTeardownCallRequest = execution.publicInputs.publicTeardownCallRequest.isEmpty()
      ? publicTeardownCallRequest
      : execution.publicInputs.publicTeardownCallRequest;

    executionSteps.push({
      functionName: await debugFunctionNameGetter(
        execution.publicInputs.callContext.contractAddress,
        execution.publicInputs.callContext.functionSelector,
      ),
      timings: execution.profileResult?.timings ?? { witgen: 0, oracles: {} },
      kind: CircuitKind.App,
      bytecode: execution.acir,
      vk: execution.vk,
      witness: execution.partialWitness,
    });
  }

  const noteHashNullifierCounterMap = collectNoteHashNullifierCounterMap(privateExecutionResult);
  const minRevertibleSideEffectCounter =
    opts.minRevertibleSideEffectCounterOverride ?? getFinalMinRevertibleSideEffectCounter(privateExecutionResult);

  const scopedNoteHashesCLA = new ClaimedLengthArray<ScopedNoteHash, typeof MAX_NOTE_HASHES_PER_TX>(
    padArrayEnd(scopedNoteHashes, ScopedNoteHash.empty(), MAX_NOTE_HASHES_PER_TX),
    scopedNoteHashes.length,
  );
  const scopedNullifiersCLA = new ClaimedLengthArray<ScopedNullifier, typeof MAX_NULLIFIERS_PER_TX>(
    padArrayEnd(scopedNullifiers, ScopedNullifier.empty(), MAX_NULLIFIERS_PER_TX),
    scopedNullifiers.length,
  );

  const { filteredNoteHashes, filteredNullifiers, filteredPrivateLogs } = squashTransientSideEffects(
    taggedPrivateLogs,
    scopedNoteHashesCLA,
    scopedNullifiersCLA,
    noteHashNullifierCounterMap,
    minRevertibleSideEffectCounter,
  );

  await verifyReadRequests(
    node,
    await privateExecutionResult.entrypoint.publicInputs.anchorBlockHeader.toBlockParameter(),
    noteHashReadRequests,
    nullifierReadRequests,
    scopedNoteHashesCLA,
    scopedNullifiersCLA,
  );

  const siloedNoteHashes = await allToCompletion(
    filteredNoteHashes
      .sort((a, b) => a.counter - b.counter)
      .map(async nh => new OrderedSideEffect(await siloNoteHash(nh.contractAddress, nh.value), nh.counter)),
  );
  const siloedNullifiers = await allToCompletion(
    filteredNullifiers
      .sort((a, b) => a.counter - b.counter)
      .map(async n => new OrderedSideEffect(await siloNullifier(n.contractAddress, n.value), n.counter)),
  );

  const constantData = new TxConstantData(
    privateExecutionResult.entrypoint.publicInputs.anchorBlockHeader,
    privateExecutionResult.entrypoint.publicInputs.txContext,
    getVKTreeRoot(),
    protocolContractsHash,
  );

  const hasPublicCalls = privateExecutionResult.publicFunctionCalldata.length !== 0;
  let inputsForRollup;
  let inputsForPublic;
  let gasUsed;

  const sortByCounter = <T>(a: OrderedSideEffect<T>, b: OrderedSideEffect<T>) => a.counter - b.counter;
  const getEffect = <T>(orderedSideEffect: OrderedSideEffect<T>) => orderedSideEffect.sideEffect;

  const isPrivateOnlyTx = privateExecutionResult.publicFunctionCalldata.length === 0;

  const [nonRevertibleNullifiers, revertibleNullifiers] = splitOrderedSideEffects(
    siloedNullifiers,
    minRevertibleSideEffectCounter,
  );
  // The protocol nullifier is the nonce generator and the tx's first nullifier. It is injected by the
  // init kernel (at counter 1, index 0) rather than emitted by any private call, so it is absent from
  // the executed nullifiers above. Mirror the kernel here by prepending it as the first non-revertible
  // nullifier.
  const nonceGenerator = privateExecutionResult.firstNullifier;
  nonRevertibleNullifiers.unshift(nonceGenerator);

  const { expirationTimestampUpperBound, paddedSideEffectAmounts } = await applyExpirationAndPaddingHook(
    opts.resolveExpirationAndPadding,
    {
      anchorBlockTimestamp: privateExecutionResult.entrypoint.publicInputs.anchorBlockHeader.globalVariables.timestamp,
      maxExpirationTimestamp,
      minSideEffects: countSideEffects(
        isPrivateOnlyTx,
        siloedNoteHashes,
        siloedNullifiers,
        filteredPrivateLogs,
        minRevertibleSideEffectCounter,
      ),
    },
  );
  const padding = await makePadding(paddedSideEffectAmounts);

  if (isPrivateOnlyTx) {
    // We must make the note hashes unique by using the
    // nonce generator and their index in the tx.
    const uniqueNoteHashes = await allToCompletion(
      siloedNoteHashes.map(async (orderedSideEffect, i) => {
        const siloedNoteHash = orderedSideEffect.sideEffect;
        const nonce = await computeNoteHashNonce(nonceGenerator, i);
        const uniqueNoteHash = await computeUniqueNoteHash(nonce, siloedNoteHash);
        return uniqueNoteHash;
      }),
    );
    const accumulatedDataForRollup = new PrivateToRollupAccumulatedData(
      padArrayEnd(
        [...uniqueNoteHashes, ...padding.nonRevertible.noteHashes, ...padding.revertible.noteHashes],
        Fr.ZERO,
        MAX_NOTE_HASHES_PER_TX,
      ),
      padArrayEnd(
        [
          ...nonRevertibleNullifiers,
          ...revertibleNullifiers,
          ...padding.nonRevertible.nullifiers,
          ...padding.revertible.nullifiers,
        ],
        Fr.ZERO,
        MAX_NULLIFIERS_PER_TX,
      ),
      padArrayEnd(
        l2ToL1Messages.sort(sortByCounter).map(getEffect),
        ScopedL2ToL1Message.empty(),
        MAX_L2_TO_L1_MSGS_PER_TX,
      ),
      padArrayEnd(
        [
          ...filteredPrivateLogs.sort(sortByCounter).map(getEffect),
          ...padding.nonRevertible.privateLogs,
          ...padding.revertible.privateLogs,
        ],
        PrivateLog.empty(),
        MAX_PRIVATE_LOGS_PER_TX,
      ),
      padArrayEnd(
        contractClassLogsHashes.sort(sortByCounter).map(getEffect),
        ScopedLogHash.empty(),
        MAX_CONTRACT_CLASS_LOGS_PER_TX,
      ),
    );
    gasUsed = meterGasUsed(accumulatedDataForRollup, isPrivateOnlyTx);
    inputsForRollup = new PartialPrivateTailPublicInputsForRollup(accumulatedDataForRollup);
  } else {
    const [nonRevertibleNoteHashes, revertibleNoteHashes] = splitOrderedSideEffects(
      siloedNoteHashes,
      minRevertibleSideEffectCounter,
    );
    const nonRevertibleUniqueNoteHashes = await allToCompletion(
      nonRevertibleNoteHashes.map(async (noteHash, i) => {
        const nonce = await computeNoteHashNonce(nonceGenerator, i);
        return await computeUniqueNoteHash(nonce, noteHash);
      }),
    );
    const [nonRevertibleL2ToL1Messages, revertibleL2ToL1Messages] = splitOrderedSideEffects(
      l2ToL1Messages.sort(sortByCounter),
      minRevertibleSideEffectCounter,
    );
    const [nonRevertibleTaggedPrivateLogs, revertibleTaggedPrivateLogs] = splitOrderedSideEffects(
      filteredPrivateLogs,
      minRevertibleSideEffectCounter,
    );
    const [nonRevertibleContractClassLogHashes, revertibleContractClassLogHashes] = splitOrderedSideEffects(
      contractClassLogsHashes.sort(sortByCounter),
      minRevertibleSideEffectCounter,
    );
    const [nonRevertiblePublicCallRequests, revertiblePublicCallRequests] = splitOrderedSideEffects(
      publicCallRequests.sort(sortByCounter),
      minRevertibleSideEffectCounter,
    );

    const nonRevertibleData = new PrivateToPublicAccumulatedData(
      padArrayEnd(
        nonRevertibleUniqueNoteHashes.concat(padding.nonRevertible.noteHashes),
        Fr.ZERO,
        MAX_NOTE_HASHES_PER_TX,
      ),
      padArrayEnd(nonRevertibleNullifiers.concat(padding.nonRevertible.nullifiers), Fr.ZERO, MAX_NULLIFIERS_PER_TX),
      padArrayEnd(nonRevertibleL2ToL1Messages, ScopedL2ToL1Message.empty(), MAX_L2_TO_L1_MSGS_PER_TX),
      padArrayEnd(
        nonRevertibleTaggedPrivateLogs.concat(padding.nonRevertible.privateLogs),
        PrivateLog.empty(),
        MAX_PRIVATE_LOGS_PER_TX,
      ),
      padArrayEnd(nonRevertibleContractClassLogHashes, ScopedLogHash.empty(), MAX_CONTRACT_CLASS_LOGS_PER_TX),
      padArrayEnd(nonRevertiblePublicCallRequests, PublicCallRequest.empty(), MAX_ENQUEUED_CALLS_PER_TX),
    );

    const revertibleData = new PrivateToPublicAccumulatedData(
      padArrayEnd(revertibleNoteHashes.concat(padding.revertible.noteHashes), Fr.ZERO, MAX_NOTE_HASHES_PER_TX),
      padArrayEnd(revertibleNullifiers.concat(padding.revertible.nullifiers), Fr.ZERO, MAX_NULLIFIERS_PER_TX),
      padArrayEnd(revertibleL2ToL1Messages, ScopedL2ToL1Message.empty(), MAX_L2_TO_L1_MSGS_PER_TX),
      padArrayEnd(
        revertibleTaggedPrivateLogs.concat(padding.revertible.privateLogs),
        PrivateLog.empty(),
        MAX_PRIVATE_LOGS_PER_TX,
      ),
      padArrayEnd(revertibleContractClassLogHashes, ScopedLogHash.empty(), MAX_CONTRACT_CLASS_LOGS_PER_TX),
      padArrayEnd(revertiblePublicCallRequests, PublicCallRequest.empty(), MAX_ENQUEUED_CALLS_PER_TX),
    );
    gasUsed = meterGasUsed(revertibleData, isPrivateOnlyTx).add(meterGasUsed(nonRevertibleData, isPrivateOnlyTx));
    if (publicTeardownCallRequest) {
      // The teardown call is dispatched by the AVM like any other enqueued public call, so it consumes the startup
      // gas on top of its gas limits.
      const teardownStartupGas = Gas.from({ daGas: 0, l2Gas: FIXED_AVM_STARTUP_L2_GAS });
      gasUsed = gasUsed
        .add(privateExecutionResult.entrypoint.publicInputs.txContext.gasSettings.teardownGasLimits)
        .add(teardownStartupGas);
    }

    inputsForPublic = new PartialPrivateTailPublicInputsForPublic(
      nonRevertibleData,
      revertibleData,
      publicTeardownCallRequest ?? PublicCallRequest.empty(),
    );
  }

  const publicInputs = new PrivateKernelTailCircuitPublicInputs(
    constantData,
    /*gasUsed=*/ gasUsed.add(
      Gas.from({
        l2Gas: isPrivateOnlyTx ? PRIVATE_TX_L2_GAS_OVERHEAD : PUBLIC_TX_L2_GAS_OVERHEAD,
        daGas: TX_DA_GAS_OVERHEAD,
      }),
    ),
    /*feePayer=*/ feePayer,
    /*expirationTimestamp=*/ expirationTimestampUpperBound,
    hasPublicCalls ? inputsForPublic : undefined,
    !hasPublicCalls ? inputsForRollup : undefined,
  );

  return {
    publicInputs,
    chonkProof: ChonkProof.empty(),
    executionSteps,
  };
}

/**
 * Squashes transient note hashes and nullifiers, mimicking the behavior
 * of the reset kernels. Returns the filtered (surviving) scoped items and private logs.
 */
function squashTransientSideEffects(
  taggedPrivateLogs: OrderedSideEffect<PrivateLogData>[],
  scopedNoteHashesCLA: ClaimedLengthArray<ScopedNoteHash, typeof MAX_NOTE_HASHES_PER_TX>,
  scopedNullifiersCLA: ClaimedLengthArray<ScopedNullifier, typeof MAX_NULLIFIERS_PER_TX>,
  noteHashNullifierCounterMap: Map<number, number>,
  minRevertibleSideEffectCounter: number,
) {
  const { numTransientData, hints: transientDataHints } = buildTransientDataHints(
    scopedNoteHashesCLA,
    scopedNullifiersCLA,
    /*futureNoteHashReads=*/ [],
    /*futureNullifierReads=*/ [],
    /*futureLogs=*/ [],
    noteHashNullifierCounterMap,
    minRevertibleSideEffectCounter,
  );

  const squashedNoteHashCounters = new Set<number>();
  const squashedNullifierCounters = new Set<number>();
  for (let i = 0; i < numTransientData; i++) {
    const hint = transientDataHints[i];
    squashedNoteHashCounters.add(scopedNoteHashesCLA.array[hint.noteHashIndex].counter);
    squashedNullifierCounters.add(scopedNullifiersCLA.array[hint.nullifierIndex].counter);
  }

  return {
    filteredNoteHashes: scopedNoteHashesCLA.getActiveItems().filter(nh => !squashedNoteHashCounters.has(nh.counter)),
    filteredNullifiers: scopedNullifiersCLA.getActiveItems().filter(n => !squashedNullifierCounters.has(n.counter)),
    filteredPrivateLogs: taggedPrivateLogs
      .filter(item => !squashedNoteHashCounters.has(item.sideEffect.noteHashCounter))
      .map(item => new OrderedSideEffect(item.sideEffect.log, item.counter)),
  };
}

/**
 * Verifies settled read requests by checking membership in the note hash and nullifier trees
 * at the tx's anchor block, mimicking the behavior of the kernels
 */
async function verifyReadRequests(
  node: Pick<AztecNode, 'findLeavesIndexes'>,
  anchorBlock: BlockParameter,
  noteHashReadRequests: ScopedReadRequest[],
  nullifierReadRequests: ScopedReadRequest[],
  scopedNoteHashesCLA: ClaimedLengthArray<ScopedNoteHash, typeof MAX_NOTE_HASHES_PER_TX>,
  scopedNullifiersCLA: ClaimedLengthArray<ScopedNullifier, typeof MAX_NULLIFIERS_PER_TX>,
) {
  const noteHashReadRequestsCLA = new ClaimedLengthArray<ScopedReadRequest, typeof MAX_NOTE_HASH_READ_REQUESTS_PER_TX>(
    padArrayEnd(noteHashReadRequests, ScopedReadRequest.empty(), MAX_NOTE_HASH_READ_REQUESTS_PER_TX),
    noteHashReadRequests.length,
  );
  const nullifierReadRequestsCLA = new ClaimedLengthArray<ScopedReadRequest, typeof MAX_NULLIFIER_READ_REQUESTS_PER_TX>(
    padArrayEnd(nullifierReadRequests, ScopedReadRequest.empty(), MAX_NULLIFIER_READ_REQUESTS_PER_TX),
    nullifierReadRequests.length,
  );

  const noteHashResetActions = getNoteHashReadRequestResetActions(noteHashReadRequestsCLA, scopedNoteHashesCLA);
  const nullifierResetActions = getNullifierReadRequestResetActions(nullifierReadRequestsCLA, scopedNullifiersCLA);

  const settledNoteHashReads: { index: number; value: Fr }[] = [];
  for (let i = 0; i < noteHashResetActions.actions.length; i++) {
    if (noteHashResetActions.actions[i] === ReadRequestActionEnum.READ_AS_SETTLED) {
      settledNoteHashReads.push({ index: i, value: noteHashReadRequests[i].value });
    }
  }

  const settledNullifierReads: { index: number; value: Fr }[] = [];
  for (let i = 0; i < nullifierResetActions.actions.length; i++) {
    if (nullifierResetActions.actions[i] === ReadRequestActionEnum.READ_AS_SETTLED) {
      settledNullifierReads.push({ index: i, value: nullifierReadRequests[i].value });
    }
  }

  const [noteHashResults, nullifierResults] = await allToCompletion([
    settledNoteHashReads.length > 0
      ? node.findLeavesIndexes(
          anchorBlock,
          MerkleTreeId.NOTE_HASH_TREE,
          settledNoteHashReads.map(({ value }) => value),
        )
      : [],
    settledNullifierReads.length > 0
      ? node.findLeavesIndexes(
          anchorBlock,
          MerkleTreeId.NULLIFIER_TREE,
          settledNullifierReads.map(({ value }) => value),
        )
      : [],
  ]);

  for (let i = 0; i < settledNoteHashReads.length; i++) {
    if (!noteHashResults[i]) {
      throw new Error(
        `Note hash read request at index ${settledNoteHashReads[i].index} is reading an unknown note hash: ${settledNoteHashReads[i].value}`,
      );
    }
  }

  for (let i = 0; i < settledNullifierReads.length; i++) {
    if (!nullifierResults[i]) {
      throw new Error(
        `Nullifier read request at index ${settledNullifierReads[i].index} is reading an unknown nullifier: ${settledNullifierReads[i].value}`,
      );
    }
  }
}

/**
 * Counts the side effects a simulated tx publishes before padding, split into phases as its final kernel splits them.
 * `nullifiers` excludes the protocol nullifier, which the kernels add as the tx's first non-revertible nullifier.
 */
function countSideEffects(
  isPrivateOnlyTx: boolean,
  noteHashes: OrderedSideEffect<unknown>[],
  nullifiers: OrderedSideEffect<unknown>[],
  privateLogs: OrderedSideEffect<unknown>[],
  minRevertibleSideEffectCounter: number,
): TxSideEffectCounts {
  const numProtocolNullifiers = 1;
  if (isPrivateOnlyTx) {
    return {
      isPrivateOnlyTx,
      noteHashes: noteHashes.length,
      nullifiers: numProtocolNullifiers + nullifiers.length,
      privateLogs: privateLogs.length,
    };
  }

  const countPhases = (effects: OrderedSideEffect<unknown>[]) =>
    splitOrderedSideEffects(effects, minRevertibleSideEffectCounter).map(phase => phase.length);
  const [nonRevertibleNoteHashes, revertibleNoteHashes] = countPhases(noteHashes);
  const [nonRevertibleNullifiers, revertibleNullifiers] = countPhases(nullifiers);
  const [nonRevertiblePrivateLogs, revertiblePrivateLogs] = countPhases(privateLogs);
  return {
    isPrivateOnlyTx,
    nonRevertible: {
      noteHashes: nonRevertibleNoteHashes,
      nullifiers: numProtocolNullifiers + nonRevertibleNullifiers,
      privateLogs: nonRevertiblePrivateLogs,
    },
    revertible: {
      noteHashes: revertibleNoteHashes,
      nullifiers: revertibleNullifiers,
      privateLogs: revertiblePrivateLogs,
    },
  };
}

function splitOrderedSideEffects<T>(effects: OrderedSideEffect<T>[], minRevertibleSideEffectCounter: number) {
  const revertibleSideEffects: T[] = [];
  const nonRevertibleSideEffects: T[] = [];
  effects.forEach(effect => {
    if (minRevertibleSideEffectCounter === 0 || effect.counter < minRevertibleSideEffectCounter) {
      nonRevertibleSideEffects.push(effect.sideEffect);
    } else {
      revertibleSideEffects.push(effect.sideEffect);
    }
  });
  return [nonRevertibleSideEffects, revertibleSideEffects];
}

function meterGasUsed(data: PrivateToRollupAccumulatedData | PrivateToPublicAccumulatedData, isPrivateOnlyTx: boolean) {
  let meteredDAFields = 0;
  let meteredL2Gas = 0;

  const numNoteHashes = arrayNonEmptyLength(data.noteHashes, hash => hash.isEmpty());
  meteredDAFields += numNoteHashes;
  const noteHashBaseGas = isPrivateOnlyTx ? L2_GAS_PER_NOTE_HASH : AVM_EMITNOTEHASH_BASE_L2_GAS;
  meteredL2Gas += numNoteHashes * noteHashBaseGas;

  const numNullifiers = arrayNonEmptyLength(data.nullifiers, nullifier => nullifier.isEmpty());
  meteredDAFields += numNullifiers;
  const nullifierBaseGas = isPrivateOnlyTx ? L2_GAS_PER_NULLIFIER : AVM_EMITNULLIFIER_BASE_L2_GAS;
  meteredL2Gas += numNullifiers * nullifierBaseGas;

  const numL2toL1Messages = arrayNonEmptyLength(data.l2ToL1Msgs, msg => msg.isEmpty());
  meteredDAFields += numL2toL1Messages;
  const l2ToL1MessageBaseGas = isPrivateOnlyTx ? L2_GAS_PER_L2_TO_L1_MSG : AVM_SENDL2TOL1MSG_BASE_L2_GAS;
  meteredL2Gas += numL2toL1Messages * l2ToL1MessageBaseGas;

  const numPrivatelogs = arrayNonEmptyLength(data.privateLogs, log => log.isEmpty());
  // Every private log emits its length as an additional field
  meteredDAFields += data.privateLogs.reduce((acc, log) => (!log.isEmpty() ? acc + log.emittedLength + 1 : acc), 0);
  meteredL2Gas += numPrivatelogs * L2_GAS_PER_PRIVATE_LOG;

  const numContractClassLogs = arrayNonEmptyLength(data.contractClassLogsHashes, log => log.isEmpty());
  // Every contract class log emits its contract address as an additional field
  meteredDAFields += data.contractClassLogsHashes.reduce(
    (acc, log) => (!log.isEmpty() ? acc + log.logHash.length + 1 : acc),
    0,
  );
  meteredL2Gas += numContractClassLogs * L2_GAS_PER_CONTRACT_CLASS_LOG;

  if (isPrivateOnlyTx) {
    // The public data write that the private tx base rollup always performs to update the fee payer's balance.
    meteredDAFields += PUBLIC_DATA_WRITE_LENGTH;
  }

  const meteredDAGas = meteredDAFields * DA_GAS_PER_FIELD;

  if ((data as PrivateToPublicAccumulatedData).publicCallRequests) {
    const dataForPublic = data as PrivateToPublicAccumulatedData;

    const numPublicCallRequests = arrayNonEmptyLength(dataForPublic.publicCallRequests, req => req.isEmpty());
    meteredL2Gas += numPublicCallRequests * FIXED_AVM_STARTUP_L2_GAS;
  }
  return Gas.from({ l2Gas: meteredL2Gas, daGas: meteredDAGas });
}
