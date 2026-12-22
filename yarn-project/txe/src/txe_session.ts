import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { memoize } from '@aztec-labs/foundation/decorators';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { KeyStore } from '@aztec-labs/key-store';
import type { AztecAsyncKVStore } from '@aztec-labs/kv-store';
import { openEphemeralStore } from '@aztec-labs/kv-store/lmdb-v2';
import {
  AddressStore,
  AnchorBlockStore,
  AnchoredContractData,
  CapsuleService,
  CapsuleStore,
  ContractStore,
  FactService,
  FactStore,
  MessagingSecretSourcesStore,
  NoteService,
  NoteStore,
  PrivateEventStore,
  RecipientTaggingStore,
  SenderTaggingStore,
  StagedWriteCoordinator,
  composeHooks,
  createPxeCaches,
  reserveTaggingIndex,
  runOperation,
} from '@aztec-labs/pxe/server';
import type { ChangeSetId, OperationContributor, PxeCaches } from '@aztec-labs/pxe/server';
import {
  EphemeralArray,
  EphemeralArrayService,
  ExecutionNoteCache,
  ExecutionTaggingIndexCache,
  HashedValuesCache,
  type IMiscOracle,
  type IPrivateExecutionOracle,
  type IUtilityExecutionOracle,
  LEGACY_ORACLE_REGISTRY,
  Option,
  TransientArrayService,
  UtilityExecutionOracle,
  buildACIRCallback,
} from '@aztec-labs/pxe/simulator';
import {
  ExecutionError,
  WASMSimulator,
  createSimulationError,
  extractCallStack,
  resolveAssertionMessageFromError,
  toACVMWitness,
  witnessMapToFields,
} from '@aztec-labs/simulator/client';
import { StandardContractAddress } from '@aztec-labs/standard-contracts/data';
import { EventSelector, FunctionCall, FunctionSelector, FunctionType } from '@aztec-labs/stdlib/abi';
import type { AuthWitness } from '@aztec-labs/stdlib/auth-witness';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { GasSettings } from '@aztec-labs/stdlib/gas';
import { computeProtocolNullifier } from '@aztec-labs/stdlib/hash';
import { PrivateContextInputs } from '@aztec-labs/stdlib/kernel';
import { makeGlobalVariables } from '@aztec-labs/stdlib/testing';
import {
  type BlockHeader,
  CallContext,
  GlobalVariables,
  OFFCHAIN_MESSAGE_IDENTIFIER,
  TxContext,
} from '@aztec-labs/stdlib/tx';
import { z } from 'zod';

import { DEFAULT_ADDRESS } from './constants.js';
import { makeResolveCustomRequestHook } from './oracle/interactive_handshake_responder.js';
import type { IAvmExecutionOracle, ITxeExecutionOracle } from './oracle/interfaces.js';
import {
  type TXEMessagingSecretStrategies,
  makeResolveMessagingSecretStrategyHook,
} from './oracle/messaging_secret_strategy.js';
import type { GasSettingsData } from './oracle/noir-structs/gas_settings_data.js';
import { TXEOraclePublicContext } from './oracle/txe_oracle_public_context.js';
import { callTxeLegacyHandler } from './oracle/txe_oracle_registry.js';
import { TXEOracleTopLevelContext, authorizeAllUtilityCallsHook } from './oracle/txe_oracle_top_level_context.js';
import { TXE_ORACLE_VERSION_MAJOR, TXE_ORACLE_VERSION_MINOR } from './oracle/txe_oracle_version.js';
import { TXEPrivateExecutionOracle } from './oracle/txe_private_execution_oracle.js';
import { RPCTranslator, UnavailableOracleError } from './rpc_translator.js';
import { TXEArchiver } from './state_machine/archiver.js';
import { TXEStateMachine } from './state_machine/index.js';
import { TXESynchronizer } from './state_machine/synchronizer.js';
import { getSingleTxBlockRequestHash, insertTxEffectIntoWorldTrees, makeTXEBlock } from './utils/block_creation.js';
import type { ForeignCallArgs, ForeignCallResult } from './utils/encoding.js';
import { makeTxEffect } from './utils/tx_effect_creation.js';
import { TXEAccountStore } from './utils/txe_account_store.js';
import type { TXEArtifactResolver } from './utils/txe_artifact_resolver.js';

/**
 * A TXE Session can be in one of four states, which change as the test progresses and different oracles are called.
 * The current state determines which oracles are available. Some states also have data associated with them.
 */
type SessionState =
  /**
   * The top-level state is the default state, before any other state has been entered. This is where contracts can be
   * deployed, accounts created, blocks mined, etc.
   */
  | {
      name: 'TOP_LEVEL';
    }
  /**
   * The private state is entered via the `private_context` function. In this state the PXE oracles that `#[external("private")]`
   * functions use are available, such as those related to note retrieval, notification of side-effects, capsule access,
   * etc. */
  | {
      name: 'PRIVATE';
      nextBlockGlobalVariables: GlobalVariables;
      noteCache: ExecutionNoteCache;
      taggingIndexCache: ExecutionTaggingIndexCache;
    }
  /**
   * The public state is entered via the `public_context` function. In this state the AVM opcodes that `#[external("public")]`
   * functions execute are resolved as oracles by TXE, since Noir tests are not transpiled. */
  | {
      name: 'PUBLIC';
    }
  /**
   * The utility state is entered via the `utility_context` function. In this state the PXE oracles that `#[external("utility")]`
   * functions use are available, such as those related to (unconstrained) note retrieval, capsule access, public
   * storage reads, etc.
   */
  | {
      name: 'UTILITY';
    };

type MethodNames<T> = {
  [K in keyof T]: T[K] extends (...args: any[]) => any ? K : never;
}[keyof T];

/**
 * The name of an oracle function that TXE supports, which are a combination of PXE oracles, non-transpiled AVM opcodes,
 * and custom TXE oracles.
 */
export type TXEOracleFunctionName = Exclude<
  MethodNames<RPCTranslator>,
  | 'constructor'
  | 'handlerAsMisc'
  | 'handlerAsUtility'
  | 'handlerAsUtilityOrTxe'
  | 'handlerAsPrivate'
  | 'handlerAsAvm'
  | 'handlerAsTxe'
>;

export interface TXESessionStateHandler {
  /** Records the TXE oracle version reported by the Noir test code for diagnostics. */
  setTxeOracleVersion(major: number, minor: number): void;

