import { CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS } from '@aztec-labs/constants';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { Schnorr } from '@aztec-labs/foundation/crypto/schnorr';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { LogLevels, type Logger, applyStringFormatting, createLogger } from '@aztec-labs/foundation/log';
import { TestDateProvider } from '@aztec-labs/foundation/timer';
import type { KeyStore } from '@aztec-labs/key-store';
import {
  AddressStore,
  AnchoredContractData,
  CapsuleService,
  CapsuleStore,
  type ChangeSetId,
  type ContractStore,
  EventService,
  type ExecutionHooks,
  FactService,
  FactStore,
  LogService,
  MessagingSecretSourcesStore,
  type MessagingSecretStrategy,
  NoteService,
  NoteStore,
  ORACLE_VERSION_MAJOR,
  ORACLE_VERSION_MINOR,
  PrivateEventStore,
  type PxeCaches,
  RecipientTaggingStore,
  SenderTaggingStore,
  composeHooks,
  enrichPublicSimulationError,
  isOracleVersionAtLeast,
  reserveTaggingIndex,
} from '@aztec-labs/pxe/server';
import {
  CONTRACT_INSTANCE,
  EphemeralArrayService,
  ExecutionNoteCache,
  ExecutionTaggingIndexCache,
  HashedValuesCache,
  type IMiscOracle,
  type Option,
  PrivateExecutionOracle,
  TransientArrayService,
  UtilityExecutionOracle,
  buildACIRCallback,
  computeSimulatedMaxExpirationTimestamp,
  copyEphemeralArrays,
  executePrivateFunction,
  generateSimulatedProvingResult,
  getParameterTypes,
  getReturnTypes,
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
import {
  GuardedMerkleTreeOperations,
  PublicContractsDB,
  PublicProcessor,
  PublicTxSimulator,
} from '@aztec-labs/simulator/server';
import {
  type ContractArtifact,
  EventSelector,
  FunctionCall,
  FunctionSelector,
  FunctionType,
} from '@aztec-labs/stdlib/abi';
import { AuthWitness } from '@aztec-labs/stdlib/auth-witness';
import { PublicSimulatorConfig } from '@aztec-labs/stdlib/avm';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type ContractInstanceWithAddress, computePartialAddress } from '@aztec-labs/stdlib/contract';
import { Gas, GasFees, GasSettings } from '@aztec-labs/stdlib/gas';
import { computeCalldataHash, computeProtocolNullifier, siloNullifier } from '@aztec-labs/stdlib/hash';
import {
  PartialPrivateTailPublicInputsForPublic,
  PrivateKernelTailCircuitPublicInputs,
  PrivateToPublicAccumulatedData,
  PublicCallRequest,
} from '@aztec-labs/stdlib/kernel';
import { deriveKeys, derivePostQuantumKeyPair, hashPublicKey } from '@aztec-labs/stdlib/keys';
import { OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';
import { L1Actor, L1ToL2Message, L2Actor } from '@aztec-labs/stdlib/messaging';
import { ChonkProof } from '@aztec-labs/stdlib/proofs';
import { makeGlobalVariables } from '@aztec-labs/stdlib/testing';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import {
  type BlockHeader,
  CallContext,
  HashedValues,
  PrivateCallExecutionResult,
  PrivateExecutionResult,
  Tx,
  TxConstantData,
  TxContext,
  TxEffect,
  TxHash,
  collectNested,
} from '@aztec-labs/stdlib/tx';
import type { UInt64 } from '@aztec-labs/stdlib/types';
import { ForkCheckpoint } from '@aztec-labs/world-state/native';

import { DEFAULT_ADDRESS, MAX_PRIVATE_EVENT_LEN } from '../constants.js';
import type { TXEStateMachine } from '../state_machine/index.js';
import { getSingleTxBlockRequestHash, insertTxEffectIntoWorldTrees, makeTXEBlock } from '../utils/block_creation.js';
import type { TXEAccountStore } from '../utils/txe_account_store.js';
import type { TXEArtifactResolver } from '../utils/txe_artifact_resolver.js';
import { TXEPublicContractDataSource } from '../utils/txe_public_contract_data_source.js';
import { makeResolveCustomRequestHook } from './interactive_handshake_responder.js';
import type { ITxeExecutionOracle } from './interfaces.js';
import {
  type TXEMessagingSecretStrategies,
  makeResolveMessagingSecretStrategyHook,
} from './messaging_secret_strategy.js';
import type { TxEffectsData } from './noir-structs/tx_effects_data.js';

export class TXEOracleTopLevelContext implements IMiscOracle, ITxeExecutionOracle {
  isMisc = true as const;
  isTxe = true as const;

  private logger: Logger;

  private stateMachine: TXEStateMachine;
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
  private nextBlockTimestamp: bigint;
  private chainId: Fr;
  private version: Fr;
  private authwits: Map<string, AuthWitness>;
  private messagingSecretStrategies: TXEMessagingSecretStrategies;
  private authorizeAllUtilityCallTargets: boolean;
  private signInteractiveHandshakes: boolean;
  private readonly ephemeralArrayService: EphemeralArrayService;
  private readonly artifactResolver: TXEArtifactResolver;
  private readonly rootPath: string;
  private readonly packageName: string;

  constructor(args: TXEOracleTopLevelContextCtorArgs) {
    this.stateMachine = args.stateMachine;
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
    this.nextBlockTimestamp = args.nextBlockTimestamp;
    this.chainId = args.chainId;
    this.version = args.version;
    this.authwits = args.authwits;
    this.messagingSecretStrategies = args.messagingSecretStrategies;
    this.authorizeAllUtilityCallTargets = args.authorizeAllUtilityCallTargets;
    this.signInteractiveHandshakes = args.signInteractiveHandshakes;
    this.ephemeralArrayService = args.ephemeralArrayService;
    this.artifactResolver = args.artifactResolver;
    this.rootPath = args.rootPath;
    this.packageName = args.packageName;

    this.logger = createLogger('txe:top_level_context');
    this.logger.debug('Entering Top Level Context');
  }

  private contractOracleVersion: { major: number; minor: number } | undefined;

  assertCompatibleOracleVersion(major: number, minor: number): void {
    if (major !== ORACLE_VERSION_MAJOR) {
      const hint =
        major > ORACLE_VERSION_MAJOR
          ? 'The contract was compiled with a newer version of Aztec.nr than this aztec cli version supports. Upgrade your aztec cli version to a compatible version.'
          : 'The contract was compiled with an older version of Aztec.nr than this aztec cli version supports. Recompile the contract with a compatible version of Aztec.nr.';
      throw new Error(
        `Incompatible aztec cli version: ${hint} See https://docs.aztec.network/errors/8 (expected oracle major version ${ORACLE_VERSION_MAJOR}, got ${major})`,
      );
    }
    this.contractOracleVersion = { major, minor };
  }

  assertOracleVersionAtLeast(major: number, minor: number): void {
    if (!isOracleVersionAtLeast(major, minor)) {
      throw new Error(
        `Incompatible aztec cli version: the contract requires oracle version ${major}.${minor}, but this aztec cli version only supports up to ${ORACLE_VERSION_MAJOR}.${ORACLE_VERSION_MINOR}. Upgrade your aztec cli version to a compatible version. See https://docs.aztec.network/errors/8`,
      );
    }
  }

  // Prefixed with "nonOracleFunction" as it is not used as an oracle handler.
  nonOracleFunctionGetContractOracleVersion(): { major: number; minor: number } | undefined {
    return this.contractOracleVersion;
  }

  // This is typically only invoked in private contexts, but it is convenient to also have it in top-level for testing
  // setup.
  getRandomField(): Fr {
    return Fr.random();
  }

  // We instruct users to debug contracts via this oracle, so it makes sense that they'd expect it to also work in tests
  log(level: number, message: string, _fieldsSize: number, fields: Fr[]): Promise<void> {
    if (!LogLevels[level]) {
      throw new Error(`Invalid log level: ${level}`);
    }
    const levelName = LogLevels[level];

    this.logger.createChild('debug_log')[levelName](applyStringFormatting(message, fields));
    return Promise.resolve();
  }

  pushEphemeral(slot: Fr, elements: Fr[]): number {
    return this.ephemeralArrayService.push(slot, elements);
  }

  popEphemeral(slot: Fr): Fr[] {
    return this.ephemeralArrayService.pop(slot);
  }

  getEphemeral(slot: Fr, index: number): Fr[] {
    return this.ephemeralArrayService.get(slot, index);
  }

  setEphemeral(slot: Fr, index: number, elements: Fr[]): void {
    this.ephemeralArrayService.set(slot, index, elements);
  }

  getEphemeralLen(slot: Fr): number {
    return this.ephemeralArrayService.len(slot);
  }

  removeEphemeral(slot: Fr, index: number): void {
    this.ephemeralArrayService.remove(slot, index);
  }

  clearEphemeral(slot: Fr): void {
    this.ephemeralArrayService.clear(slot);
  }

  getDefaultAddress(): AztecAddress {
    return DEFAULT_ADDRESS;
  }

  async getNextBlockNumber(): Promise<BlockNumber> {
    return BlockNumber((await this.getLastBlockNumber()) + 1);
  }

  getNextBlockTimestamp(): Promise<bigint> {
    return Promise.resolve(this.nextBlockTimestamp);
  }

  async getLastBlockTimestamp() {
    return (await this.stateMachine.node.getBlockData('latest'))!.header.globalVariables.timestamp;
  }

  async getLastTxEffects(): Promise<TxEffectsData> {
    const latestBlockNumber = await this.stateMachine.archiver.getBlockNumber();
    const block = await this.stateMachine.archiver.getBlock({ number: latestBlockNumber });

    if (block!.body.txEffects.length != 1) {
      // Note that calls like env.mine() will result in blocks with no transactions, hitting this
      throw new Error(`Expected a single transaction in the last block, found ${block!.body.txEffects.length}`);
    }

    const txEffects = block!.body.txEffects[0];

    return {
      txHash: txEffects.txHash,
      noteHashes: txEffects.noteHashes,
      nullifiers: txEffects.nullifiers,
      privateLogs: txEffects.privateLogs.map(log => log.getEmittedFields()),
    };
  }

  async syncContractNonOracleMethod(contractAddress: AztecAddress, scope: AztecAddress, changeSetId: ChangeSetId) {
    if (contractAddress.equals(DEFAULT_ADDRESS)) {
      this.logger.debug(`Skipping sync in getPrivateEvents because the events correspond to the default address.`);
      return;
    }

    const anchorBlockHeader = await this.stateMachine.anchorBlockStore.getBlockHeader();
    await this.stateMachine.contractSyncService.ensureContractSynced({
      contract: contractAddress,
      functionToInvokeAfterSync: null,
      utilityExecutor: async (call, execScopes) => {
        await this.executeUtilityCall(call, { scopes: execScopes, changeSetId });
      },
      anchorBlockHeader,
      changeSetId,
      scopes: [scope],
      triggeredBy: undefined,
    });
  }

  async getPrivateEvents(
    selector: EventSelector,
    contractAddress: AztecAddress,
    scope: AztecAddress,
    changeSetId: ChangeSetId,
  ) {
    const events = (
      await this.privateEventStore.getPrivateEvents(
        selector,
        {
          contractAddress,
          scopes: [scope],
          fromBlock: 0,
          toBlock: (await this.getLastBlockNumber()) + 1,
        },
        changeSetId,
      )
    ).map(e => e.packedEvent);

    if (events.some(e => e.length > MAX_PRIVATE_EVENT_LEN)) {
      throw new Error(`Some private event has length larger than maxLen ${MAX_PRIVATE_EVENT_LEN}`);
    }

    return events;
  }

  async advanceBlocksBy(blocks: number) {
    this.logger.debug(`time traveling ${blocks} blocks`);

    for (let i = 0; i < blocks; i++) {
      await this.mineBlock();
    }
  }

  advanceTimestampBy(duration: UInt64) {
    this.logger.debug(`time traveling ${duration} seconds`);
    this.nextBlockTimestamp += duration;
  }

  private deploymentNullifier(address: AztecAddress): Promise<Fr> {
    return siloNullifier(AztecAddress.fromNumberUnsafe(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS), address.toField());
  }

  async deploy(
    contractPath: string,
    initializer: string,
    args: Fr[],
    secret: Fr,
    salt: Fr,
    deployer: AztecAddress,
    immutablesHash: Fr,
  ): Promise<Fr[]> {
    const { artifact, instance } = await this.artifactResolver.resolveDeployArtifact({
      rootPath: this.rootPath,
      packageName: this.packageName,
      contractPath,
      initializer,
      args,
      secret,
      salt,
      deployer,
      immutablesHash,
    });

    // Emit deployment nullifier
    await this.mineBlock({
      nullifiers: [await this.deploymentNullifier(instance.address)],
    });

    if (!secret.equals(Fr.ZERO)) {
      await this.registerContractAndAddAccount(artifact, instance, secret);
    } else {
      await this.contractStore.addContractInstance(instance);
      await this.contractStore.addContractArtifact(artifact);
      this.logger.debug(`Deployed ${artifact.name} at ${instance.address}`);
    }

    return CONTRACT_INSTANCE.serialization!.fn(instance).flat();
  }

  /**
   * Mines a single block containing only the deployment nullifiers for the contracts at the given addresses.
   */
  async mineDeploymentNullifiers(addresses: AztecAddress[]) {
    await this.mineBlock({
      nullifiers: await Promise.all(addresses.map(address => this.deploymentNullifier(address))),
    });
  }

  async addAccount(secret: Fr) {
    const { artifact, instance } = await this.artifactResolver.resolveAccountArtifact(secret);
    return this.registerContractAndAddAccount(artifact, instance, secret);
  }

  private async registerContractAndAddAccount(
    artifact: ContractArtifact,
    instance: ContractInstanceWithAddress,
    secret: Fr,
  ) {
    const partialAddress = await computePartialAddress(instance);

    this.logger.debug(`Deployed ${artifact.name} at ${instance.address}`);
    await this.contractStore.addContractInstance(instance);
    await this.contractStore.addContractArtifact(artifact);

    return this.createAccount(secret, partialAddress);
  }

  async createAccount(secret: Fr, partialAddress: Fr) {
    const keys = await deriveKeys(secret);
    const completeAddress = await this.keyStore.addAccount(keys, partialAddress);
    await this.accountStore.setAccount(completeAddress, keys.masterMessageSigningSecretKey);
    await this.addressStore.addCompleteAddress(completeAddress);
    this.logger.debug(`Created account ${completeAddress.address}`);

    return completeAddress;
  }

  async derivePostQuantumPublicKey(account: AztecAddress) {
    const { publicKey } = derivePostQuantumKeyPair(await this.keyStore.getMasterTaggingSecretKey(account));
    return {
      kemPublicKey: { fields: publicKey.kemPublicKey.toFields() },
      p521PublicKey: { fields: publicKey.p521PublicKey.toFields() },
    };
  }

  async addAuthWitness(address: AztecAddress, messageHash: Fr) {
    const account = await this.accountStore.getAccount(address);
    const ivpkMHash = await hashPublicKey(account.publicKeys.ivpkM);
    const privateKey = await this.keyStore.getMasterSecretKey(ivpkMHash);

    const schnorr = new Schnorr();
    const signature = await schnorr.constructSignature(messageHash, privateKey);

    const authWitness = new AuthWitness(messageHash, signature.toLimbFields());

    this.authwits.set(authWitness.requestHash.toString(), authWitness);
  }

  setMessagingSecretStrategies(
    unconstrainedStrategy: Option<MessagingSecretStrategy>,
    constrainedStrategy: Option<MessagingSecretStrategy>,
  ): void {
    const apply = (mode: OnchainDeliveryMode, strategy: Option<MessagingSecretStrategy>) => {
      if (strategy.isSome()) {
        this.messagingSecretStrategies.set(mode, strategy.value);
      } else {
        this.messagingSecretStrategies.delete(mode);
      }
    };
    apply(OnchainDeliveryMode.UNCONSTRAINED, unconstrainedStrategy);
    apply(OnchainDeliveryMode.CONSTRAINED, constrainedStrategy);
  }

  setAuthorizeAllUtilityCallTargets(authorizeAll: boolean): void {
    this.authorizeAllUtilityCallTargets = authorizeAll;
  }

  setSignInteractiveHandshakes(sign: boolean): void {
    this.signInteractiveHandshakes = sign;
  }

  async sendL1ToL2Message(content: Fr, secretHash: Fr, sender: EthAddress, recipient: AztecAddress): Promise<Fr> {
    // Messages are appended to the tree, so the next free slot is simply the current tree size.
    const { size } = await this.stateMachine.synchronizer
      .getCommitted()
      .getTreeInfo(MerkleTreeId.L1_TO_L2_MESSAGE_TREE);
    const leafIndex = new Fr(size);

    const message = new L1ToL2Message(
      new L1Actor(sender, this.chainId.toNumber()),
      new L2Actor(recipient, this.version.toNumber()),
      content,
      secretHash,
      leafIndex,
    );

    await this.mineBlock({ l1ToL2Messages: [message.hash()] });

    return leafIndex;
  }

  async mineBlock(options: { nullifiers?: Fr[]; l1ToL2Messages?: Fr[] } = {}) {
    const blockNumber = await this.getNextBlockNumber();

    const txEffect = TxEffect.empty();
    txEffect.nullifiers = [getSingleTxBlockRequestHash(blockNumber), ...(options.nullifiers ?? [])];
    txEffect.txHash = new TxHash(new Fr(blockNumber));

    const forkedWorldTrees = await this.stateMachine.synchronizer.nativeWorldStateService.fork();
    await insertTxEffectIntoWorldTrees(txEffect, forkedWorldTrees, options.l1ToL2Messages ?? []);

    const globals = makeGlobalVariables(undefined, {
      blockNumber,
      timestamp: this.nextBlockTimestamp,
      version: this.version,
      chainId: this.chainId,
    });
    const block = await makeTXEBlock(forkedWorldTrees, globals, [txEffect]);

    await forkedWorldTrees.close();

    this.logger.info(`Created block ${blockNumber} with timestamp ${block.header.globalVariables.timestamp}`);

    await this.stateMachine.handleL2Block(block, options.l1ToL2Messages ?? []);
  }

  async privateCallNewFlow(
    from: AztecAddress | undefined,
    targetContractAddress: AztecAddress = AztecAddress.zero(),
    functionSelector: FunctionSelector = FunctionSelector.empty(),
    args: Fr[],
    argsHash: Fr = Fr.zero(),
    isStaticCall: boolean = false,
    additionalScopes: AztecAddress[] = [],
    changeSetId: ChangeSetId,
    authorizedUtilityCallTargets: AztecAddress[],
    gasSettings: GasSettings,
  ) {
    const blockHeader = await this.stateMachine.anchorBlockStore.getBlockHeader();
    const anchoredContractData = new AnchoredContractData(
      this.contractStore,
      this.stateMachine.contractClassService,
      blockHeader,
    );

    this.logger.verbose(
      `Executing external function ${await anchoredContractData.getDebugFunctionName(targetContractAddress, functionSelector)}@${targetContractAddress} isStaticCall=${isStaticCall}`,
    );

    const artifact = await anchoredContractData.getFunctionArtifact(targetContractAddress, functionSelector);
    if (!artifact) {
      const message = functionSelector.equals(await FunctionSelector.fromSignature('verify_private_authwit(Field)'))
        ? 'Found no account contract artifact for a private authwit check - use `create_contract_account` instead of `create_light_account` for authwit support.'
        : 'Function Artifact does not exist';
      throw new Error(message);
    }

    const scopes = from === undefined ? additionalScopes : [from, ...additionalScopes];

    // Sync notes before executing private function to discover notes from previous transactions
    const utilityExecutor = async (call: FunctionCall, execScopes: AztecAddress[]) => {
      await this.executeUtilityCall(call, { scopes: execScopes, changeSetId });
    };

    await this.stateMachine.contractSyncService.ensureContractSynced({
      contract: targetContractAddress,
      functionToInvokeAfterSync: functionSelector,
      utilityExecutor,
      anchorBlockHeader: blockHeader,
      changeSetId,
      scopes,
      triggeredBy: undefined,
    });

    const blockNumber = await this.getNextBlockNumber();

    const msgSender = from ?? AztecAddress.NULL_MSG_SENDER;
    const callContext = new CallContext(msgSender, targetContractAddress, functionSelector, isStaticCall);

    const txContext = new TxContext(this.chainId, this.version, gasSettings);

    const protocolNullifier = await computeProtocolNullifier(getSingleTxBlockRequestHash(blockNumber));
    const noteCache = new ExecutionNoteCache(protocolNullifier);
    // In production, the account contract sets the min revertible counter before calling the app function.
    // Since TXE bypasses the account contract, we simulate this by setting minRevertibleSideEffectCounter to 1,
    // marking all side effects as revertible.
    const minRevertibleSideEffectCounter = 1;
    await noteCache.setMinRevertibleSideEffectCounter(minRevertibleSideEffectCounter);
    const taggingIndexCache = new ExecutionTaggingIndexCache();

    const simulator = new WASMSimulator();

    const transientArrayService = new TransientArrayService();
    const privateExecutionOracle = new PrivateExecutionOracle({
      argsHash,
      txContext,
      protocolNullifier,
      callContext,
      anchorBlockHeader: blockHeader,
      utilityExecutor,
      authWitnesses: Array.from(this.authwits.values()),
      capsules: [],
      executionCache: HashedValuesCache.create([new HashedValues(args, argsHash)]),
      noteCache,
      taggingIndexCache,
      anchoredContractData,
      keyStore: this.keyStore,
      addressStore: this.addressStore,
      aztecNode: this.stateMachine.node,
      senderTaggingStore: this.senderTaggingStore,
      caches: this.caches,
      ...this.buildServices(blockHeader, scopes, changeSetId),
      contractSyncService: this.stateMachine.contractSyncService,
      changeSetId,
      totalPublicCalldataCount: 0,
      sideEffectCounter: minRevertibleSideEffectCounter,
      scopes,
      // In TXE, the typical transaction entrypoint is skipped, so we need to simulate the actions that such a
      // contract would perform, including setting senderForTags.
      senderForTags: from,
      simulator,
      txResolver: this.stateMachine.txResolver,
      l2TipsStore: this.stateMachine.l2TipsProvider,
      hooks: composeHooks({
        authorizeUtilityCall: this.buildAuthorizeUtilityCallHook(
          isStaticCall ? 'private view' : 'private',
          authorizedUtilityCallTargets,
        ),
        resolveMessagingSecretStrategy: makeResolveMessagingSecretStrategyHook(this.messagingSecretStrategies),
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
                  blockHeader,
                  changeSetId,
                  taggingIndexCache,
                ),
              executeUtilityCall: (call, execScopes) =>
                this.executeUtilityCall(call, { scopes: execScopes, changeSetId }),
            })
          : undefined,
      }),
      transientArrayService,
      ephemeralArrayService: new EphemeralArrayService(),
    });

    // Note: This is a slight modification of simulator.run without any of the checks. Maybe we should modify simulator.run with a boolean value to skip checks.
    let result: PrivateExecutionResult;
    let executionResult: PrivateCallExecutionResult;
    try {
      executionResult = await executePrivateFunction(
        simulator,
        privateExecutionOracle,
        artifact,
        targetContractAddress,
        functionSelector,
      );

      const publicCallRequests = collectNested([executionResult], r =>
        r.publicInputs.publicCallRequests
          .getActiveItems()
          .map(r => r.inner)
          .concat(r.publicInputs.publicTeardownCallRequest.isEmpty() ? [] : [r.publicInputs.publicTeardownCallRequest]),
      );
      const publicFunctionsCalldata = await Promise.all(
        publicCallRequests.map(async r => {
          const calldata = await privateExecutionOracle.getHashPreimage(r.calldataHash);
          return new HashedValues(calldata, r.calldataHash);
        }),
      );

      const nonceGenerator = noteCache.getNonceGenerator();
      result = new PrivateExecutionResult(executionResult, nonceGenerator, publicFunctionsCalldata);
    } catch (err) {
      throw createSimulationError(err instanceof Error ? err : new Error('Unknown error during private execution'));
    }

    // According to the protocol rules, there must be at least one nullifier in the tx. The first nullifier is used as
    // the nonce generator for the note hashes.
    // We pass the non-zero minRevertibleSideEffectCounter to make sure the side effects are split correctly.
    const { publicInputs } = await generateSimulatedProvingResult(
      result,
      (addr, sel) => anchoredContractData.getDebugFunctionName(addr, sel),
      this.stateMachine.node,
      await computeSimulatedMaxExpirationTimestamp(result, this.stateMachine.node),
      { minRevertibleSideEffectCounterOverride: minRevertibleSideEffectCounter },
    );

    const globals = makeGlobalVariables();
    globals.blockNumber = blockNumber;
    globals.timestamp = this.nextBlockTimestamp;
    globals.chainId = this.chainId;
    globals.version = this.version;
    globals.gasFees = GasFees.empty();

    await using forkedWorldTrees = await this.stateMachine.synchronizer.nativeWorldStateService.fork();

    const bindings = this.logger.getBindings();
    const contractsDB = new PublicContractsDB(
      new TXEPublicContractDataSource(blockNumber, this.contractStore),
      bindings,
    );
    const guardedMerkleTrees = new GuardedMerkleTreeOperations(forkedWorldTrees);
    const config = PublicSimulatorConfig.from({
      skipFeeEnforcement: true,
      collectDebugLogs: true,
      collectHints: false,
      collectStatistics: false,
      collectCallMetadata: true,
    });
    // The AVM simulator reads this fork's contracts DB, scoped by fork id, for each simulation.
    const forkId = forkedWorldTrees.getRevision().forkId;
    const processor = new PublicProcessor(
      globals,
      guardedMerkleTrees,
      contractsDB,
      new PublicTxSimulator(
        this.stateMachine.synchronizer.avmSimulator,
        globals,
        contractsDB,
        forkId,
        config,
        bindings,
      ),
      new TestDateProvider(),
      undefined,
      createLogger('simulator:public-processor', bindings),
    );

    const tx = await Tx.create({
      data: publicInputs,
      chonkProof: ChonkProof.empty(),
      contractClassLogFields: [],
      publicFunctionCalldata: result.publicFunctionCalldata,
    });

    let checkpoint;
    if (isStaticCall) {
      checkpoint = await ForkCheckpoint.new(forkedWorldTrees);
    }

    const results = await processor.process([tx]);

    const [processedTx] = results[0];
    const failedTxs = results[1];

    if (failedTxs.length !== 0) {
      throw new Error(`Public execution has failed: ${failedTxs[0].error}`);
    } else if (!processedTx.revertCode.isOK()) {
      if (processedTx.revertReason) {
        try {
          await enrichPublicSimulationError(
            processedTx.revertReason,
            this.contractStore,
            this.stateMachine.contractClassService,
            await this.stateMachine.anchorBlockStore.getBlockHeader(),
            this.logger,
          );
          // eslint-disable-next-line no-empty
        } catch {}
        throw new Error(`Contract execution has reverted: ${processedTx.revertReason.getMessage()}`);
      } else {
        throw new Error('Contract execution has reverted');
      }
    }

    // Walk the nested private-call tree and collect every offchain effect the transaction emitted.
    // PXE stores these on each `PrivateCallExecutionResult` and they never reach TXE via the
    // `aztec_utl_emitOffchainEffect` foreign-call path (that path only fires at the top-level), so
    // we pull them out here and the RPC wrapper will hand them to `TXESession` for buffering.
    const offchainEffects = collectNested([executionResult], r => r.offchainEffects.map(e => e.data));

    if (isStaticCall) {
      await checkpoint!.revert();
      return { returnValues: executionResult.returnValues ?? [], offchainEffects };
    }

    const txEffect = TxEffect.empty();

    txEffect.noteHashes = processedTx!.txEffect.noteHashes;
    txEffect.nullifiers = processedTx!.txEffect.nullifiers;
    txEffect.privateLogs = processedTx!.txEffect.privateLogs;
    txEffect.publicLogs = processedTx!.txEffect.publicLogs;
    txEffect.publicDataWrites = processedTx!.txEffect.publicDataWrites;

    txEffect.txHash = new TxHash(new Fr(blockNumber));

    // TXE blocks carry no L1-to-L2 messages, so the message tree is left unadvanced.

    const l2Block = await makeTXEBlock(forkedWorldTrees, globals, [txEffect]);

    await this.stateMachine.handleL2Block(l2Block);

    return { returnValues: executionResult.returnValues ?? [], offchainEffects };
  }

  async publicCallNewFlow(
    from: AztecAddress | undefined,
    targetContractAddress: AztecAddress,
    calldata: Fr[],
    isStaticCall: boolean,
    gasSettings: GasSettings,
  ) {
    const anchorBlockHeader = await this.stateMachine.anchorBlockStore.getBlockHeader();
    const anchoredContractData = new AnchoredContractData(
      this.contractStore,
      this.stateMachine.contractClassService,
      anchorBlockHeader,
    );

    this.logger.verbose(
      `Executing public function ${await anchoredContractData.getDebugFunctionName(targetContractAddress, FunctionSelector.fromField(calldata[0]))}@${targetContractAddress} isStaticCall=${isStaticCall}`,
    );

    const blockNumber = await this.getNextBlockNumber();

    const txContext = new TxContext(this.chainId, this.version, gasSettings);

    const calldataHash = await computeCalldataHash(calldata);
    const calldataHashedValues = new HashedValues(calldata, calldataHash);

    const globals = makeGlobalVariables();
    globals.blockNumber = blockNumber;
    globals.timestamp = this.nextBlockTimestamp;
    globals.chainId = this.chainId;
    globals.version = this.version;
    globals.gasFees = GasFees.empty();

    await using forkedWorldTrees = await this.stateMachine.synchronizer.nativeWorldStateService.fork();

    const bindings2 = this.logger.getBindings();
    const contractsDB = new PublicContractsDB(
      new TXEPublicContractDataSource(blockNumber, this.contractStore),
      bindings2,
    );
    const guardedMerkleTrees = new GuardedMerkleTreeOperations(forkedWorldTrees);
    const config = PublicSimulatorConfig.from({
      skipFeeEnforcement: true,
      collectDebugLogs: true,
      collectHints: false,
      collectStatistics: false,
      collectCallMetadata: true,
    });
    // The AVM simulator reads this fork's contracts DB, scoped by fork id, for each simulation.
    const forkId2 = forkedWorldTrees.getRevision().forkId;
    const simulator = new PublicTxSimulator(
      this.stateMachine.synchronizer.avmSimulator,
      globals,
      contractsDB,
      forkId2,
      config,
      bindings2,
    );
    const processor = new PublicProcessor(
      globals,
      guardedMerkleTrees,
      contractsDB,
      simulator,
      new TestDateProvider(),
      undefined,
      createLogger('simulator:public-processor', bindings2),
    );

    // We're simulating a scenario in which private execution immediately enqueues a public call and halts. The private
    // kernel init would in this case inject a nullifier with the transaction request hash as a non-revertible
    // side-effect, which the AVM then expects to exist in order to use it as the nonce generator when siloing notes as
    // unique.
    const nonRevertibleAccumulatedData = PrivateToPublicAccumulatedData.empty();
    nonRevertibleAccumulatedData.nullifiers[0] = getSingleTxBlockRequestHash(blockNumber);

    // The enqueued public call itself we make be revertible so that the public execution is itself revertible, as tests
    // may require producing reverts.
    const revertibleAccumulatedData = PrivateToPublicAccumulatedData.empty();
    revertibleAccumulatedData.publicCallRequests[0] = new PublicCallRequest(
      from ?? AztecAddress.NULL_MSG_SENDER,
      targetContractAddress,
      isStaticCall,
      calldataHash,
    );

    const inputsForPublic = new PartialPrivateTailPublicInputsForPublic(
      nonRevertibleAccumulatedData,
      revertibleAccumulatedData,
      PublicCallRequest.empty(),
    );

    const constantData = new TxConstantData(anchorBlockHeader, txContext, Fr.zero(), Fr.zero());

    const txData = new PrivateKernelTailCircuitPublicInputs(
      constantData,
      /*gasUsed=*/ new Gas(0, 0),
      /*feePayer=*/ AztecAddress.zero(),
      /*expirationTimestamp=*/ 0n,
      inputsForPublic,
      undefined,
    );

    const tx = await Tx.create({
      data: txData,
      chonkProof: ChonkProof.empty(),
      contractClassLogFields: [],
      publicFunctionCalldata: [calldataHashedValues],
    });

    let checkpoint;
    if (isStaticCall) {
      checkpoint = await ForkCheckpoint.new(forkedWorldTrees);
    }

    const results = await processor.process([tx]);

    const [processedTx] = results[0];
    const failedTxs = results[1];

    if (failedTxs.length !== 0) {
      throw new Error(`Public execution has failed: ${failedTxs[0].error}`);
    } else if (!processedTx.revertCode.isOK()) {
      if (processedTx.revertReason) {
        try {
          await enrichPublicSimulationError(
            processedTx.revertReason,
            this.contractStore,
            this.stateMachine.contractClassService,
            anchorBlockHeader,
            this.logger,
          );
          // eslint-disable-next-line no-empty
        } catch {}
        throw new Error(`Contract execution has reverted: ${processedTx.revertReason.getMessage()}`);
      } else {
        throw new Error('Contract execution has reverted');
      }
    }

    const returnValues = results[3][0].values;

    if (isStaticCall) {
      await checkpoint!.revert();
      return returnValues ?? [];
    }

    const txEffect = TxEffect.empty();

    txEffect.noteHashes = processedTx!.txEffect.noteHashes;
    txEffect.nullifiers = processedTx!.txEffect.nullifiers;
    txEffect.privateLogs = processedTx!.txEffect.privateLogs;
    txEffect.publicLogs = processedTx!.txEffect.publicLogs;
    txEffect.publicDataWrites = processedTx!.txEffect.publicDataWrites;

    txEffect.txHash = new TxHash(new Fr(blockNumber));

    // TXE blocks carry no L1-to-L2 messages, so the message tree is left unadvanced.

    const l2Block = await makeTXEBlock(forkedWorldTrees, globals, [txEffect]);

    await this.stateMachine.handleL2Block(l2Block);

    return returnValues ?? [];
  }

  async executeUtilityFunction(
    from: AztecAddress | undefined,
    targetContractAddress: AztecAddress,
    functionSelector: FunctionSelector,
    args: Fr[],
    scopes: AztecAddress[],
    changeSetId: ChangeSetId,
    authorizedUtilityCallTargets: AztecAddress[],
  ) {
    const blockHeader = await this.stateMachine.anchorBlockStore.getBlockHeader();
    const anchoredContractData = new AnchoredContractData(
      this.contractStore,
      this.stateMachine.contractClassService,
      blockHeader,
    );

    const artifact = await anchoredContractData.getFunctionArtifact(targetContractAddress, functionSelector);
    if (!artifact) {
      throw new Error(`Cannot call ${functionSelector} as there is no artifact found at ${targetContractAddress}.`);
    }

    // Sync notes before executing utility function to discover notes from previous transactions
    await this.stateMachine.contractSyncService.ensureContractSynced({
      contract: targetContractAddress,
      functionToInvokeAfterSync: functionSelector,
      utilityExecutor: async (call, execScopes) => {
        await this.executeUtilityCall(call, { scopes: execScopes, changeSetId });
      },
      anchorBlockHeader: blockHeader,
      changeSetId,
      scopes,
      triggeredBy: undefined,
    });

    const call = FunctionCall.from({
      name: artifact.name,
      to: targetContractAddress,
      selector: functionSelector,
      type: FunctionType.UTILITY,
      hideMsgSender: false,
      isStatic: false,
      args,
    });

    return this.executeUtilityCall(call, {
      from,
      scopes,
      changeSetId,
      authorizedUtilityCallTargets,
    });
  }

  private async executeUtilityCall(
    call: FunctionCall,
    {
      from = AztecAddress.NULL_MSG_SENDER,
      scopes,
      changeSetId,
      authorizedUtilityCallTargets = [],
    }: {
      from?: AztecAddress;
      scopes: AztecAddress[];
      changeSetId: ChangeSetId;
      authorizedUtilityCallTargets?: AztecAddress[];
    },
  ): Promise<Fr[]> {
    const anchorBlockHeader = await this.stateMachine.anchorBlockStore.getBlockHeader();
    const anchoredContractData = new AnchoredContractData(
      this.contractStore,
      this.stateMachine.contractClassService,
      anchorBlockHeader,
    );

    const entryPointArtifact = await anchoredContractData.getFunctionArtifactWithDebugMetadata(call.to, call.selector);
    if (!entryPointArtifact) {
      throw new Error(`Cannot run function ${call.selector} on ${call.to}: the contract is not registered.`);
    }
    if (entryPointArtifact.functionType !== FunctionType.UTILITY) {
      throw new Error(`Cannot run ${entryPointArtifact.functionType} function as utility`);
    }

    this.logger.verbose(`Executing utility function ${entryPointArtifact.name}`, {
      contract: call.to,
      selector: call.selector,
    });

    try {
      const simulator = new WASMSimulator();
      const utilityExecutor = async (syncCall: FunctionCall, execScopes: AztecAddress[]) => {
        await this.executeUtilityCall(syncCall, { scopes: execScopes, changeSetId });
      };
      const calleeEphemeralArrayService = new EphemeralArrayService();
      const oracle = new UtilityExecutionOracle({
        callContext: CallContext.from({
          msgSender: from,
          contractAddress: call.to,
          functionSelector: call.selector,
          isStaticCall: true,
        }),
        authWitnesses: [],
        capsules: [],
        anchorBlockHeader,
        anchoredContractData,
        keyStore: this.keyStore,
        addressStore: this.addressStore,
        aztecNode: this.stateMachine.node,
        ...this.buildServices(anchorBlockHeader, scopes, changeSetId),
        txResolver: this.stateMachine.txResolver,
        contractSyncService: this.stateMachine.contractSyncService,
        changeSetId,
        noteCache: undefined,
        scopes,
        simulator,
        hooks: composeHooks({
          authorizeUtilityCall: this.buildAuthorizeUtilityCallHook('utility', authorizedUtilityCallTargets),
        }),
        utilityExecutor,
        // Execution-tree root (top-level utility run or contract sync): own store; nested frames inherit it.
        transientArrayService: new TransientArrayService(),
        ephemeralArrayService: calleeEphemeralArrayService,
      });
      // The test's top level passes and receives ephemeral arrays in its own store.
      const args = copyEphemeralArrays(
        getParameterTypes(entryPointArtifact),
        call.args,
        this.ephemeralArrayService,
        calleeEphemeralArrayService,
      );
      // Running utility functions of protocol contracts is not currently supported: the callback is built without a
      // contract address, so it does not serve the protocol oracles.
      const acirExecutionResult = await simulator
        .executeUserCircuit(toACVMWitness(0, args), entryPointArtifact, buildACIRCallback(oracle))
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

      this.logger.verbose(`Utility execution for ${call.to}.${call.selector} completed`);
      return copyEphemeralArrays(
        getReturnTypes(entryPointArtifact),
        witnessMapToFields(acirExecutionResult.returnWitness),
        calleeEphemeralArrayService,
        this.ephemeralArrayService,
      );
    } catch (err) {
      throw createSimulationError(err instanceof Error ? err : new Error('Unknown error during utility execution'));
    }
  }

  close(): {
    nextBlockTimestamp: bigint;
    authwits: Map<string, AuthWitness>;
    messagingSecretStrategies: TXEMessagingSecretStrategies;
    authorizeAllUtilityCallTargets: boolean;
    signInteractiveHandshakes: boolean;
  } {
    this.logger.debug('Exiting Top Level Context');
    return {
      nextBlockTimestamp: this.nextBlockTimestamp,
      authwits: this.authwits,
      messagingSecretStrategies: this.messagingSecretStrategies,
      authorizeAllUtilityCallTargets: this.authorizeAllUtilityCallTargets,
      signInteractiveHandshakes: this.signInteractiveHandshakes,
    };
  }

  private async getLastBlockNumber(): Promise<BlockNumber> {
    const block = await this.stateMachine.node.getBlock('latest');
    return block ? block.header.globalVariables.blockNumber : BlockNumber.ZERO;
  }

  /**
   * The services that an oracle accesses the stores through during a single run. They are limited to `scopes`, anchored
   * at `anchorBlockHeader`, and stage their writes in `changeSetId`, so each run needs its own.
   */
  private buildServices(anchorBlockHeader: BlockHeader, scopes: AztecAddress[], changeSetId: ChangeSetId) {
    return {
      noteService: new NoteService(this.noteStore, this.stateMachine.node, anchorBlockHeader, scopes, changeSetId),
      capsuleService: new CapsuleService(this.capsuleStore, scopes, changeSetId),
      factService: new FactService(this.factStore, this.stateMachine.l2TipsProvider, scopes, changeSetId),
      logService: new LogService(
        this.stateMachine.node,
        anchorBlockHeader,
        this.stateMachine.l2TipsProvider,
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

  private buildAuthorizeUtilityCallHook(
    callerContext: 'private' | 'private view' | 'utility',
    authorizedTargets: AztecAddress[],
  ): ExecutionHooks['authorizeUtilityCall'] | undefined {
    if (this.authorizeAllUtilityCallTargets) {
      return authorizeAllUtilityCallsHook;
    }
    if (authorizedTargets.length === 0) {
      return undefined;
    }
    return req =>
      Promise.resolve({
        authorized: req.callerContext === callerContext && authorizedTargets.some(t => t.equals(req.target)),
      });
  }
}

/**
 * An `authorizeUtilityCall` hook that authorizes every cross-contract utility call.
 *
 * Backs the `aztec_txe_setAuthorizeAllUtilityCallTargets` oracle.
 */
export const authorizeAllUtilityCallsHook: NonNullable<ExecutionHooks['authorizeUtilityCall']> = () =>
  Promise.resolve({ authorized: true });

/**
 * Collaborators and session-scoped values a {@link TXEOracleTopLevelContext} owns. Passed as a single object so that
 * call sites name each dependency instead of relying on positional order.
 */
type TXEOracleTopLevelContextCtorArgs = {
  stateMachine: TXEStateMachine;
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
  nextBlockTimestamp: bigint;
  chainId: Fr;
  version: Fr;
  authwits: Map<string, AuthWitness>;
  messagingSecretStrategies: TXEMessagingSecretStrategies;
  authorizeAllUtilityCallTargets: boolean;
  signInteractiveHandshakes: boolean;
  /** Holds the ephemeral arrays of the test's top level. */
  ephemeralArrayService: EphemeralArrayService;
  artifactResolver: TXEArtifactResolver;
  rootPath: string;
  packageName: string;
};