  enterTopLevelState(): Promise<void>;
  enterPublicState(contractAddress: Option<AztecAddress>): Promise<void>;
  enterPrivateState(
    contractAddress: Option<AztecAddress>,
    anchorBlockNumber: Option<BlockNumber>,
    gasSettings: GasSettingsData,
  ): Promise<PrivateContextInputs>;
  enterUtilityState(contractAddress: Option<AztecAddress>): Promise<void>;

  /**
   * Executes a top-level private call: runs the private function, drains its offchain effects into the session buffer,
   * commits the change set, and (for non-static calls) tags the result with the mined tx hash.
   */
  executePrivateCall(
    from: Option<AztecAddress>,
    targetContractAddress: AztecAddress,
    functionSelector: FunctionSelector,
    args: Fr[],
    argsHash: Fr,
    isStaticCall: boolean,
    additionalScopes: AztecAddress[],
    authorizedUtilityCallTargets: AztecAddress[],
    gasSettings: GasSettingsData,
  ): Promise<Fr[]>;

  /** Executes a top-level utility function and commits the change set. */
  executeUtilityFunction(
    from: Option<AztecAddress>,
    targetContractAddress: AztecAddress,
    functionSelector: FunctionSelector,
    args: Fr[],
    scopes: AztecAddress[],
    authorizedUtilityCallTargets: AztecAddress[],
  ): Promise<Fr[]>;

  /**
   * Executes a top-level public call, commits the change set, and (for non-static calls) tags the result with the mined
   * tx hash.
   */
  executePublicCall(
    from: Option<AztecAddress>,
    targetContractAddress: AztecAddress,
    calldata: Fr[],
    isStaticCall: boolean,
    gasSettings: GasSettingsData,
  ): Promise<Fr[]>;

  /** Syncs the target contract and returns the private events it emitted matching the given selector and scope. */
  getPrivateEvents(
    selector: EventSelector,
    contractAddress: AztecAddress,
    scope: AztecAddress,
  ): Promise<EphemeralArray<Fr[]>>;

  /** Records an offchain effect emitted by a contract function, at any call depth. */
  recordOffchainEffect(data: Fr[]): void;

  /**
   * Returns the offchain effects emitted by the last top-level call. Marks the buffer as queried so the
   * unqueried-messages warning doesn't fire on the next reset. Only available at the test's top level.
   */
  getLastCallOffchainEffects(): EphemeralArray<Fr[]>;

  /**
   * Returns the context of the last top-level call: its tx hash (absent if the call was tx-less) and the anchor
   * block timestamp captured at the start of the call. Does *not* mark the buffer as queried — context reads are
   * metadata, not effect consumption.
   */
  getLastCallContext(): { txHash: Option<Fr>; anchorBlockTimestamp: bigint };
}

/**
 * Session state tracking the most recently completed top-level call: the offchain effect buffer it produced, and the
 * call's context (tx hash + anchor block timestamp). The context is refreshed on every top-level call, independently
 * of whether the call produced offchain effects.
 */
interface LastCallState {
  /**
   * Offchain effects emitted by the currently-executing (or most recently completed) top-level call. Wiped at the start
   * of every top-level entry point, appended to on every `emit_offchain_effect` oracle invocation.
   */
  offchainEffects: Fr[][];
  /**
   * Tracks whether the test has queried `effects` since the last reset. If a new top-level call clobbers the buffer
   * without it being queried first, any accumulated messages are lost and we emit a warning so tests don't silently
   * drop delivery.
   */
  queried: boolean;
  /**
   * Tx hash of the most recently completed top-level call, absent if the call was tx-less (context setters, utility
   * execution). Populated by call executor handlers after execution completes.
   */
  txHash: Option<Fr>;
  /**
   * Anchor block timestamp of the most recently completed top-level call, captured from the anchor block header that
   * was active when the call started. Populated by call executor handlers after execution completes.
   */
  anchorBlockTimestamp: bigint;
}

function emptyLastCallState(): LastCallState {
  return { offchainEffects: [], queried: false, txHash: Option.none(), anchorBlockTimestamp: 0n };
}

/**
 * A `TXESession` corresponds to a Noir `#[test]` function, and handles all of its oracle calls, stores test-specific
 * state, etc., independent of all other tests running in parallel.
 */
export class TXESession implements TXESessionStateHandler {
  private state: SessionState = { name: 'TOP_LEVEL' };
  private authwits: Map<string, AuthWitness> = new Map();
  private messagingSecretStrategies: TXEMessagingSecretStrategies = new Map();
  private authorizeAllUtilityCallTargets = false;
  private signInteractiveHandshakes = false;
  private lastCallInfo: LastCallState = emptyLastCallState();
  private txeOracleVersion: { major: number; minor: number } | undefined;
  /**
   * Holds the ephemeral arrays of the test's top level, shared by every top-level oracle handler of the session and by
   * the private and utility contexts of the test's closures. Contract functions the test calls get one per call frame.
   */
  private readonly topLevelEphemeralArrayService: EphemeralArrayService;

  private logger: Logger;
  private sessionStore: AztecAsyncKVStore;
  private stateMachine: TXEStateMachine;
  private oracleHandler:
    | IMiscOracle
    | IUtilityExecutionOracle
    | IPrivateExecutionOracle
    | IAvmExecutionOracle
    | ITxeExecutionOracle;
  private contractStore: ContractStore;
  private noteStore: NoteStore;
  private keyStore: KeyStore;
  private addressStore: AddressStore;
  private accountStore: TXEAccountStore;
  private senderTaggingStore: SenderTaggingStore;
  private recipientTaggingStore: RecipientTaggingStore;
  private messagingSecretSourcesStore: MessagingSecretSourcesStore;
  private readonly caches: PxeCaches;
  private capsuleStore: CapsuleStore;
  private factStore: FactStore;
  private privateEventStore: PrivateEventStore;
  private readonly stagedWriteCoordinator: StagedWriteCoordinator;
  private readonly operationContributors: OperationContributor[];
  private currentChangeSetId: ChangeSetId;
  private chainId: Fr;
  private version: Fr;
  private nextBlockTimestamp: bigint;
  private readonly artifactResolver: TXEArtifactResolver;
  private readonly rootPath: string;
  private readonly packageName: string;

  constructor(args: TXESessionCtorArgs) {
    this.logger = args.logger;
    this.sessionStore = args.sessionStore;
    this.stateMachine = args.stateMachine;
    this.oracleHandler = args.oracleHandler;
    this.contractStore = args.contractStore;
    this.noteStore = args.noteStore;
    this.keyStore = args.keyStore;
    this.addressStore = args.addressStore;
    this.accountStore = args.accountStore;
    this.senderTaggingStore = args.senderTaggingStore;
    this.recipientTaggingStore = args.recipientTaggingStore;
    this.messagingSecretSourcesStore = args.messagingSecretSourcesStore;
    this.caches = args.caches;
    this.capsuleStore = args.capsuleStore;
    this.factStore = args.factStore;
    this.privateEventStore = args.privateEventStore;
    this.stagedWriteCoordinator = args.stagedWriteCoordinator;
    this.operationContributors = args.operationContributors;
    this.currentChangeSetId = args.currentChangeSetId;
    this.chainId = args.chainId;
    this.version = args.version;
    this.nextBlockTimestamp = args.nextBlockTimestamp;
    this.topLevelEphemeralArrayService = args.topLevelEphemeralArrayService;
    this.artifactResolver = args.artifactResolver;
    this.rootPath = args.rootPath;
    this.packageName = args.packageName;
  }

  /**
   * Tears down the per-session AVM simulator (process pool + CDB server), the `NativeWorldStateService`, and the
   * `txe-session` LMDB. Later calls, including those made while the first is in progress, wait for the same disposal.
   */
  @memoize
  async dispose(): Promise<void> {
    await closeSessionResources(this.logger, this.sessionStore, this.stateMachine.synchronizer);
  }

  /**
   * Creates the session of a test. `signal` aborts the wait for the session's AVM simulator; if creation fails, what it
   * already opened is closed.
   */
  static async init(
    contractStore: ContractStore,
    artifactResolver: TXEArtifactResolver,
    rootPath: string,
    packageName: string,
    signal?: AbortSignal,
  ) {
    const logger = createLogger('txe:session');

    // Size LMDB's reader slots to the libuv pool (capped to 2 in bin/index.ts via
    // HARDWARE_CONCURRENCY): each native LMDB read needs a libuv worker thread to run, so any
    // slot beyond the pool size would sit idle while still consuming a semaphore + reader-table
    // entry per session.
    const store = await openEphemeralStore('txe-session', undefined, 2);

    let synchronizer: TXESynchronizer | undefined;
    try {
      const addressStore = new AddressStore(store);
      const privateEventStore = new PrivateEventStore(store);
      const noteStore = new NoteStore(store);
      const senderTaggingStore = new SenderTaggingStore(store);
      const recipientTaggingStore = new RecipientTaggingStore(store);
      const messagingSecretSourcesStore = new MessagingSecretSourcesStore(store);
      const caches = createPxeCaches();
      const capsuleStore = new CapsuleStore(store);
      const factStore = new FactStore(store);
      const keyStore = new KeyStore(store);
      const accountStore = new TXEAccountStore(store);

      const archiver = new TXEArchiver(store);
      const anchorBlockStore = new AnchorBlockStore(store);
      synchronizer = await TXESynchronizer.create(signal);
      const stateMachine = TXEStateMachine.create(synchronizer, archiver, anchorBlockStore, contractStore, noteStore);

      const stagedWriteCoordinator = new StagedWriteCoordinator({
        kvStore: store,
        stagedStores: [
          capsuleStore,
          factStore,
          senderTaggingStore,
          recipientTaggingStore,
          privateEventStore,
          noteStore,
        ],
      });

      const nextBlockTimestamp = BigInt(Math.floor(new Date().getTime() / 1000));
      const version = new Fr(await stateMachine.node.getVersion());
      const chainId = new Fr(await stateMachine.node.getChainId());

      const initialChangeSetId = stagedWriteCoordinator.begin();
      const topLevelEphemeralArrayService = new EphemeralArrayService();

      const topLevelOracleHandler = new TXEOracleTopLevelContext({
        stateMachine,
        contractStore,
        noteStore,
        keyStore,
        addressStore,
        accountStore,
        senderTaggingStore,
        recipientTaggingStore,
        messagingSecretSourcesStore,
        caches,
        capsuleStore,
        factStore,
        privateEventStore,
        nextBlockTimestamp,
        chainId,
        version,
        authwits: new Map(),
        messagingSecretStrategies: new Map(),
        authorizeAllUtilityCallTargets: false,
        signInteractiveHandshakes: false,
        ephemeralArrayService: topLevelEphemeralArrayService,
        artifactResolver,
        rootPath,
        packageName,
      });

      await topLevelOracleHandler.mineDeploymentNullifiers(Object.values(StandardContractAddress.AuthRegistry));

      return new TXESession({
        logger,
        sessionStore: store,
        stateMachine,
        oracleHandler: topLevelOracleHandler,
        contractStore,
        noteStore,
        keyStore,
        addressStore,
        accountStore,
        senderTaggingStore,
        recipientTaggingStore,
        messagingSecretSourcesStore,
        caches,
        capsuleStore,
        factStore,
        privateEventStore,
        stagedWriteCoordinator,
        operationContributors: [stateMachine.contractSyncService],
        currentChangeSetId: initialChangeSetId,
        chainId,
        version,
        nextBlockTimestamp,
        topLevelEphemeralArrayService,
        artifactResolver,
        rootPath,
        packageName,
      });
    } catch (err) {
      await closeSessionResources(logger, store, synchronizer);
      throw err;
    }
  }

  /**
   * Processes an oracle function invoked by the Noir test associated to this session.
   * @param functionName The name of the oracle.
   * @param inputs The inputs of the oracle.
   * @returns The oracle return values.
   */
  processFunction(functionName: TXEOracleFunctionName, inputs: ForeignCallArgs): Promise<ForeignCallResult> {
    try {
      // Oracles retired into the PXE legacy registry have no translator method; dispatch them through the same
      // buildACIRCallback legacy path that contract execution uses, keeping TXE's two oracle paths in sync.
      // Use an own-property check: `in` would match inherited `Object.prototype` keys (e.g. `constructor`), routing
      // them into the legacy path instead of letting them fall through to the unknown-oracle error.
      if (Object.hasOwn(LEGACY_ORACLE_REGISTRY, functionName)) {
        return callTxeLegacyHandler(
          functionName,
          inputs,
          this.oracleHandler as Parameters<typeof buildACIRCallback>[0],
        );
      }

      const translator = new RPCTranslator(this, this.oracleHandler);
      // We perform a runtime validation to check that the function name corresponds to a real oracle handler.
      const validatedFunctionName = z
        .string()
        .refine(
          (fn): fn is TXEOracleFunctionName =>
            typeof translator[fn as keyof RPCTranslator] === 'function' &&
            !fn.startsWith('handlerAs') &&
            fn !== 'constructor',
        )
        .parse(functionName);

      return translator[validatedFunctionName](...inputs);
    } catch (error) {
      if (error instanceof z.ZodError) {
        let versionHint: string;
        if (!this.txeOracleVersion) {
          versionHint =
            ' The test appears to use an older version of Aztec.nr that does not' +
            ' support test environment oracle versioning. Update Aztec.nr to a compatible version.' +
            ' See https://docs.aztec.network/errors/12';
        } else if (this.txeOracleVersion.minor > TXE_ORACLE_VERSION_MINOR) {
          versionHint =
            ` The test uses Aztec.nr test oracle version` +
            ` ${this.txeOracleVersion.major}.${this.txeOracleVersion.minor}, but this test environment` +
            ` only supports up to ${TXE_ORACLE_VERSION_MAJOR}.${TXE_ORACLE_VERSION_MINOR}.` +
            ` Upgrade the Aztec CLI to a compatible version.` +
            ` See https://docs.aztec.network/errors/12`;
        } else {
          versionHint =
            ` The test's oracle version (${this.txeOracleVersion.major}.${this.txeOracleVersion.minor})` +
            ` is compatible with this test environment` +
            ` (${TXE_ORACLE_VERSION_MAJOR}.${TXE_ORACLE_VERSION_MINOR}), so this oracle should be` +
            ` available. This is an unexpected error, please report it.` +
            ` See https://docs.aztec.network/errors/13`;
        }
        throw new Error(`Unknown oracle '${functionName}'.${versionHint}`);
      } else if (error instanceof Error) {
        throw new Error(
          `Execution error while processing function ${functionName} in state ${this.state.name}: ${error.message}`,
        );
      } else {
        throw new Error(
          `Unknown execution error while processing function ${functionName} in state ${this.state.name}`,
        );
      }
    }
  }

  /**
   * Commits the current operation's change set and begins the next.
   *
   * Every top-level call and every {@link getPrivateEvents} is one operation, and so is each private, public or utility
   * context, from entering it until the session returns to the top-level state. The operation's writes are staged in
   * the session's open change set and committed here, so the next operation reads them back from the database.
   *
   * An operation that fails never reaches this, so its change set stays open with the failed operation's writes, and
   * the next commit would include them. That commit never happens: Noir cannot recover from a failed oracle call, so
   * the failure ends the test, and nargo sends no further calls to this session. It closes the test's connection
   * instead, which disposes the session (see {@link dispose}) and drops the open change set with it.
   */
  private async cycleOperation(): Promise<string> {
    const operationArgs = {
      stagedWriteCoordinator: this.stagedWriteCoordinator,
      contributors: this.operationContributors,
      changeSetId: this.currentChangeSetId,
      log: this.logger,
    };
    try {
      // The operation's work already happened through the session's oracles, so there is nothing left to run.
      await runOperation(operationArgs, () => Promise.resolve());
    } finally {
      this.currentChangeSetId = this.stagedWriteCoordinator.begin();
    }
    return this.currentChangeSetId;
  }

  private resetLastCall(): void {
    const notQueriedMessageCount = this.lastCallInfo.queried
      ? 0
      : this.lastCallInfo.offchainEffects.filter(payload => payload[0]?.equals(OFFCHAIN_MESSAGE_IDENTIFIER)).length;
    if (notQueriedMessageCount > 0) {
      this.logger.warn(
        `Dropping ${notQueriedMessageCount} unqueried offchain message(s) from the previous top-level call. ` +
          `To deliver them, call \`env.offchain_messages()\` and forward the result to the recipient contract's ` +
          `\`offchain_receive\` utility before issuing another top-level call. To intentionally discard, assign ` +
          `to \`let _ = env.offchain_messages()\` to silence this warning.`,
      );
    }
    this.lastCallInfo = emptyLastCallState();
  }

  recordOffchainEffect(data: Fr[]): void {
    this.lastCallInfo.offchainEffects.push(data);
  }

  private setLastCallContext(txHash: Option<Fr>, anchorBlockTimestamp: bigint): void {
    this.lastCallInfo.txHash = txHash;
    this.lastCallInfo.anchorBlockTimestamp = anchorBlockTimestamp;
  }

  private async withTopLevelCallTracking<T>(work: () => Promise<{ result: T; txHash?: Fr }>): Promise<T> {
    this.resetLastCall();
    // Capture the anchor *before* `work` runs: private/public executor calls mine a new block as a
    // side effect, and that block's timestamp should not be attributed to this call's anchor.
    const anchorBlockTimestamp = (await this.stateMachine.node.getBlockData('latest'))!.header.globalVariables
      .timestamp;
    const { result, txHash } = await work();
    this.setLastCallContext(txHash ? Option.some(txHash) : Option.none(), anchorBlockTimestamp);
    return result;
  }

  getLastCallOffchainEffects(): EphemeralArray<Fr[]> {
    this.lastCallInfo.queried = true;
    const effects = this.lastCallInfo.offchainEffects;

    return EphemeralArray.fromValues(this.topLevelEphemeralArrayService, effects);
  }

  getLastCallContext(): { txHash: Option<Fr>; anchorBlockTimestamp: bigint } {
    const { txHash, anchorBlockTimestamp } = this.lastCallInfo;
    return { txHash, anchorBlockTimestamp };
  }

  async executePrivateCall(
    from: Option<AztecAddress>,
    targetContractAddress: AztecAddress,
    functionSelector: FunctionSelector,
    args: Fr[],
    argsHash: Fr,
    isStaticCall: boolean,
    additionalScopes: AztecAddress[],
    authorizedUtilityCallTargets: AztecAddress[],
    gasSettings: GasSettingsData,
  ): Promise<Fr[]> {
    const handler = this.handlerAsTxe();
    return await this.withTopLevelCallTracking(async () => {
      const { returnValues, offchainEffects } = await handler.privateCallNewFlow(
        from?.value,
        targetContractAddress,
        functionSelector,
        args,
        argsHash,
        isStaticCall,
        additionalScopes,
        this.currentChangeSetId,
        authorizedUtilityCallTargets,
        GasSettings.from(gasSettings),
      );

      // Private execution collects offchain effects inside PXE's PrivateExecutionOracle rather than round-tripping
      // them through `aztec_utl_emitOffchainEffect`, so the session buffer is empty at this point. Drain the effects
      // from the execution tree into the session buffer so the next `env.offchain_messages()` call in the test sees
      // them.
      for (const data of offchainEffects) {
        this.recordOffchainEffect(data);
      }

      await this.cycleOperation();

      if (isStaticCall) {
        // Static calls revert their checkpoint and mine no block, so there is no tx hash to tag offchain effects
        // with. Querying `getLastTxEffects()` here would return an unrelated predecessor tx.
        return { result: returnValues };
      }
      const { txHash } = await handler.getLastTxEffects();
      return { result: returnValues, txHash: txHash.hash };
    });
  }

  async executeUtilityFunction(
    from: Option<AztecAddress>,
    targetContractAddress: AztecAddress,
    functionSelector: FunctionSelector,
    args: Fr[],
    scopes: AztecAddress[],
    authorizedUtilityCallTargets: AztecAddress[],
  ): Promise<Fr[]> {
    const handler = this.handlerAsTxe();
    return await this.withTopLevelCallTracking(async () => {
      const returnValues = await handler.executeUtilityFunction(
        from?.value,
        targetContractAddress,
        functionSelector,
        args,
        scopes,
        this.currentChangeSetId,
        authorizedUtilityCallTargets,
      );

      await this.cycleOperation();

      return { result: returnValues };
    });
  }

  async executePublicCall(
    from: Option<AztecAddress>,
    targetContractAddress: AztecAddress,
    calldata: Fr[],
    isStaticCall: boolean,
    gasSettings: GasSettingsData,
  ): Promise<Fr[]> {
    const handler = this.handlerAsTxe();
    return await this.withTopLevelCallTracking(async () => {
      const returnValues = await handler.publicCallNewFlow(
        from?.value,
        targetContractAddress,
        calldata,
        isStaticCall,
        GasSettings.from(gasSettings),
      );

      await this.cycleOperation();

      if (isStaticCall) {
        // See the equivalent branch in `executePrivateCall`.
        return { result: returnValues };
      }
      const { txHash } = await handler.getLastTxEffects();
      return { result: returnValues, txHash: txHash.hash };
    });
  }

  async getPrivateEvents(
    selector: EventSelector,
    contractAddress: AztecAddress,
    scope: AztecAddress,
  ): Promise<EphemeralArray<Fr[]>> {
    const handler = this.handlerAsTxe();
    await handler.syncContractNonOracleMethod(contractAddress, scope, this.currentChangeSetId);
    const events = await handler.getPrivateEvents(selector, contractAddress, scope, this.currentChangeSetId);
    await this.cycleOperation();
    return EphemeralArray.fromValues(this.topLevelEphemeralArrayService, events);
  }

  private handlerAsTxe(): ITxeExecutionOracle {
    if (!('isTxe' in this.oracleHandler)) {
      throw new UnavailableOracleError('Txe');
    }
    return this.oracleHandler;
  }

  setTxeOracleVersion(major: number, minor: number): void {
    if (major !== TXE_ORACLE_VERSION_MAJOR) {
      const hint =
        major > TXE_ORACLE_VERSION_MAJOR
          ? 'The test was compiled with a newer version of Aztec.nr than your test environment supports. Upgrade your test environment to a compatible version.'
          : 'The test was compiled with an older version of Aztec.nr than your test environment supports. Recompile the test with a compatible version of Aztec.nr.';
      throw new Error(
        `Incompatible test environment version: ${hint} See https://docs.aztec.network/errors/12 (expected test oracle major version ${TXE_ORACLE_VERSION_MAJOR}, got ${major})`,
      );
    }

    this.txeOracleVersion = { major, minor };
    this.logger.debug(`Test compiled with test oracle version ${major}.${minor}`);
  }

  async enterTopLevelState() {
    switch (this.state.name) {
      case 'PRIVATE': {
        await this.exitPrivateState();
        break;
      }
      case 'PUBLIC': {
        await this.exitPublicState();
        break;
      }
      case 'UTILITY': {
        this.exitUtilityContext();
        break;
      }
      case 'TOP_LEVEL': {
        throw new Error(`Expected to be in state other than TOP_LEVEL`);
      }
      default: {
        this.state satisfies never;
      }
    }

    // Commit all staged stores from the change set that was just completed, then begin a new change set
    await this.cycleOperation();

    this.oracleHandler = new TXEOracleTopLevelContext({
      stateMachine: this.stateMachine,
      contractStore: this.contractStore,
      noteStore: this.noteStore,
      keyStore: this.keyStore,
      addressStore: this.addressStore,
      accountStore: this.accountStore,
      senderTaggingStore: this.senderTaggingStore,
      recipientTaggingStore: this.recipientTaggingStore,
      messagingSecretSourcesStore: this.messagingSecretSourcesStore,
      caches: this.caches,
      capsuleStore: this.capsuleStore,
      factStore: this.factStore,
      privateEventStore: this.privateEventStore,
      nextBlockTimestamp: this.nextBlockTimestamp,
      chainId: this.chainId,
      version: this.version,
      authwits: this.authwits,
      messagingSecretStrategies: this.messagingSecretStrategies,
      authorizeAllUtilityCallTargets: this.authorizeAllUtilityCallTargets,
      signInteractiveHandshakes: this.signInteractiveHandshakes,
      ephemeralArrayService: this.topLevelEphemeralArrayService,
      artifactResolver: this.artifactResolver,
      rootPath: this.rootPath,
      packageName: this.packageName,
    });

    this.state = { name: 'TOP_LEVEL' };
    this.logger.debug(`Entered state ${this.state.name}`);
  }

  async enterPrivateState(
    contractAddressOpt: Option<AztecAddress>,
    anchorBlockNumberOpt: Option<BlockNumber>,
    gasSettings: GasSettingsData,
  ): Promise<PrivateContextInputs> {
    const contractAddress = contractAddressOpt?.value ?? DEFAULT_ADDRESS;
    const anchorBlockNumber = anchorBlockNumberOpt?.value;
    this.exitTopLevelState();
    this.resetLastCall();

    // Private execution has two associated block numbers: the anchor block (i.e. the historical block that is used to
    // build the proof), and the *next* block, i.e. the one we'll create once the execution ends, and which will contain
    // a single transaction with the effects of what was done in the test.
    const anchorBlock = await this.stateMachine.node.getBlock(anchorBlockNumber ?? 'latest').then(b => b?.header);

    const noteService = new NoteService(
      this.noteStore,
      this.stateMachine.node,
      anchorBlock!,
      await this.keyStore.getAccounts(),
      this.currentChangeSetId,
    );
    await noteService.syncNoteNullifiers(contractAddress);
    const latestBlock = await this.stateMachine.node.getBlock('latest').then(b => b?.header);

    const nextBlockGlobalVariables = makeGlobalVariables(undefined, {
      blockNumber: BlockNumber(latestBlock!.globalVariables.blockNumber + 1),
      timestamp: this.nextBlockTimestamp,
      version: this.version,
      chainId: this.chainId,
    });

    const txRequestHash = getSingleTxBlockRequestHash(nextBlockGlobalVariables.blockNumber);
    const protocolNullifier = await computeProtocolNullifier(txRequestHash);
    const noteCache = new ExecutionNoteCache(protocolNullifier);
    const taggingIndexCache = new ExecutionTaggingIndexCache();

    const utilityExecutor = this.utilityExecutorForContractSync(anchorBlock);
    const transientArrayService = new TransientArrayService();
    const anchoredContractData = new AnchoredContractData(
      this.contractStore,
      this.stateMachine.contractClassService,
      anchorBlock!,
    );
    this.oracleHandler = new TXEPrivateExecutionOracle({
      argsHash: Fr.ZERO,
      txContext: new TxContext(this.chainId, this.version, GasSettings.from(gasSettings)),
      protocolNullifier,
      callContext: new CallContext(AztecAddress.ZERO, contractAddress, FunctionSelector.empty(), false),
      anchorBlockHeader: anchorBlock!,
      utilityExecutor,
      authWitnesses: [],
      capsules: [],
      executionCache: new HashedValuesCache(),
      noteCache,
      taggingIndexCache,
      anchoredContractData,
      keyStore: this.keyStore,
      addressStore: this.addressStore,
      aztecNode: this.stateMachine.node,
      senderTaggingStore: this.senderTaggingStore,
      recipientTaggingStore: this.recipientTaggingStore,
      messagingSecretSourcesStore: this.messagingSecretSourcesStore,
      caches: this.caches,
      noteService,
      capsuleService: new CapsuleService(this.capsuleStore, await this.keyStore.getAccounts()),
      factService: new FactService(this.factStore, await this.keyStore.getAccounts()),
      privateEventStore: this.privateEventStore,
      contractSyncService: this.stateMachine.contractSyncService,
      l2TipsStore: this.stateMachine.l2TipsProvider,
      changeSetId: this.currentChangeSetId,
      scopes: await this.keyStore.getAccounts(),
      txResolver: this.stateMachine.txResolver,
      simulator: new WASMSimulator(),
      hooks: this.buildExecutionHooks(anchorBlock!, taggingIndexCache),
      transientArrayService,
      // Shares the top level's ephemeral arrays, so that they pass into and out of the closure.
      ephemeralArrayService: this.topLevelEphemeralArrayService,
    });

    // We store the note and tagging index caches fed into the PrivateExecutionOracle (along with some other auxiliary
    // data) in order to refer to it later, mimicking the way this object is used by the ContractFunctionSimulator. The
    // difference resides in that the simulator has all information needed in order to run the simulation, while ours
    // will be ongoing as the different oracles will be invoked from the Noir test, until eventually the private
    // execution finishes.
    this.state = { name: 'PRIVATE', nextBlockGlobalVariables, noteCache, taggingIndexCache };
    this.logger.debug(`Entered state ${this.state.name}`);

    // Record the *resolved* anchor's timestamp — if the caller pinned the anchor to a past block
    // via `anchorBlockNumber`, "latest" would be the wrong anchor for offchain-message semantics.
    this.setLastCallContext(Option.none(), anchorBlock!.globalVariables.timestamp);

    return (this.oracleHandler as TXEPrivateExecutionOracle).getPrivateContextInputs();
  }

  async enterPublicState(contractAddressOpt: Option<AztecAddress>) {
    const contractAddress = contractAddressOpt?.value ?? DEFAULT_ADDRESS;
    this.exitTopLevelState();
    this.resetLastCall();

    // The PublicContext will create a block with a single transaction in it, containing the effects of what was done in
    // the test. The block therefore gets the *next* block number and timestamp.
    const latestHeader = (await this.stateMachine.node.getBlockData('latest'))!.header;
    const globalVariables = makeGlobalVariables(undefined, {
      blockNumber: BlockNumber(latestHeader.globalVariables.blockNumber + 1),
      timestamp: this.nextBlockTimestamp,
      version: this.version,
      chainId: this.chainId,
    });

    this.oracleHandler = new TXEOraclePublicContext(
      contractAddress,
      await this.stateMachine.synchronizer.nativeWorldStateService.fork(),
      getSingleTxBlockRequestHash(globalVariables.blockNumber),
      globalVariables,
      this.contractStore,
    );

    this.state = { name: 'PUBLIC' };
    this.logger.debug(`Entered state ${this.state.name}`);

    // Public state is anchored at the latest block.
    this.setLastCallContext(Option.none(), latestHeader.globalVariables.timestamp);
  }

  async enterUtilityState(contractAddressOpt: Option<AztecAddress>) {
    const contractAddress = contractAddressOpt?.value ?? DEFAULT_ADDRESS;
    this.exitTopLevelState();
    this.resetLastCall();

    const anchorBlockHeader = await this.stateMachine.anchorBlockStore.getBlockHeader();

    // There is no automatic message discovery and contract-driven syncing process in inlined private or utility
    // contexts, which means that known nullifiers are also not searched for, since it is during the tagging sync that
    // we perform this. We therefore search for known nullifiers now, as otherwise notes that were nullified would not
    // be removed from the database.
    // TODO(#12553): make the synchronizer sync here instead and remove this
    const noteService = new NoteService(
      this.noteStore,
      this.stateMachine.node,
      anchorBlockHeader,
      await this.keyStore.getAccounts(),
      this.currentChangeSetId,
    );
    await noteService.syncNoteNullifiers(contractAddress);

    this.oracleHandler = new UtilityExecutionOracle({
      callContext: CallContext.from({
        msgSender: AztecAddress.NULL_MSG_SENDER,
        contractAddress,
        // No specific function is being executed in this inlined utility context, hence the empty selector.
        functionSelector: FunctionSelector.empty(),
        isStaticCall: true,
      }),
      authWitnesses: [],
      capsules: [],
      anchorBlockHeader,
      anchoredContractData: new AnchoredContractData(
        this.contractStore,
        this.stateMachine.contractClassService,
        anchorBlockHeader,
      ),
      keyStore: this.keyStore,
      addressStore: this.addressStore,
      aztecNode: this.stateMachine.node,
      recipientTaggingStore: this.recipientTaggingStore,
      messagingSecretSourcesStore: this.messagingSecretSourcesStore,
      caches: this.caches,
      noteService,
      capsuleService: new CapsuleService(this.capsuleStore, await this.keyStore.getAccounts()),
      factService: new FactService(this.factStore, await this.keyStore.getAccounts()),
      privateEventStore: this.privateEventStore,
      txResolver: this.stateMachine.txResolver,
      contractSyncService: this.stateMachine.contractSyncService,
      l2TipsStore: this.stateMachine.l2TipsProvider,
      changeSetId: this.currentChangeSetId,
      noteCache: undefined,
      scopes: await this.keyStore.getAccounts(),
      simulator: new WASMSimulator(),
      utilityExecutor: this.utilityExecutorForContractSync(anchorBlockHeader),
      hooks: this.buildExecutionHooks(anchorBlockHeader),
      // Execution-tree root (top-level utility run): own store; nested frames inherit it.
      transientArrayService: new TransientArrayService(),
      // Shares the top level's ephemeral arrays, so that they pass into and out of the closure.
      ephemeralArrayService: this.topLevelEphemeralArrayService,
    });

    this.state = { name: 'UTILITY' };
    this.logger.debug(`Entered state ${this.state.name}`);

    // Utility state anchors at whatever the anchor block store is pointing to (tracked as latest).
    this.setLastCallContext(Option.none(), anchorBlockHeader.globalVariables.timestamp);
  }

  private exitTopLevelState() {
    if (this.state.name != 'TOP_LEVEL') {
      throw new Error(`Expected to be in state 'TOP_LEVEL', but got '${this.state.name}' instead`);
    }

    // Note that while all public and private contexts do is build a single block that we then process when exiting
    // them, the top level context does most of its work as it goes: it creates empty blocks (via `advanceBlocksBy`
    // and `deploy`), creates blocks with transactions (via `privateCallNewFlow` and `publicCallNewFlow`), adds
    // accounts to PXE (via `addAccount`), etc. This is a slight inconsistency in the working model of this class, but
    // is not too bad. The `close` call below therefore only hands back the session-scoped values that a test
    // sets directly at the top level, outside any contract execution (e.g. via `advanceTimestampBy`,
    // `addAuthWitness`, `setMessagingSecretStrategies`). The oracle handler is discarded on every state transition,
    // so the session must seed these values into the contexts it creates later.

    // TODO: persisting authwits this way is quite unfortunate: they create a temporary utility context that would
    // otherwise reset them, so we'd not be able to pass more than one per execution. Ideally authwits would be passed
    // alongside a contract call instead of pre-seeded.
    ({
      nextBlockTimestamp: this.nextBlockTimestamp,
      authwits: this.authwits,
      messagingSecretStrategies: this.messagingSecretStrategies,
      authorizeAllUtilityCallTargets: this.authorizeAllUtilityCallTargets,
      signInteractiveHandshakes: this.signInteractiveHandshakes,
    } = (this.oracleHandler as TXEOracleTopLevelContext).close());
  }

  private async exitPrivateState() {
    if (this.state.name != 'PRIVATE') {
      throw new Error(`Expected to be in state 'PRIVATE', but got '${this.state.name}' instead`);
    }

    this.logger.debug('Exiting Private state, building block with collected side effects', {
      blockNumber: this.state.nextBlockGlobalVariables.blockNumber,
    });

    // We rely on the note cache to determine the effects of the transaction. This is incomplete as it doesn't private
    // logs (other effects like enqueued public calls don't need to be considered since those are not allowed).

    const txEffect = await makeTxEffect(this.state.noteCache, this.state.nextBlockGlobalVariables.blockNumber);

    // We build a block holding just this transaction
    const forkedWorldTrees = await this.stateMachine.synchronizer.nativeWorldStateService.fork();
    await insertTxEffectIntoWorldTrees(txEffect, forkedWorldTrees);

    const block = await makeTXEBlock(forkedWorldTrees, this.state.nextBlockGlobalVariables, [txEffect]);
    await this.stateMachine.handleL2Block(block);

    await forkedWorldTrees.close();

    this.logger.debug('Exited PublicContext with built block', {
      blockNumber: block.number,
      txEffects: block.body.txEffects,
    });
  }

  private async exitPublicState() {
    if (this.state.name != 'PUBLIC') {
      throw new Error(`Expected to be in state 'PUBLIC', but got '${this.state.name}' instead`);
    }

    const block = await (this.oracleHandler as TXEOraclePublicContext).close();
    await this.stateMachine.handleL2Block(block);
  }

  private exitUtilityContext() {
    if (this.state.name != 'UTILITY') {
      throw new Error(`Expected to be in state 'UTILITY', but got '${this.state.name}' instead`);
    }
  }

  private utilityExecutorForContractSync(anchorBlock: any) {
    return async (call: FunctionCall, scopes: AztecAddress[]) => {
      await this.executeUtilityCall(call, scopes, anchorBlock);
    };
  }

  /**
   * Runs the utility function `call` with access to the keys of the accounts in `scopes`, returning its return values.
   */
  private async executeUtilityCall(
    call: FunctionCall,
    scopes: AztecAddress[],
    anchorBlock: BlockHeader,
  ): Promise<Fr[]> {
    const anchoredContractData = new AnchoredContractData(
      this.contractStore,
      this.stateMachine.contractClassService,
      anchorBlock!,
    );
    const entryPointArtifact = await anchoredContractData.getFunctionArtifactWithDebugMetadata(call.to, call.selector);
    if (!entryPointArtifact) {
      throw new Error(`Cannot run function ${call.selector} on ${call.to}: the contract is not registered.`);
    }
    if (entryPointArtifact.functionType !== FunctionType.UTILITY) {
      throw new Error(`Cannot run ${entryPointArtifact.functionType} function as utility`);
    }

    try {
      const simulator = new WASMSimulator();
      const oracle = new UtilityExecutionOracle({
        callContext: CallContext.from({
          msgSender: AztecAddress.NULL_MSG_SENDER,
          contractAddress: call.to,
          functionSelector: call.selector,
          isStaticCall: true,
        }),
        authWitnesses: [],
        capsules: [],
        anchorBlockHeader: anchorBlock!,
        anchoredContractData,
        keyStore: this.keyStore,
        addressStore: this.addressStore,
        aztecNode: this.stateMachine.node,
        recipientTaggingStore: this.recipientTaggingStore,
        messagingSecretSourcesStore: this.messagingSecretSourcesStore,
        caches: this.caches,
        noteService: new NoteService(
          this.noteStore,
          this.stateMachine.node,
          anchorBlock,
          scopes,
          this.currentChangeSetId,
        ),
        capsuleService: new CapsuleService(this.capsuleStore, scopes),
        factService: new FactService(this.factStore, scopes),
        privateEventStore: this.privateEventStore,
        txResolver: this.stateMachine.txResolver,
        contractSyncService: this.stateMachine.contractSyncService,
        l2TipsStore: this.stateMachine.l2TipsProvider,
        changeSetId: this.currentChangeSetId,
        noteCache: undefined,
        scopes,
        simulator,
        utilityExecutor: this.utilityExecutorForContractSync(anchorBlock),
        hooks: this.buildExecutionHooks(anchorBlock),
        // Top-level utility entrypoint: gets a fresh store. Nested frames inherit it via UtilityExecutionOracle.
        transientArrayService: new TransientArrayService(),
        ephemeralArrayService: new EphemeralArrayService(),
      });
      // Running utility functions of protocol contracts is not currently supported: the callback is built without a
      // contract address, so it does not serve the protocol oracles.
      const acirExecutionResult = await simulator
        .executeUserCircuit(toACVMWitness(0, call.args), entryPointArtifact, buildACIRCallback(oracle))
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
      return witnessMapToFields(acirExecutionResult.returnWitness);
    } catch (err) {
      throw createSimulationError(err instanceof Error ? err : new Error('Unknown error during utility execution'));
    }
  }

  /**
   * Execution hooks for the oracles this session builds, anchored at `anchorBlock`. Every oracle construction site must
   * use this, passing the tagging index cache of the private execution it builds, if any.
   */
  private buildExecutionHooks(anchorBlock: BlockHeader, taggingIndexCache?: ExecutionTaggingIndexCache) {
    return composeHooks({
      resolveMessagingSecretStrategy: makeResolveMessagingSecretStrategyHook(this.messagingSecretStrategies),
      authorizeUtilityCall: this.authorizeAllUtilityCallTargets ? authorizeAllUtilityCallsHook : undefined,
      resolveCustomRequest: this.signInteractiveHandshakes
        ? makeResolveCustomRequestHook({
            accountStore: this.accountStore,
            contractStore: this.contractStore,
            reserveTaggingIndex: args =>
              reserveTaggingIndex(
                args,
                this.keyStore,
                this.stateMachine.node,
                this.senderTaggingStore,
                this.caches.siloedTags,
                this.stateMachine.l2TipsProvider,
                anchorBlock,
                this.currentChangeSetId,
                taggingIndexCache,
              ),
            executeUtilityCall: (call, scopes) => this.executeUtilityCall(call, scopes, anchorBlock),
          })
        : undefined,
    });
  }
}

/**
 * Collaborators and session-scoped values a {@link TXESession} owns. Built by {@link TXESession.init}; passed as a
 * single object so that call sites name each dependency instead of relying on positional order.
 */
type TXESessionCtorArgs = {
  logger: Logger;
  sessionStore: AztecAsyncKVStore;
  stateMachine: TXEStateMachine;
  oracleHandler:
    | IMiscOracle
    | IUtilityExecutionOracle
    | IPrivateExecutionOracle
    | IAvmExecutionOracle
    | ITxeExecutionOracle;
  contractStore: ContractStore;
  noteStore: NoteStore;
  keyStore: KeyStore;
  addressStore: AddressStore;
  accountStore: TXEAccountStore;
  senderTaggingStore: SenderTaggingStore;
  recipientTaggingStore: RecipientTaggingStore;
  messagingSecretSourcesStore: MessagingSecretSourcesStore;
  caches: PxeCaches;
  capsuleStore: CapsuleStore;
  factStore: FactStore;
  privateEventStore: PrivateEventStore;
  stagedWriteCoordinator: StagedWriteCoordinator;
  operationContributors: OperationContributor[];
  currentChangeSetId: ChangeSetId;
  chainId: Fr;
  version: Fr;
  nextBlockTimestamp: bigint;
  topLevelEphemeralArrayService: EphemeralArrayService;
  artifactResolver: TXEArtifactResolver;
  rootPath: string;
  packageName: string;
};

/**
 * Closes the resources of a session, or of a session whose creation failed before it had a synchronizer. Failures are
 * logged rather than thrown, so that one resource failing to close does not keep the others open.
 */
async function closeSessionResources(
  logger: Logger,
  store: AztecAsyncKVStore,
  synchronizer: TXESynchronizer | undefined,
): Promise<void> {
  if (synchronizer) {
    // Dispose the AVM pool before the world state: it kills the bb-avm-sim processes so they release their
    // connection to the WSDB server, letting it shut down cleanly. Skipping this leaks a bb-avm-sim process
    // (and keeps its WSDB alive) per session.
    try {
      await synchronizer.closeIpc();
    } catch (err) {
      logger.warn(`Error closing the AVM simulator of a session`, err);
    }
    try {
      await synchronizer.nativeWorldStateService.close();
    } catch (err) {
      logger.warn(`Error closing the native world state of a session`, err);
    }
  }
  try {
    await store.close();
  } catch (err) {
    logger.warn(`Error closing the LMDB of a session`, err);
  }
}
