import { ARCHIVE_HEIGHT, DomainSeparator, NOTE_HASH_TREE_HEIGHT } from '@aztec-labs/constants';
import { BlockNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { times } from '@aztec-labs/foundation/collection';
import { Grumpkin } from '@aztec-labs/foundation/crypto/grumpkin';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { randomBytes } from '@aztec-labs/foundation/crypto/random';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { GrumpkinScalar, Point } from '@aztec-labs/foundation/curves/grumpkin';
import { MembershipWitness } from '@aztec-labs/foundation/trees';
import type { KeyStore } from '@aztec-labs/key-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { NestedUtilityContractArtifact } from '@aztec-labs/noir-test-contracts.js/NestedUtility';
import { StatefulTestContractArtifact } from '@aztec-labs/noir-test-contracts.js/StatefulTest';
import { type CircuitSimulator, WASMSimulator, toACVMField, toACVMWitness } from '@aztec-labs/simulator/client';
import { getStandardContracts } from '@aztec-labs/standard-contracts';
import {
  type ContractArtifact,
  EventSelector,
  FunctionCall,
  FunctionSelector,
  FunctionType,
  abiTypeSize,
  encodeArguments,
  getFunctionArtifactByName,
  getFunctionReturnType,
} from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash, type L2TipsProvider } from '@aztec-labs/stdlib/block';
import {
  CompleteAddress,
  type ContractInstanceWithAddress,
  computeContractAddressFromInstance,
} from '@aztec-labs/stdlib/contract';
import {
  computePrivateEventCommitment,
  computeUniqueNoteHash,
  siloNoteHash,
  siloNullifier,
} from '@aztec-labs/stdlib/hash';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import {
  KEM_ENCAPSULATION_SEED_SIZE_IN_BYTES,
  KemCiphertext,
  KemPublicKey,
  P521PublicKey,
  P521_ECDH_SEED_SIZE_IN_BYTES,
  type PostQuantumPublicKey,
  PublicKeys,
  deriveKeys,
  deriveP521SharedSecret,
  derivePostQuantumKeyPair,
  mlKemDecapsulate,
  mlKemEncapsulate,
  p521Ecdh,
} from '@aztec-labs/stdlib/keys';
import {
  MessagingSecret,
  OnchainDeliveryMode,
  SiloedTag,
  computeAppSiloedHybridSharedSecret,
  computeHybridSharedSecret,
} from '@aztec-labs/stdlib/logs';
import { Comparator, Note, NoteDao, NoteStatus } from '@aztec-labs/stdlib/note';
import { makeL2Tips, randomContractInstanceWithAddress } from '@aztec-labs/stdlib/testing';
import {
  BlockHeader,
  CallContext,
  Capsule,
  DroppedTxReceipt,
  GlobalVariables,
  MinedTxReceipt,
  TxEffect,
  TxExecutionResult,
  TxHash,
  TxStatus,
} from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import { createCipheriv } from 'crypto';
import { mock } from 'jest-mock-extended';
import type { _MockProxy } from 'jest-mock-extended/lib/Mock.js';

import type { ContractClassService } from '../../contract/contract_class_service.js';
import type { ContractSyncService } from '../../contract/contract_sync_service.js';
import type { UtilityCallAuthorizationRequest } from '../../hooks/authorize_utility_call.js';
import { TxResolverService } from '../../messages/tx_resolver_service.js';
import { createPxeCaches } from '../../pxe_caches.js';
import type { AddressStore } from '../../storage/address_store/address_store.js';
import type { CapsuleStore } from '../../storage/capsule_store/capsule_store.js';
import type { ContractStore } from '../../storage/contract_store/contract_store.js';
import { FactStore } from '../../storage/fact_store/index.js';
import { type BlockReference, type FactScope, OriginBlockState } from '../../storage/fact_store/index.js';
import type { NoteStore } from '../../storage/note_store/note_store.js';
import type { PrivateEventStore } from '../../storage/private_event_store/private_event_store.js';
import type { MessagingSecretSourcesStore } from '../../storage/tagging_store/messaging_secret_sources_store.js';
import type { RecipientTaggingStore } from '../../storage/tagging_store/recipient_tagging_store.js';
import type { SenderTaggingStore } from '../../storage/tagging_store/sender_tagging_store.js';
import { STREAM_KINDS } from '../../test_utils.js';
import { AnchoredContractData } from '../anchored_contract_data.js';
import { buildServices } from '../build_services.js';
import { ContractFunctionSimulator } from '../contract_function_simulator.js';
import { EphemeralArrays } from '../execution_state/ephemeral_arrays.js';
import { PendingNotes } from '../execution_state/pending_notes.js';
import { TransientArrays } from '../execution_state/transient_arrays.js';
import { BoundedVec } from '../noir-structs/bounded_vec.js';
import { encodeBytesAsFields } from '../noir-structs/bytes_as_fields.js';
import type { EmbeddedCurvePoint } from '../noir-structs/embedded_curve_point.js';
import { EphemeralArray } from '../noir-structs/ephemeral_array.js';
import { EventValidationRequest } from '../noir-structs/event_validation_request.js';
import type { NoteData } from '../noir-structs/note_data.js';
import { NoteValidationRequest } from '../noir-structs/note_validation_request.js';
import { Option } from '../noir-structs/option.js';
import type { ProvidedSecret } from '../noir-structs/provided_secret.js';
import { SortOrder } from '../pick_notes.js';
import { ORACLE_REGISTRY } from './oracle_registry.js';
import { FACT } from './oracle_type_mappings.js';
import { UtilityExecutionOracle, type UtilityExecutionOracleArgs } from './utility_execution_oracle.js';

const standardContracts = await getStandardContracts();

describe('Utility Execution test suite', () => {
  const simulator = new WASMSimulator();

  let contractStore: ReturnType<typeof mock<ContractStore>>;
  let contractClassService: ReturnType<typeof mock<ContractClassService>>;
  let noteStore: ReturnType<typeof mock<NoteStore>>;
  let keyStore: ReturnType<typeof mock<KeyStore>>;
  let addressStore: ReturnType<typeof mock<AddressStore>>;
  let aztecNode: ReturnType<typeof mock<AztecNode>>;
  let senderTaggingStore: ReturnType<typeof mock<SenderTaggingStore>>;
  let recipientTaggingStore: ReturnType<typeof mock<RecipientTaggingStore>>;
  let messagingSecretSourcesStore: ReturnType<typeof mock<MessagingSecretSourcesStore>>;
  let capsuleStore: ReturnType<typeof mock<CapsuleStore>>;
  let factStore: FactStore;
  let privateEventStore: ReturnType<typeof mock<PrivateEventStore>>;
  let contractSyncService: ReturnType<typeof mock<ContractSyncService>>;
  let l2TipsStore: ReturnType<typeof mock<L2TipsProvider>>;
  let txResolver: TxResolverService;
  let acirSimulator: ContractFunctionSimulator;
  let owner: AztecAddress;
  let ownerCompleteAddress: CompleteAddress;
  let anchorBlockHeader: BlockHeader;
  const ownerSecretKey = Fr.fromHexString('2dcc5485a58316776299be08c78fa3788a1a7961ae30dc747fb1be17692a8d32');

  const buildNote = (amount: bigint) => {
    return new Note([new Fr(amount)]);
  };

  beforeEach(async () => {
    contractStore = mock<ContractStore>();
    contractClassService = mock<ContractClassService>();
    contractClassService.getCurrentClassId.mockResolvedValue(new Fr(42));
    noteStore = mock<NoteStore>();
    keyStore = mock<KeyStore>();
    addressStore = mock<AddressStore>();
    aztecNode = mock<AztecNode>();
    senderTaggingStore = mock<SenderTaggingStore>();
    recipientTaggingStore = mock<RecipientTaggingStore>();
    messagingSecretSourcesStore = mock<MessagingSecretSourcesStore>();
    capsuleStore = mock<CapsuleStore>();
    factStore = new FactStore(await openTmpStore('utility-exec-fact-test'));
    factStore.beginChangeSet('test-change-set-id');
    privateEventStore = mock<PrivateEventStore>();
    contractSyncService = mock<ContractSyncService>();
    l2TipsStore = mock<L2TipsProvider>();
    txResolver = new TxResolverService(aztecNode);
    anchorBlockHeader = BlockHeader.random();
    senderTaggingStore.getLastFinalizedIndex.mockResolvedValue(undefined);
    senderTaggingStore.getLastUsedIndex.mockResolvedValue(undefined);
    senderTaggingStore.getPendingTxs.mockResolvedValue([]);
    senderTaggingStore.storePendingIndexes.mockResolvedValue();
    messagingSecretSourcesStore.getSenders.mockResolvedValue([]);
    messagingSecretSourcesStore.getSharedSecretsForRecipient.mockResolvedValue([]);

    l2TipsStore.getL2Tips.mockResolvedValue(makeL2Tips(anchorBlockHeader.globalVariables.blockNumber));
    aztecNode.getPrivateLogsByTags.mockImplementation(query => Promise.resolve(query.tags.map(() => [])));

    acirSimulator = new ContractFunctionSimulator({
      contractStore,
      contractClassService,
      noteStore,
      keyStore,
      addressStore,
      aztecNode,
      l2TipsStore,
      senderTaggingStore,
      recipientTaggingStore,
      messagingSecretSourcesStore,
      caches: createPxeCaches(),
      capsuleStore,
      factStore,
      privateEventStore,
      simulator,
      contractSyncService,
      txResolver,
    });

    const ownerPartialAddress = Fr.random();
    ownerCompleteAddress = await CompleteAddress.fromSecretKeyAndPartialAddress(ownerSecretKey, ownerPartialAddress);
    owner = ownerCompleteAddress.address;

    // Derive keys to get the incoming viewing and tagging secret keys
    const { masterIncomingViewingSecretKey: ownerIvskM, masterTaggingSecretKey: ownerTskM } =
      await deriveKeys(ownerSecretKey);

    keyStore.getAccounts.mockResolvedValue([owner]);
    keyStore.hasAccount.mockImplementation((account: AztecAddress) => Promise.resolve(account.equals(owner)));
    keyStore.getMasterTaggingSecretKey.mockImplementation((account: AztecAddress) => {
      if (account.equals(owner)) {
        return Promise.resolve(ownerTskM);
      }
      throw new Error(`Unknown account ${account}`);
    });

    // Mock getMasterIncomingViewingSecretKey to return a valid scalar
    // This is needed when LogService tries to compute directional messaging secrets
    keyStore.getMasterIncomingViewingSecretKey.mockImplementation((address: AztecAddress) => {
      if (address.equals(owner)) {
        return Promise.resolve(ownerIvskM);
      }
      // Return a default value for any other address
      return Promise.resolve(GrumpkinScalar.random());
    });

    // Like the real AddressStore, resolve undefined for addresses never registered via registerAccount.
    addressStore.getCompleteAddress.mockImplementation((account: AztecAddress) => {
      return Promise.resolve(account.equals(owner) ? ownerCompleteAddress : undefined);
    });
  });

  it('should run the summed_values function on StatefulTestContractArtifact', async () => {
    const artifact = {
      ...StatefulTestContractArtifact.functions.find(f => f.name === 'summed_values')!,
      contractName: StatefulTestContractArtifact.name,
    };

    const notes: Note[] = [...Array(5).fill(buildNote(1n)), ...Array(2).fill(buildNote(2n))];

    // The initializer nullifier check requires the instance to be a valid preimage of the contract address, so we
    // can't use a random contract address here.
    const instanceFields = {
      version: 2 as const,
      salt: Fr.random(),
      deployer: await AztecAddress.random(),
      currentContractClassId: new Fr(42),
      originalContractClassId: new Fr(42),
      initializationHash: Fr.random(),
      immutablesHash: Fr.random(),
      publicKeys: await PublicKeys.random(),
    };
    const contractAddress = await computeContractAddressFromInstance(instanceFields);

    aztecNode.getPublicStorageAt.mockResolvedValue(Fr.ZERO);
    // The init check looks up the settled initialization nullifier with findLeavesIndexes.
    aztecNode.findLeavesIndexes.mockImplementation((_referenceBlock, _treeId, leaves) =>
      Promise.resolve(leaves.map(() => ({ data: 1n, l2BlockNumber: BlockNumber(1), l2BlockHash: BlockHash.random() }))),
    );
    contractStore.getFunctionArtifact.mockResolvedValue(artifact);
    contractStore.getContractInstance.mockResolvedValue({
      ...instanceFields,
      address: contractAddress,
    } as ContractInstanceWithAddress);
    contractStore.getFunctionArtifactWithDebugMetadata.mockImplementation(async (address, selector) => {
      const artifact = await contractStore.getFunctionArtifact(address, selector);
      if (!artifact) {
        throw new Error(`Function not found: ${selector.toString()} in contract ${address}`);
      }
      return { ...artifact, debug: undefined };
    });
    noteStore.getNotes.mockResolvedValue(
      notes.map(
        note =>
          new NoteDao(
            note,
            contractAddress,
            owner,
            Fr.random(),
            Fr.random(),
            Fr.random(),
            Fr.random(),
            Fr.random(),
            TxHash.random(),
            anchorBlockHeader.getBlockNumber(),
            BlockHash.random().toString(),
            0,
            0,
          ),
      ),
    );

    capsuleStore.getCapsule.mockImplementation((_, __) => Promise.resolve(null));

    const execRequest = FunctionCall.from({
      name: artifact.name,
      to: contractAddress,
      selector: FunctionSelector.empty(),
      type: FunctionType.UTILITY,
      hideMsgSender: false,
      isStatic: false,
      args: encodeArguments(artifact, [owner]),
      returnType: getFunctionReturnType(artifact),
    });

    const { result, offchainEffects } = await acirSimulator.runUtility(
      execRequest,
      [],
      anchorBlockHeader,
      [],
      'test-change-set-id',
    );

    expect(result).toEqual([new Fr(9)]);
    expect(offchainEffects).toEqual([]);
  }, 30_000);

  it('WASM simulator supports N-way concurrent utility execution', async () => {
    // Fires N concurrent runUtility calls through the shared WASMSimulator instance. Each call runs its own ACIR
    // execution with its own oracle, but they all funnel through the same `executeUserCircuit` entry point and
    // therefore the same Wasm module. If the underlying noir-acvm_js binding cannot handle overlapping executions,
    // concurrent calls can corrupt each other's witness maps: we'd expect crashes, rejections, or wrong sums.
    //
    // This guards the parallelization in ContractSyncService (MAX_CONCURRENT_SCOPE_SYNCS = 5), which is the first
    // code path to run multiple utility ACIR calls simultaneously. N is set to 10 so we test twice the production
    // cap to catch issues that would only surface at higher concurrency.
    const N = 10;
    const artifact = {
      ...StatefulTestContractArtifact.functions.find(f => f.name === 'summed_values')!,
      contractName: StatefulTestContractArtifact.name,
    };

    const notes: Note[] = [...Array(5).fill(buildNote(1n)), ...Array(2).fill(buildNote(2n))];
    const expectedSum = new Fr(9);

    const instanceFields = {
      version: 2 as const,
      salt: Fr.random(),
      deployer: await AztecAddress.random(),
      currentContractClassId: new Fr(42),
      originalContractClassId: new Fr(42),
      initializationHash: Fr.random(),
      immutablesHash: Fr.random(),
      publicKeys: await PublicKeys.random(),
    };
    const contractAddress = await computeContractAddressFromInstance(instanceFields);

    aztecNode.getPublicStorageAt.mockResolvedValue(Fr.ZERO);
    aztecNode.findLeavesIndexes.mockImplementation((_referenceBlock, _treeId, leaves) =>
      Promise.resolve(leaves.map(() => ({ data: 1n, l2BlockNumber: BlockNumber(1), l2BlockHash: BlockHash.random() }))),
    );
    contractStore.getFunctionArtifact.mockResolvedValue(artifact);
    contractStore.getContractInstance.mockResolvedValue({
      ...instanceFields,
      address: contractAddress,
    } as ContractInstanceWithAddress);
    contractStore.getFunctionArtifactWithDebugMetadata.mockImplementation(async (address, selector) => {
      const artifact = await contractStore.getFunctionArtifact(address, selector);
      if (!artifact) {
        throw new Error(`Function not found: ${selector.toString()} in contract ${address}`);
      }
      return { ...artifact, debug: undefined };
    });
    noteStore.getNotes.mockResolvedValue(
      notes.map(
        note =>
          new NoteDao(
            note,
            contractAddress,
            owner,
            Fr.random(),
            Fr.random(),
            Fr.random(),
            Fr.random(),
            Fr.random(),
            TxHash.random(),
            anchorBlockHeader.getBlockNumber(),
            BlockHash.random().toString(),
            0,
            0,
          ),
      ),
    );
    capsuleStore.getCapsule.mockImplementation((_, __) => Promise.resolve(null));

    const execRequest = FunctionCall.from({
      name: artifact.name,
      to: contractAddress,
      selector: FunctionSelector.empty(),
      type: FunctionType.UTILITY,
      hideMsgSender: false,
      isStatic: false,
      args: encodeArguments(artifact, [owner]),
      returnType: getFunctionReturnType(artifact),
    });

    const results = await Promise.all(
      times(N, i => acirSimulator.runUtility(execRequest, [], anchorBlockHeader, [], `reentrance-change set-${i}`)),
    );

    expect(results).toHaveLength(N);
    for (const { result } of results) {
      expect(result).toEqual([expectedSum]);
    }
  }, 60_000);

  describe('UtilityExecutionOracle', () => {
    let contractAddress: AztecAddress;
    let utilityExecutionOracle: UtilityExecutionOracle;
    const syncedBlockNumber = 100;

    let scope: AztecAddress;

    beforeEach(async () => {
      contractAddress = await AztecAddress.random();
      anchorBlockHeader = BlockHeader.empty({
        globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(syncedBlockNumber) }),
      });

      scope = await AztecAddress.random();

      utilityExecutionOracle = makeOracle({ contractAddress, scopes: [scope] });
    });

    const makeTxEffect = (txHash: TxHash) => TxEffect.from({ ...TxEffect.empty(), txHash });
    const makeMinedReceipt = (
      txHash: TxHash,
      txEffect = makeTxEffect(txHash),
      blockNumber = BlockNumber(syncedBlockNumber),
    ) =>
      new MinedTxReceipt(
        txHash,
        TxStatus.FINALIZED,
        TxExecutionResult.SUCCESS,
        0n,
        BlockHash.random(),
        blockNumber,
        SlotNumber(1),
        0,
        EpochNumber(1),
        txEffect,
      );

    describe('Respects synced block number', () => {
      it('throws when getting block for future block number', async () => {
        await expect(utilityExecutionOracle.getBlockHeader(BlockNumber(syncedBlockNumber + 1))).rejects.toThrow(
          `Block number ${syncedBlockNumber + 1} is higher than current block ${syncedBlockNumber}`,
        );
      });
    });

    describe('capsules', () => {
      it('forwards scope to the capsule service', async () => {
        const slot = Fr.random();
        const srcSlot = Fr.random();
        const dstSlot = Fr.random();
        const capsule = [Fr.random()];

        capsuleStore.getCapsule.mockResolvedValueOnce(capsule);

        await utilityExecutionOracle.setCapsule(contractAddress, slot, capsule, scope);
        await utilityExecutionOracle.getCapsule(contractAddress, slot, capsule.length, scope);
        await utilityExecutionOracle.deleteCapsule(contractAddress, slot, scope);
        await utilityExecutionOracle.copyCapsule(contractAddress, srcSlot, dstSlot, 1, scope);

        expect(capsuleStore.setCapsule).toHaveBeenCalledWith(
          contractAddress,
          slot,
          capsule,
          'test-change-set-id',
          scope,
        );
        expect(capsuleStore.getCapsule).toHaveBeenCalledWith(contractAddress, slot, 'test-change-set-id', scope);
        expect(capsuleStore.deleteCapsule).toHaveBeenCalledWith(contractAddress, slot, 'test-change-set-id', scope);
        expect(capsuleStore.copyCapsule).toHaveBeenCalledWith(
          contractAddress,
          srcSlot,
          dstSlot,
          1,
          'test-change-set-id',
          scope,
        );
      });

      it('loads transient capsules by scope', async () => {
        const scope = await AztecAddress.random();
        const slot = Fr.random();
        const transientGlobal = [Fr.random()];
        const transientScoped = [Fr.random()];
        const persisted = [Fr.random()];

        utilityExecutionOracle = makeOracle({
          contractAddress,
          scopes: [scope],
          capsules: [
            new Capsule(contractAddress, slot, transientGlobal),
            new Capsule(contractAddress, slot, transientScoped, scope),
          ],
        });

        capsuleStore.getCapsule.mockResolvedValueOnce(persisted);

        const globalResult = await utilityExecutionOracle.getCapsule(contractAddress, slot, 1, AztecAddress.ZERO);
        expect(globalResult.value!).toEqual(transientGlobal);

        const globalAgain = await utilityExecutionOracle.getCapsule(contractAddress, slot, 1, AztecAddress.ZERO);
        expect(globalAgain.value!).toEqual(transientGlobal);

        const scopedResult = await utilityExecutionOracle.getCapsule(contractAddress, slot, 1, scope);
        expect(scopedResult.value!).toEqual(transientScoped);
      });
    });

    describe('invalidateContractSyncCache', () => {
      it('throws when contract address does not match', async () => {
        const otherAddress = await AztecAddress.random();
        const scope = await AztecAddress.random();
        expect(() =>
          utilityExecutionOracle.setContractSyncCacheInvalid(
            otherAddress,
            BoundedVec.from({ data: [scope], maxLength: 1 }),
          ),
        ).toThrow(`Contract ${contractAddress} cannot invalidate sync cache of ${otherAddress}`);
        expect(contractSyncService.invalidateContractForScopes).not.toHaveBeenCalled();
      });

      it('invalidates cache for the given scopes', async () => {
        const scopeA = await AztecAddress.random();
        const scopeB = await AztecAddress.random();
        utilityExecutionOracle.setContractSyncCacheInvalid(
          contractAddress,
          BoundedVec.from({ data: [scopeA, scopeB], maxLength: 2 }),
        );
        expect(contractSyncService.invalidateContractForScopes).toHaveBeenCalledWith(contractAddress, [scopeA, scopeB]);
      });
    });

    // Pins the production oracle's preauthorized cross-contract utility calls to the standard registries: only the calls
    // listed for each registry are allowed without a hook, everything else is denied.
    describe('cross-contract utility authorization', () => {
      const prepareNestedUtilityCall = async (
        targetContractAddress: AztecAddress,
        contractArtifact: ContractArtifact,
        functionName: string,
      ) => {
        const functionArtifact = {
          ...getFunctionArtifactByName(contractArtifact, functionName),
          contractName: contractArtifact.name,
        };
        const selector = await FunctionSelector.fromNameAndParameters(functionName, functionArtifact.parameters);
        const callerInstance = await randomContractInstanceWithAddress({}, contractAddress);
        const targetInstance = await randomContractInstanceWithAddress({}, targetContractAddress);

        contractStore.getFunctionArtifactWithDebugMetadata.mockResolvedValue(functionArtifact);
        // Returns zeroes in place of the function's return value, which the oracle reads to copy ephemeral arrays.
        const returnType = getFunctionReturnType(functionArtifact);
        nestedSimulator.executeUserCircuit.mockResolvedValue({
          partialWitness: new Map(),
          returnWitness: toACVMWitness(
            0,
            times(returnType ? abiTypeSize(returnType) : 0, () => Fr.ZERO),
          ),
        });
        contractStore.getContractInstance.mockImplementation(address => {
          if (address.equals(contractAddress)) {
            return Promise.resolve(callerInstance);
          }
          if (address.equals(targetContractAddress)) {
            return Promise.resolve(targetInstance);
          }
          return Promise.reject(new Error(`Unexpected contract instance lookup for ${address}`));
        });

        return selector;
      };

      const makeNestedSimulator = () => {
        const nestedSimulator = mock<CircuitSimulator>();
        nestedSimulator.executeUserCircuit.mockResolvedValue({ partialWitness: new Map(), returnWitness: new Map() });
        return nestedSimulator;
      };

      let nestedSimulator: ReturnType<typeof makeNestedSimulator>;

      beforeEach(() => {
        nestedSimulator = makeNestedSimulator();
        utilityExecutionOracle = makeOracle({ simulator: nestedSimulator });
      });

      afterEach(() => {
        contractSyncService.ensureContractSynced.mockClear();
        nestedSimulator.executeUserCircuit.mockClear();
      });

      it('gives the authorization hook the contents of each ephemeral array argument', async () => {
        const targetContractAddress = await AztecAddress.random();
        const selector = await prepareNestedUtilityCall(
          targetContractAddress,
          NestedUtilityContractArtifact,
          'push_100_and_sum',
        );
        const ephemeralArrays = new EphemeralArrays();
        const requests: UtilityCallAuthorizationRequest[] = [];
        utilityExecutionOracle = makeOracle({
          simulator: nestedSimulator,
          ephemeralArrays,
          hooks: {
            authorizeUtilityCall: request => {
              requests.push(request);
              return Promise.resolve({ authorized: true });
            },
          },
        });
        const slot = ephemeralArrays.newArray([[new Fr(7)], [new Fr(8)]]);

        await utilityExecutionOracle.callUtilityFunction(targetContractAddress, selector, [slot]);

        expect(requests.map(request => request.args)).toEqual([[new Fr(2), new Fr(7), new Fr(8)]]);
      });

      // The preauthorized calls of each standard contract that has any, mapped to the args each is called with. A version
      // has those of the functions that it declares.
      const preauthorizedCalls = new Map<string, Map<string, Fr[]>>([
        [
          'HandshakeRegistry',
          new Map([
            ['get_incoming_handshakes', [Fr.random()]],
            ['get_outgoing_handshakes', [Fr.random(), Fr.random()]],
            ['get_non_interactive_handshakes', [Fr.random(), Fr.ZERO]],
            ['get_app_siloed_secrets', [Fr.random(), Fr.random()]],
          ]),
        ],
        ['PostQuantumPublicKeyRegistry', new Map([['get_post_quantum_public_key', [Fr.random()]]])],
      ]);

      it.each(
        standardContracts.flatMap(({ artifact, version, address }) =>
          artifact.functions.map(fn => ({ contract: artifact.name, version, name: fn.name, address, artifact })),
        ),
      )(
        'authorizes $name of $contract $version only if it is preauthorized',
        async ({ contract, name, address, artifact }) => {
          const selector = await prepareNestedUtilityCall(address, artifact, name);

          const args = preauthorizedCalls.get(contract)?.get(name);
          if (args) {
            await expect(utilityExecutionOracle.callUtilityFunction(address, selector, args)).resolves.toBeDefined();
            expect(contractSyncService.ensureContractSynced).toHaveBeenCalled();
            expect(nestedSimulator.executeUserCircuit).toHaveBeenCalled();
          } else {
            // The arguments are read before the call is authorized, so they have to match the function's parameters.
            const zeroedArgs = getFunctionArtifactByName(artifact, name).parameters.flatMap(param =>
              times(abiTypeSize(param.type), () => Fr.ZERO),
            );
            await expect(utilityExecutionOracle.callUtilityFunction(address, selector, zeroedArgs)).rejects.toThrow(
              'Cross-contract utility call denied: No authorizeUtilityCall hook configured',
            );
            expect(contractSyncService.ensureContractSynced).not.toHaveBeenCalled();
            expect(nestedSimulator.executeUserCircuit).not.toHaveBeenCalled();
          }
        },
      );
    });

    // `summed_values` asserts that its contract is initialized, then sums the owner's notes. How its initialization
    // check fails and what it returns show which nullifiers and notes a utility function called within a transaction
    // sees.
    describe('utility calls within a transaction', () => {
      const summedValues = {
        ...getFunctionArtifactByName(StatefulTestContractArtifact, 'summed_values'),
        contractName: StatefulTestContractArtifact.name,
      };
      const notesSlot = StatefulTestContractArtifact.storageLayout['notes'].slot;

      let instance: ContractInstanceWithAddress;
      let initializationNullifier: Fr;
      let pendingNotes: PendingNotes;

      const settledNote = (value: bigint, overrides: { siloedNullifier?: Fr; contractAddress?: AztecAddress } = {}) =>
        NoteDao.random({
          note: buildNote(value),
          contractAddress: instance.address,
          owner,
          storageSlot: notesSlot,
          l2BlockNumber: BlockNumber(syncedBlockNumber),
          ...overrides,
        });

      const addPendingNote = (value: bigint, counter: number) =>
        pendingNotes.addNewNote(
          {
            contractAddress: instance.address,
            owner,
            storageSlot: notesSlot,
            randomness: Fr.random(),
            noteNonce: Fr.ZERO,
            note: buildNote(value),
            siloedNullifier: undefined,
            noteHash: Fr.random(),
            isPending: true,
          },
          counter,
        );

      const callSummedValues = async (caller = instance.address) => {
        const oracle = makeOracle({
          contractAddress: caller,
          scopes: [owner],
          pendingNotes,
          hooks: { authorizeUtilityCall: () => Promise.resolve({ authorized: true }) },
        });
        const selector = await FunctionSelector.fromNameAndParameters(summedValues.name, summedValues.parameters);
        return oracle.callUtilityFunction(instance.address, selector, encodeArguments(summedValues, [owner]));
      };

      beforeEach(async () => {
        // The initialization check requires the instance to be a valid preimage of the contract address.
        instance = await randomContractInstanceWithAddress({ contractClassId: new Fr(42) });
        initializationNullifier = await poseidon2HashWithSeparator(
          [instance.address, instance.initializationHash],
          DomainSeparator.PRIVATE_INITIALIZATION_NULLIFIER,
        );
        contractStore.getContractInstance.mockResolvedValue(instance);
        contractStore.getFunctionArtifactWithDebugMetadata.mockResolvedValue(summedValues);
        pendingNotes = new PendingNotes(Fr.ZERO);
      });

      // The initialization check requires a settled initialization nullifier, and fails with `Not initialized` instead
      // when it sees none at all.
      it('sees the nullifiers the transaction emitted', async () => {
        aztecNode.findLeavesIndexes.mockImplementation((_referenceBlock, _treeId, leaves) =>
          Promise.resolve(leaves.map(() => undefined)),
        );
        await pendingNotes.nullifierCreated(instance.address, initializationNullifier);

        await expect(callSummedValues()).rejects.toThrow('Contract initialization is not yet settled');
      });

      it('sees the notes the transaction created, and not the settled notes it nullified', async () => {
        aztecNode.findLeavesIndexes.mockImplementation((_referenceBlock, _treeId, leaves) =>
          Promise.resolve(
            leaves.map(() => ({ data: 1n, l2BlockNumber: BlockNumber(1), l2BlockHash: BlockHash.random() })),
          ),
        );
        const nullifiedSettledValue = 1n;
        const settledValue = 2n;
        const pendingValue = 4n;
        const nullifiedInner = Fr.random();
        noteStore.getNotes.mockResolvedValue([
          await settledNote(nullifiedSettledValue, {
            siloedNullifier: await siloNullifier(instance.address, nullifiedInner),
          }),
          await settledNote(settledValue),
        ]);
        await pendingNotes.nullifyNote(instance.address, nullifiedInner, Fr.ZERO);
        addPendingNote(pendingValue, 1);

        await expect(callSummedValues()).resolves.toEqual([new Fr(settledValue + pendingValue)]);
      });

      it('sees the notes of its own contract, and not those of the contract that called it', async () => {
        aztecNode.findLeavesIndexes.mockImplementation((_referenceBlock, _treeId, leaves) =>
          Promise.resolve(
            leaves.map(() => ({ data: 1n, l2BlockNumber: BlockNumber(1), l2BlockHash: BlockHash.random() })),
          ),
        );
        const caller = await AztecAddress.random();
        const ownValue = 1n;
        const callerValue = 2n;
        const notes = [await settledNote(ownValue), await settledNote(callerValue, { contractAddress: caller })];
        noteStore.getNotes.mockImplementation(filter =>
          Promise.resolve(notes.filter(note => note.contractAddress.equals(filter.contractAddress))),
        );

        await expect(callSummedValues(caller)).resolves.toEqual([new Fr(ownValue)]);
      });
    });

    describe('getPublicKeysAndPartialAddress', () => {
      it('returns the public keys and partial address of an account in scope', async () => {
        const oracle = makeOracle({ scopes: [owner] });

        const { publicKeys, partialAddress } = ownerCompleteAddress;
        await expect(oracle.getPublicKeysAndPartialAddress(owner)).resolves.toEqual(
          Option.some({ publicKeys, partialAddress }),
        );
      });

      it('returns none for a registered account outside the allowed scopes', async () => {
        const oracle = makeOracle({ scopes: [scope] });

        await expect(oracle.getPublicKeysAndPartialAddress(owner)).resolves.toEqual(Option.none());
      });

      it('returns none for an account in scope that is not registered', async () => {
        const oracle = makeOracle({ scopes: [scope] });

        await expect(oracle.getPublicKeysAndPartialAddress(scope)).resolves.toEqual(Option.none());
      });
    });

    describe('getContractInstance', () => {
      const registerInstance = async (address: AztecAddress) => {
        const instance = { ...(await randomContractInstanceWithAddress()), address };
        contractStore.getContractInstance.mockImplementation(requested =>
          Promise.resolve(requested.equals(address) ? instance : undefined),
        );
        return instance;
      };

      it('returns the instance of a contract that is not an account', async () => {
        const instance = await registerInstance(await AztecAddress.random());
        const oracle = makeOracle({ scopes: [scope] });

        await expect(oracle.getContractInstance(instance.address)).resolves.toEqual(instance);
      });

      it('returns the instance of an account in scope', async () => {
        const instance = await registerInstance(owner);
        const oracle = makeOracle({ scopes: [owner] });

        await expect(oracle.getContractInstance(owner)).resolves.toEqual(instance);
      });

      it('returns the instance of the executing contract if it is an account outside the allowed scopes', async () => {
        const instance = await registerInstance(owner);
        const oracle = makeOracle({ contractAddress: owner, scopes: [scope] });

        await expect(oracle.getContractInstance(owner)).resolves.toEqual(instance);
      });

      it('rejects another account outside the allowed scopes like an address with no instance', async () => {
        await registerInstance(owner);
        const oracle = makeOracle({ scopes: [scope] });
        const unknownAddress = await AztecAddress.random();
        const errorFor = (address: AztecAddress) => `No contract instance found for address ${address}, or it is`;

        await expect(oracle.getContractInstance(owner)).rejects.toThrow(errorFor(owner));
        await expect(oracle.getContractInstance(unknownAddress)).rejects.toThrow(errorFor(unknownAddress));
      });
    });

    describe('getSharedSecrets', () => {
      const ephemeralArrays = new EphemeralArrays();

      it('returns different shared secrets for different contract addresses', async () => {
        // Generate a deterministic ephemeral public key
        const ephSk = GrumpkinScalar.random();
        const ephPk = await Grumpkin.mul(Grumpkin.generator, ephSk);

        const contractAddressA = await AztecAddress.random();
        const contractAddressB = await AztecAddress.random();

        const oracleA = makeOracle({ contractAddress: contractAddressA, scopes: [owner] });
        const oracleB = makeOracle({ contractAddress: contractAddressB, scopes: [owner] });

        const ephPksArray = EphemeralArray.fromValues<EmbeddedCurvePoint>(ephemeralArrays, [ephPk]);
        const responseA = await oracleA.getSharedSecrets(owner, ephPksArray, contractAddressA);
        const [secretA] = responseA.readAll(ephemeralArrays);

        const responseB = await oracleB.getSharedSecrets(owner, ephPksArray, contractAddressB);
        const [secretB] = responseB.readAll(ephemeralArrays);

        // After app-siloing, different contracts must get different shared secrets for the same
        // (address, ephPk) pair. This prevents cross-contract decryption attacks.
        expect(secretA).not.toEqual(secretB);
      });

      it('returns no secrets for a recipient whose keys are not held', async () => {
        const ephSk = GrumpkinScalar.random();
        const ephPk = await Grumpkin.mul(Grumpkin.generator, ephSk);

        // `scope` is in the allowed scopes of this oracle, but was never registered as an account.
        const ephPksArray = EphemeralArray.fromValues<EmbeddedCurvePoint>(ephemeralArrays, [ephPk]);
        const secrets = await utilityExecutionOracle.getSharedSecrets(scope, ephPksArray, contractAddress);

        expect(secrets.readAll(ephemeralArrays)).toEqual([]);
      });

      it('rejects when contract address does not match execution context', async () => {
        const ephSk = GrumpkinScalar.random();
        const ephPk = await Grumpkin.mul(Grumpkin.generator, ephSk);

        const ephPksArray = EphemeralArray.fromValues<EmbeddedCurvePoint>(ephemeralArrays, [ephPk]);
        const wrongAddress = await AztecAddress.random();
        await expect(utilityExecutionOracle.getSharedSecrets(owner, ephPksArray, wrongAddress)).rejects.toThrow(
          `Contract ${contractAddress} is not allowed to act as ${wrongAddress}`,
        );
      });

      it('rejects a recipient outside the allowed scopes', async () => {
        const ephSk = GrumpkinScalar.random();
        const ephPk = await Grumpkin.mul(Grumpkin.generator, ephSk);

        const ephPksArray = EphemeralArray.fromValues<EmbeddedCurvePoint>(ephemeralArrays, [ephPk]);
        await expect(utilityExecutionOracle.getSharedSecrets(owner, ephPksArray, contractAddress)).rejects.toThrow(
          /not in the allowed scopes/,
        );
      });
    });

    describe('decryptAes256', () => {
      const iv = times(16, i => i);
      const symKey = times(32, i => 16 + i);
      const plaintext = Buffer.from(times(40, i => 100 + i));
      const encrypt = () => {
        const cipher = createCipheriv('aes-256-cbc', Buffer.from(symKey), Buffer.from(iv));
        return Buffer.concat([cipher.update(plaintext), cipher.final()]);
      };

      it('decrypts the whole ciphertext from offset zero', async () => {
        const ciphertext = encodeBytesAsFields(encrypt(), 2);

        const result = await utilityExecutionOracle.decryptAes256(ciphertext, 0, iv, symKey);

        expect(result).toEqual(Option.some(encodeBytesAsFields(plaintext, 2)));
      });

      it('ignores the bytes before the offset', async () => {
        const ciphertext = encodeBytesAsFields(Buffer.concat([Buffer.from([7, 7, 7]), encrypt()]), 2);

        const result = await utilityExecutionOracle.decryptAes256(ciphertext, 3, iv, symKey);

        expect(result).toEqual(Option.some(encodeBytesAsFields(plaintext, 2)));
      });

      it('returns none for the wrong key', async () => {
        const ciphertext = encodeBytesAsFields(encrypt(), 2);

        const result = await utilityExecutionOracle.decryptAes256(
          ciphertext,
          0,
          iv,
          times(32, () => 0),
        );

        expect(result.isNone()).toBe(true);
      });

      it('returns none for an empty range', async () => {
        const ciphertext = encodeBytesAsFields(encrypt(), 2);

        const result = await utilityExecutionOracle.decryptAes256(ciphertext, ciphertext.numBytes, iv, symKey);

        expect(result.isNone()).toBe(true);
      });

      it('rejects an offset past the end of the ciphertext', async () => {
        const ciphertext = encodeBytesAsFields(Buffer.alloc(16), 2);

        await expect(utilityExecutionOracle.decryptAes256(ciphertext, 17, iv, symKey)).rejects.toThrow(
          'Cannot decrypt from byte 17 of a ciphertext of 16 byte(s)',
        );
      });
    });

    /** A P-521 public key in compressed form whose x-coordinate, 3, is not that of any point on the curve. */
    const makeOffCurveP521PublicKey = () => {
      const key = Buffer.alloc(P521PublicKey.SIZE_IN_BYTES);
      key[0] = 0x02;
      key[P521PublicKey.SIZE_IN_BYTES - 1] = 3;
      return P521PublicKey.fromBuffer(key);
    };

    describe('mlKemEncapsulate', () => {
      const randomSeed = () => [...randomBytes(KEM_ENCAPSULATION_SEED_SIZE_IN_BYTES)];

      it('encapsulates a shared secret that the secret key decapsulates', () => {
        const { publicKey, kemSecretKey } = derivePostQuantumKeyPair(GrumpkinScalar.random());

        const { sharedSecret, ciphertext } = utilityExecutionOracle.mlKemEncapsulate(
          { fields: publicKey.kemPublicKey.toFields() },
          randomSeed(),
        ).value!;

        const decapsulated = mlKemDecapsulate(KemCiphertext.fromFields(ciphertext.fields), kemSecretKey);
        expect(sharedSecret.fields).toEqual(decapsulated.toFields());
      });

      it('returns none for a key with out of range coefficients', () => {
        // Every coefficient of this key is 4095, and ML-KEM-768 allows none above 3328.
        const publicKey = KemPublicKey.fromBuffer(Buffer.alloc(KemPublicKey.SIZE_IN_BYTES, 0xff));

        const encapsulation = utilityExecutionOracle.mlKemEncapsulate({ fields: publicKey.toFields() }, randomSeed());

        expect(encapsulation.isNone()).toBe(true);
      });

      it('returns none for fields that do not encode a key', () => {
        const fields = derivePostQuantumKeyPair(GrumpkinScalar.random()).publicKey.kemPublicKey.toFields();
        fields[0] = fields[0].add(new Fr(1n << 248n));

        expect(utilityExecutionOracle.mlKemEncapsulate({ fields }, randomSeed()).isNone()).toBe(true);
      });
    });

    describe('p521Ecdh', () => {
      const randomSeed = () => [...randomBytes(P521_ECDH_SEED_SIZE_IN_BYTES)];

      it('exchanges a shared secret that the secret key derives from the ephemeral public key', () => {
        const { publicKey, p521SecretKey } = derivePostQuantumKeyPair(GrumpkinScalar.random());

        const { sharedSecret, ephPk } = utilityExecutionOracle.p521Ecdh(
          { fields: publicKey.p521PublicKey.toFields() },
          randomSeed(),
        ).value!;

        const derived = deriveP521SharedSecret(p521SecretKey, P521PublicKey.fromFields(ephPk.fields))!;
        expect(sharedSecret.fields).toEqual(derived.toFields());
      });

      it('returns none for a key that is not on the curve', () => {
        const exchange = utilityExecutionOracle.p521Ecdh(
          { fields: makeOffCurveP521PublicKey().toFields() },
          randomSeed(),
        );

        expect(exchange.isNone()).toBe(true);
      });

      it('returns none for fields that do not encode a key', () => {
        const fields = derivePostQuantumKeyPair(GrumpkinScalar.random()).publicKey.p521PublicKey.toFields();
        fields[0] = fields[0].add(new Fr(1n << 248n));

        expect(utilityExecutionOracle.p521Ecdh({ fields }, randomSeed()).isNone()).toBe(true);
      });
    });

    describe('getHybridSharedSecret', () => {
      let oracle: UtilityExecutionOracle;
      let ownerPublicKey: PostQuantumPublicKey;

      /** Creates a hybrid shared secret with the owner, the way a sender does. */
      const createHybridSharedSecret = async () => {
        const encapsulation = mlKemEncapsulate(
          ownerPublicKey.kemPublicKey,
          randomBytes(KEM_ENCAPSULATION_SEED_SIZE_IN_BYTES),
        )!;
        const exchange = p521Ecdh(ownerPublicKey.p521PublicKey, randomBytes(P521_ECDH_SEED_SIZE_IN_BYTES))!;
        const secret = await computeHybridSharedSecret(
          encapsulation.sharedSecret,
          exchange.sharedSecret,
          exchange.ephPk,
          ownerPublicKey.p521PublicKey,
        );

        return {
          secret,
          ephPk: { fields: exchange.ephPk.toFields() },
          kemCiphertext: { fields: encapsulation.ciphertext.toFields() },
        };
      };

      beforeEach(async () => {
        const { masterTaggingSecretKey } = await deriveKeys(ownerSecretKey);
        ownerPublicKey = derivePostQuantumKeyPair(masterTaggingSecretKey).publicKey;
        oracle = makeOracle({ contractAddress, scopes: [owner] });
      });

      it('derives the app-siloed secret of a hybrid shared secret created with the recipient', async () => {
        const { secret, ephPk, kemCiphertext } = await createHybridSharedSecret();

        const appSiloedSecret = await oracle.getHybridSharedSecret(owner, ephPk, kemCiphertext, contractAddress);

        expect(appSiloedSecret.value).toEqual(await computeAppSiloedHybridSharedSecret(secret, contractAddress));
      });

      it('returns different app-siloed secrets for different contract addresses', async () => {
        const { ephPk, kemCiphertext } = await createHybridSharedSecret();
        const otherContractAddress = await AztecAddress.random();
        const otherOracle = makeOracle({ contractAddress: otherContractAddress, scopes: [owner] });

        const appSiloedSecret = await oracle.getHybridSharedSecret(owner, ephPk, kemCiphertext, contractAddress);
        const otherAppSiloedSecret = await otherOracle.getHybridSharedSecret(
          owner,
          ephPk,
          kemCiphertext,
          otherContractAddress,
        );

        expect(otherAppSiloedSecret.value).not.toEqual(appSiloedSecret.value);
      });

      it('derives a different app-siloed secret from another ephemeral public key', async () => {
        const { ephPk, kemCiphertext } = await createHybridSharedSecret();
        const { ephPk: otherEphPk } = await createHybridSharedSecret();

        const appSiloedSecret = await oracle.getHybridSharedSecret(owner, ephPk, kemCiphertext, contractAddress);
        const otherAppSiloedSecret = await oracle.getHybridSharedSecret(
          owner,
          otherEphPk,
          kemCiphertext,
          contractAddress,
        );

        expect(otherAppSiloedSecret.isSome()).toBe(true);
        expect(otherAppSiloedSecret.value).not.toEqual(appSiloedSecret.value);
      });

      it('derives a different app-siloed secret from another KEM ciphertext', async () => {
        const { ephPk, kemCiphertext } = await createHybridSharedSecret();
        const { kemCiphertext: otherKemCiphertext } = await createHybridSharedSecret();

        const appSiloedSecret = await oracle.getHybridSharedSecret(owner, ephPk, kemCiphertext, contractAddress);
        const otherAppSiloedSecret = await oracle.getHybridSharedSecret(
          owner,
          ephPk,
          otherKemCiphertext,
          contractAddress,
        );

        expect(otherAppSiloedSecret.isSome()).toBe(true);
        expect(otherAppSiloedSecret.value).not.toEqual(appSiloedSecret.value);
      });

      it('returns none for an ephemeral public key that is not on the curve', async () => {
        const { kemCiphertext } = await createHybridSharedSecret();

        const appSiloedSecret = await oracle.getHybridSharedSecret(
          owner,
          { fields: makeOffCurveP521PublicKey().toFields() },
          kemCiphertext,
          contractAddress,
        );

        expect(appSiloedSecret.isNone()).toBe(true);
      });

      it('returns none for fields that do not encode an ephemeral public key', async () => {
        const { ephPk, kemCiphertext } = await createHybridSharedSecret();
        const fields = [...ephPk.fields];
        fields[0] = fields[0].add(new Fr(1n << 248n));

        const appSiloedSecret = await oracle.getHybridSharedSecret(owner, { fields }, kemCiphertext, contractAddress);

        expect(appSiloedSecret.isNone()).toBe(true);
      });

      it('returns none for fields that do not encode a KEM ciphertext', async () => {
        const { ephPk, kemCiphertext } = await createHybridSharedSecret();
        const fields = [...kemCiphertext.fields];
        fields[0] = fields[0].add(new Fr(1n << 248n));

        const appSiloedSecret = await oracle.getHybridSharedSecret(owner, ephPk, { fields }, contractAddress);

        expect(appSiloedSecret.isNone()).toBe(true);
      });

      it('returns none for a recipient whose keys are not held', async () => {
        const { ephPk, kemCiphertext } = await createHybridSharedSecret();

        // `scope` is in the allowed scopes of this oracle, but was never registered as an account.
        const appSiloedSecret = await utilityExecutionOracle.getHybridSharedSecret(
          scope,
          ephPk,
          kemCiphertext,
          contractAddress,
        );

        expect(appSiloedSecret.isNone()).toBe(true);
      });

      it('rejects when contract address does not match execution context', async () => {
        const { ephPk, kemCiphertext } = await createHybridSharedSecret();
        const wrongAddress = await AztecAddress.random();

        await expect(oracle.getHybridSharedSecret(owner, ephPk, kemCiphertext, wrongAddress)).rejects.toThrow(
          `Contract ${contractAddress} is not allowed to act as ${wrongAddress}`,
        );
      });

      it('rejects a recipient outside the allowed scopes', async () => {
        const { ephPk, kemCiphertext } = await createHybridSharedSecret();

        await expect(
          utilityExecutionOracle.getHybridSharedSecret(owner, ephPk, kemCiphertext, contractAddress),
        ).rejects.toThrow(/not in the allowed scopes/);
      });
    });

    describe('getPendingTaggedLogsV6', () => {
      const ephemeralArrays = new EphemeralArrays();

      it("uses the provided secret's delivery mode when querying pending log tags", async () => {
        const sharedSecret = Fr.random();
        const providedMode = OnchainDeliveryMode.CONSTRAINED;
        const providedSecrets: ProvidedSecret[] = [{ secret: sharedSecret, mode: providedMode }];
        const constrainedModeTag = await SiloedTag.compute({
          extendedSecret: new MessagingSecret(sharedSecret, contractAddress, providedMode),
          index: 0,
        });
        const sameSecretUnconstrainedModeTag = await SiloedTag.compute({
          extendedSecret: new MessagingSecret(sharedSecret, contractAddress, OnchainDeliveryMode.UNCONSTRAINED),
          index: 0,
        });
        expect(constrainedModeTag.equals(sameSecretUnconstrainedModeTag)).toBe(false);

        const log = {
          logData: [Fr.random(), Fr.random()],
          blockNumber: anchorBlockHeader.globalVariables.blockNumber,
          blockHash: await anchorBlockHeader.hash(),
          blockTimestamp: anchorBlockHeader.globalVariables.timestamp,
          txHash: TxHash.random(),
          txIndexWithinBlock: 0,
          logIndexWithinTx: 0,
          noteHashes: [Fr.random()],
          nullifiers: [Fr.random()],
        };

        aztecNode.getPrivateLogsByTags.mockImplementation(query => {
          return Promise.resolve(
            query.tags.map(entry => {
              const tag = 'tag' in entry ? entry.tag : entry;
              return tag.equals(constrainedModeTag) ? [log] : [];
            }),
          );
        });

        const oracle = makeOracle({ scopes: [owner] });
        const result = await oracle.getPendingTaggedLogsV6(
          owner,
          ALL_STREAM_KINDS,
          EphemeralArray.fromValues(ephemeralArrays, providedSecrets),
        );

        const queried = aztecNode.getPrivateLogsByTags.mock.calls.flatMap(([query]) =>
          query.tags.map(entry => ('tag' in entry ? entry.tag.value.toString() : entry.value.toString())),
        );
        expect(queried).toContain(constrainedModeTag.value.toString());
        expect(queried).not.toContain(sameSecretUnconstrainedModeTag.value.toString());
        const resultLogs = result.readAll(ephemeralArrays);
        expect(resultLogs).toEqual([
          {
            log: log.logData,
            context: {
              txHash: log.txHash,
              uniqueNoteHashesInTx: log.noteHashes,
              firstNullifierInTx: log.nullifiers[0],
              blockNumber: log.blockNumber,
              blockHash: log.blockHash.toFr(),
            },
            messagingSecret: sharedSecret,
          },
        ]);
      });

      it('rejects a scope outside the allowed scopes', async () => {
        const outOfScope = await AztecAddress.random();
        await expect(
          utilityExecutionOracle.getPendingTaggedLogsV6(
            outOfScope,
            ALL_STREAM_KINDS,
            EphemeralArray.fromValues<ProvidedSecret>(ephemeralArrays, []),
          ),
        ).rejects.toThrow(/not in the allowed scopes/);
      });

      it('leaves the logs on legacy streams to getPendingTaggedLogsFromLegacyStreams', async () => {
        const handshakeSecret = await Point.random();
        messagingSecretSourcesStore.getSharedSecretsForRecipient.mockResolvedValue([
          { kind: 'handshake', secret: handshakeSecret },
        ]);
        const handshakeTag = await SiloedTag.compute({
          extendedSecret: await MessagingSecret.computeFromHandshakeSecret(
            handshakeSecret,
            contractAddress,
            OnchainDeliveryMode.UNCONSTRAINED,
          ),
          index: 0,
        });
        const log = {
          logData: [Fr.random(), Fr.random()],
          blockNumber: anchorBlockHeader.globalVariables.blockNumber,
          blockHash: await anchorBlockHeader.hash(),
          blockTimestamp: anchorBlockHeader.globalVariables.timestamp,
          txHash: TxHash.random(),
          txIndexWithinBlock: 0,
          logIndexWithinTx: 0,
          noteHashes: [Fr.random()],
          nullifiers: [Fr.random()],
        };
        aztecNode.getPrivateLogsByTags.mockImplementation(query =>
          Promise.resolve(
            query.tags.map(entry => (('tag' in entry ? entry.tag : entry).equals(handshakeTag) ? [log] : [])),
          ),
        );
        const oracle = makeOracle({ scopes: [owner] });
        const noProvidedSecrets = EphemeralArray.fromValues<ProvidedSecret>(ephemeralArrays, []);

        const fromCurrentStreams = await oracle.getPendingTaggedLogsV6(owner, ALL_STREAM_KINDS, noProvidedSecrets);
        const fromLegacyStreams = await oracle.getPendingTaggedLogsFromLegacyStreams(owner, noProvidedSecrets);

        expect(fromCurrentStreams.readAll(ephemeralArrays)).toEqual([]);
        expect(fromLegacyStreams.readAll(ephemeralArrays).map(found => found.context.txHash)).toEqual([log.txHash]);
      });
    });

    describe('areBlockHashesInArchive', () => {
      it('maps archive membership to booleans by position', async () => {
        const ephemeralArrays = new EphemeralArrays();
        const referenceBlockHash = await anchorBlockHeader.hash();
        const presentBlockHash = BlockHash.random();
        const missingBlockHash = BlockHash.random();
        const witness = MembershipWitness.empty(ARCHIVE_HEIGHT);

        aztecNode.getBlockHashMembershipWitness.mockImplementation((_referenceBlockHash, blockHash) =>
          Promise.resolve(blockHash.equals(presentBlockHash) ? witness : undefined),
        );

        const result = await utilityExecutionOracle.areBlockHashesInArchive(
          referenceBlockHash,
          EphemeralArray.fromValues(ephemeralArrays, [presentBlockHash, missingBlockHash, presentBlockHash]),
        );

        expect(result.readAll(ephemeralArrays)).toEqual([true, false, true]);
      });
    });

    describe('getAllNotes', () => {
      const ephemeralArrays = new EphemeralArrays();
      const storageSlot = new Fr(13);
      const storedValues = [5, 11, 0, 8, 3, 1, 10, 7, 2, 9, 4, 6];
      const wholeField = Fr.SIZE_IN_BYTES;

      const valuesOf = (notes: EphemeralArray<NoteData>) =>
        notes.readAll(ephemeralArrays).map(({ note }) => Number(note.items[0].toBigInt()));

      beforeEach(async () => {
        noteStore.getNotes.mockResolvedValue(
          await Promise.all(
            storedValues.map(value =>
              NoteDao.random({
                contractAddress,
                storageSlot,
                note: new Note([new Fr(value)]),
                l2BlockNumber: BlockNumber(syncedBlockNumber),
              }),
            ),
          ),
        );
      });

      it('returns every note when nothing is selected', async () => {
        const notes = await utilityExecutionOracle.getAllNotes(
          Option.none(),
          storageSlot,
          0,
          [0],
          [0],
          [0],
          [Fr.ZERO],
          [0],
          [0],
          [0],
          [0],
          [SortOrder.NADA],
          NoteStatus.ACTIVE,
        );

        expect(valuesOf(notes)).toEqual(storedValues);
      });

      it('returns every selected note, sorted as requested', async () => {
        const notes = await utilityExecutionOracle.getAllNotes(
          Option.none(),
          storageSlot,
          1,
          [0],
          [0],
          [wholeField],
          [new Fr(3)],
          [Comparator.GTE],
          [0],
          [0],
          [wholeField],
          [SortOrder.ASC],
          NoteStatus.ACTIVE,
        );

        expect(valuesOf(notes)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
      });
    });

    describe('getNullifierStatuses', () => {
      const ephemeralArrays = new EphemeralArrays();
      const settled = new Fr(1);
      const missing = new Fr(2);
      const settledBlock = { l2BlockNumber: BlockNumber(7), l2BlockHash: BlockHash.random() };

      const getNullifierStatuses = async (innerNullifiers: Fr[]) =>
        (
          await utilityExecutionOracle.getNullifierStatuses(EphemeralArray.fromValues(ephemeralArrays, innerNullifiers))
        ).readAll(ephemeralArrays);

      beforeEach(async () => {
        const settledSiloed = await siloNullifier(contractAddress, settled);
        aztecNode.findLeavesIndexes.mockImplementation((_referenceBlock, _treeId, leaves) =>
          Promise.resolve(leaves.map(leaf => (leaf.equals(settledSiloed) ? { data: 0n, ...settledBlock } : undefined))),
        );
      });

      it('returns aligned statuses with the origin block of each settled nullifier in one node call', async () => {
        const statuses = await getNullifierStatuses([missing, settled, missing]);

        expect(statuses).toEqual([
          { exists: false, originBlock: Option.none() },
          {
            exists: true,
            originBlock: Option.some({ blockNumber: 7, blockHash: new Fr(settledBlock.l2BlockHash.toBuffer()) }),
          },
          { exists: false, originBlock: Option.none() },
        ]);
        expect(aztecNode.findLeavesIndexes).toHaveBeenCalledTimes(1);
      });
    });

    describe('naming the reference block of a node query', () => {
      it('names the anchor by number and hash, and any other block by hash alone', async () => {
        const anchorHash = await anchorBlockHeader.hash();
        const olderHash = BlockHash.random();
        const olderHeader = BlockHeader.empty({
          globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(anchorBlockHeader.getBlockNumber() - 1) }),
        });
        aztecNode.getBlock.mockResolvedValue({ header: olderHeader } as Awaited<ReturnType<AztecNode['getBlock']>>);
        aztecNode.getNoteHashMembershipWitness.mockResolvedValue(MembershipWitness.empty(NOTE_HASH_TREE_HEIGHT));

        await utilityExecutionOracle.getNoteHashMembershipWitness(anchorHash, Fr.random());
        await utilityExecutionOracle.getNoteHashMembershipWitness(olderHash, Fr.random());

        // The anchor's height is known here, so it travels with the hash and a node one block behind can tell a
        // client that raced ahead from one naming a block it will never have. A historical hash has no such height.
        expect(aztecNode.getNoteHashMembershipWitness).toHaveBeenNthCalledWith(
          1,
          { number: anchorBlockHeader.getBlockNumber(), hash: anchorHash },
          expect.anything(),
        );
        expect(aztecNode.getNoteHashMembershipWitness).toHaveBeenNthCalledWith(2, olderHash, expect.anything());
      });
    });

    describe('getSettledNoteOrigin', () => {
      const noteHash = Fr.random();
      const noteNonce = Fr.random();
      const txHash = TxHash.random();
      const blockHash = BlockHash.random();

      beforeEach(async () => {
        const sameHashOtherNonce = await NoteDao.random({
          contractAddress,
          noteHash,
          l2BlockNumber: BlockNumber(syncedBlockNumber),
        });
        const note = await NoteDao.random({
          contractAddress,
          noteHash,
          noteNonce,
          txHash,
          l2BlockNumber: BlockNumber(7),
          l2BlockHash: blockHash.toString(),
        });
        noteStore.getNotes.mockResolvedValue([sameHashOtherNonce, note]);
      });

      it('returns the tx and block of the note with the given hash and nonce', async () => {
        const origin = await utilityExecutionOracle.getSettledNoteOrigin(noteHash, contractAddress, noteNonce);

        expect(origin).toEqual(
          Option.some({ txHash: txHash.hash, block: { blockNumber: 7, blockHash: blockHash.toFr() } }),
        );
      });

      it('returns none when no note matches', async () => {
        const origin = await utilityExecutionOracle.getSettledNoteOrigin(noteHash, contractAddress, Fr.random());

        expect(origin).toEqual(Option.none());
      });

      it('rejects lookups for other contracts', async () => {
        const otherContract = await AztecAddress.random();

        await expect(utilityExecutionOracle.getSettledNoteOrigin(noteHash, otherContract, noteNonce)).rejects.toThrow(
          `Contract ${contractAddress} is not allowed to act as ${otherContract}`,
        );
      });
    });

    describe('tx effect oracles', () => {
      describe('getTxEffect', () => {
        it('returns the effect of a settled tx', async () => {
          const oracle = makeOracle({ scopes: [scope] });
          const txHash = TxHash.random();
          aztecNode.getTxReceipt.mockResolvedValue(makeMinedReceipt(txHash));

          const option = await oracle.getTxEffect(txHash);

          expect(option.value?.txHash).toEqual(txHash);
        });

        it('returns none for a tx beyond the anchor block', async () => {
          const oracle = makeOracle({ scopes: [scope] });
          const txHash = TxHash.random();
          aztecNode.getTxReceipt.mockResolvedValue(
            makeMinedReceipt(txHash, makeTxEffect(txHash), BlockNumber(syncedBlockNumber + 1)),
          );

          const option = await oracle.getTxEffect(txHash);

          expect(option.isNone()).toBe(true);
        });
      });

      describe('getTxEffects', () => {
        const getEffects = (
          oracle: ReturnType<typeof makeOracle>,
          ephemeralArrays: EphemeralArrays,
          txHashes: TxHash[],
        ) =>
          oracle
            .getTxEffects(EphemeralArray.fromValues(ephemeralArrays, txHashes))
            .then(result => result.readAll(ephemeralArrays));

        it('reuses tx-effect reads within a utility execution', async () => {
          const ephemeralArrays = new EphemeralArrays();
          const oracle = makeOracle({ scopes: [scope] });
          const txHash = TxHash.random();
          aztecNode.getTxReceipt.mockResolvedValue(makeMinedReceipt(txHash));

          const [first] = await getEffects(oracle, ephemeralArrays, [txHash]);
          const [second] = await getEffects(oracle, ephemeralArrays, [txHash]);

          expect(first).toEqual(second);
          expect(aztecNode.getTxReceipt).toHaveBeenCalledTimes(1);
        });

        it('does not cache failed tx-effect reads', async () => {
          const ephemeralArrays = new EphemeralArrays();
          const oracle = makeOracle({ scopes: [scope] });
          const txHash = TxHash.random();
          aztecNode.getTxReceipt.mockRejectedValueOnce(new Error('temporary failure'));
          aztecNode.getTxReceipt.mockResolvedValueOnce(makeMinedReceipt(txHash));

          await expect(getEffects(oracle, ephemeralArrays, [txHash])).rejects.toThrow('temporary failure');

          const [result] = await getEffects(oracle, ephemeralArrays, [txHash]);

          expect(result.isSome()).toBe(true);
          expect(aztecNode.getTxReceipt).toHaveBeenCalledTimes(2);
        });

        it('returns aligned tx-effect options for tx hash batches', async () => {
          const ephemeralArrays = new EphemeralArrays();
          const oracle = makeOracle({ scopes: [scope] });
          const presentTxHash = TxHash.random();
          const pendingTxHash = TxHash.random();
          const futureTxHash = TxHash.random();

          aztecNode.getTxReceipt.mockImplementation(txHash => {
            if (txHash.equals(presentTxHash)) {
              return Promise.resolve(makeMinedReceipt(txHash));
            }
            if (txHash.equals(futureTxHash)) {
              return Promise.resolve(
                makeMinedReceipt(txHash, makeTxEffect(txHash), BlockNumber(syncedBlockNumber + 1)),
              );
            }
            return Promise.resolve(new DroppedTxReceipt(txHash));
          });

          const options = await getEffects(oracle, ephemeralArrays, [
            presentTxHash,
            pendingTxHash,
            futureTxHash,
            presentTxHash,
          ]);

          expect(options.map(option => option.isSome())).toEqual([true, false, false, true]);
          expect(options[0].value?.txHash).toEqual(presentTxHash);
          expect(options[3].value?.txHash).toEqual(presentTxHash);
          expect(aztecNode.getTxReceipt).toHaveBeenCalledTimes(3);
        });

        it('rejects a batch containing a zero tx hash', async () => {
          const ephemeralArrays = new EphemeralArrays();
          const oracle = makeOracle({ scopes: [scope] });

          await expect(getEffects(oracle, ephemeralArrays, [TxHash.random(), TxHash.zero()])).rejects.toThrow(
            'aztec_utl_getTxEffects oracle handler',
          );
        });

        it('does not share batched tx-effect reads across utility executions', async () => {
          const ephemeralArrays = new EphemeralArrays();
          const txHash = TxHash.random();
          aztecNode.getTxReceipt.mockResolvedValue(makeMinedReceipt(txHash));

          const firstOracle = makeOracle({ scopes: [scope] });
          const secondOracle = makeOracle({ scopes: [scope] });

          await firstOracle.getTxEffects(EphemeralArray.fromValues(ephemeralArrays, [txHash, txHash]));
          expect(aztecNode.getTxReceipt).toHaveBeenCalledTimes(1);

          await secondOracle.getTxEffects(EphemeralArray.fromValues(ephemeralArrays, [txHash]));
          expect(aztecNode.getTxReceipt).toHaveBeenCalledTimes(2);
        });
      });

      describe('getTxEffectsWithBlock', () => {
        const getEffects = (
          oracle: ReturnType<typeof makeOracle>,
          ephemeralArrays: EphemeralArrays,
          txHashes: TxHash[],
        ) =>
          oracle
            .getTxEffectsWithBlock(EphemeralArray.fromValues(ephemeralArrays, txHashes))
            .then(result => result.readAll(ephemeralArrays));

        it('pairs each present effect with its block, aligned to the request order', async () => {
          const ephemeralArrays = new EphemeralArrays();
          const oracle = makeOracle({ scopes: [scope] });
          const presentTxHash = TxHash.random();
          const pendingTxHash = TxHash.random();
          const futureTxHash = TxHash.random();
          const presentReceipt = makeMinedReceipt(presentTxHash);

          aztecNode.getTxReceipt.mockImplementation(txHash => {
            if (txHash.equals(presentTxHash)) {
              return Promise.resolve(presentReceipt);
            }
            if (txHash.equals(futureTxHash)) {
              return Promise.resolve(
                makeMinedReceipt(txHash, makeTxEffect(txHash), BlockNumber(syncedBlockNumber + 1)),
              );
            }
            return Promise.resolve(new DroppedTxReceipt(txHash));
          });

          const options = await getEffects(oracle, ephemeralArrays, [
            presentTxHash,
            pendingTxHash,
            futureTxHash,
            presentTxHash,
          ]);

          expect(options.map(option => option.isSome())).toEqual([true, false, false, true]);
          expect(options[0].value?.effect.txHash).toEqual(presentTxHash);
          expect(options[0].value?.block).toEqual({
            blockNumber: syncedBlockNumber,
            blockHash: presentReceipt.blockHash.toFr(),
          });
          expect(options[3].value?.effect.txHash).toEqual(presentTxHash);
          expect(aztecNode.getTxReceipt).toHaveBeenCalledTimes(3);
        });

        it('rejects a batch containing a zero tx hash', async () => {
          const ephemeralArrays = new EphemeralArrays();
          const oracle = makeOracle({ scopes: [scope] });

          await expect(getEffects(oracle, ephemeralArrays, [TxHash.random(), TxHash.zero()])).rejects.toThrow(
            'aztec_utl_getTxEffectsWithBlock oracle handler',
          );
        });
      });
    });

    describe('validateAndStoreEnqueuedNotesAndEvents', () => {
      const ephemeralArrays = new EphemeralArrays();

      it('validates notes of a tx seen by log retrieval without reading its receipt', async () => {
        const oracle = makeOracle({ contractAddress, scopes: [owner] });
        const txHash = TxHash.random();
        const { request, uniqueNoteHash } = await makeNoteRequest(txHash);

        const secret = Fr.random();
        const mode = OnchainDeliveryMode.CONSTRAINED;
        const tag = await SiloedTag.compute({
          extendedSecret: new MessagingSecret(secret, contractAddress, mode),
          index: 0,
        });
        const log = {
          logData: [tag.value, Fr.random()],
          blockNumber: anchorBlockHeader.globalVariables.blockNumber,
          blockHash: await anchorBlockHeader.hash(),
          blockTimestamp: anchorBlockHeader.globalVariables.timestamp,
          txHash,
          txIndexWithinBlock: 3,
          logIndexWithinTx: 0,
          noteHashes: [uniqueNoteHash],
          nullifiers: [Fr.random()],
        };
        aztecNode.getPrivateLogsByTags.mockImplementation(query =>
          Promise.resolve(query.tags.map(entry => (('tag' in entry ? entry.tag : entry).equals(tag) ? [log] : []))),
        );

        await oracle.getPendingTaggedLogsV6(
          owner,
          ALL_STREAM_KINDS,
          EphemeralArray.fromValues<ProvidedSecret>(ephemeralArrays, [{ secret, mode }]),
        );
        await oracle.validateAndStoreEnqueuedNotesAndEvents(
          EphemeralArray.fromValues(ephemeralArrays, [request]),
          EphemeralArray.fromValues<EventValidationRequest>(ephemeralArrays, []),
          owner,
        );

        expect(aztecNode.getTxReceipt).not.toHaveBeenCalled();
        const [storedNotes] = noteStore.addNotes.mock.calls[0];
        expect(storedNotes.map(note => [note.noteHash, note.l2BlockNumber, note.txIndexInBlock])).toEqual([
          [request.noteHash, log.blockNumber, log.txIndexWithinBlock],
        ]);
      });

      it('reads the receipt once for a tx that log retrieval never returned', async () => {
        const oracle = makeOracle({ contractAddress, scopes: [owner] });
        const txHash = TxHash.random();
        const first = await makeNoteRequest(txHash);
        const second = await makeNoteRequest(txHash);
        aztecNode.getTxReceipt.mockResolvedValue(
          makeMinedReceipt(
            txHash,
            TxEffect.from({ ...TxEffect.empty(), txHash, noteHashes: [first.uniqueNoteHash, second.uniqueNoteHash] }),
          ),
        );

        await oracle.validateAndStoreEnqueuedNotesAndEvents(
          EphemeralArray.fromValues(ephemeralArrays, [first.request, second.request]),
          EphemeralArray.fromValues<EventValidationRequest>(ephemeralArrays, []),
          owner,
        );

        expect(aztecNode.getTxReceipt).toHaveBeenCalledTimes(1);
        const [storedNotes] = noteStore.addNotes.mock.calls[0];
        expect(storedNotes.map(note => note.noteHash)).toEqual([first.request.noteHash, second.request.noteHash]);
      });

      it('rejects a note of another contract, storing none of its batch', async () => {
        const oracle = makeOracle({ contractAddress, scopes: [owner] });
        const otherContract = await AztecAddress.random();
        const txHash = TxHash.random();
        const own = await makeNoteRequest(txHash);
        const foreign = await makeNoteRequest(txHash, otherContract);
        aztecNode.getTxReceipt.mockResolvedValue(
          makeMinedReceipt(
            txHash,
            TxEffect.from({ ...TxEffect.empty(), txHash, noteHashes: [own.uniqueNoteHash, foreign.uniqueNoteHash] }),
          ),
        );

        await expect(
          oracle.validateAndStoreEnqueuedNotesAndEvents(
            EphemeralArray.fromValues(ephemeralArrays, [own.request, foreign.request]),
            EphemeralArray.fromValues<EventValidationRequest>(ephemeralArrays, []),
            owner,
          ),
        ).rejects.toThrow(`Contract ${contractAddress} is not allowed to act as ${otherContract}`);
        expect(noteStore.addNotes).not.toHaveBeenCalled();
      });

      it('stores an event of the executing contract', async () => {
        const oracle = makeOracle({ contractAddress, scopes: [owner] });
        const txHash = TxHash.random();
        const { request, siloedEventCommitment } = await makeEventRequest(txHash);
        aztecNode.getTxReceipt.mockResolvedValue(
          makeMinedReceipt(txHash, TxEffect.from({ ...TxEffect.empty(), txHash, nullifiers: [siloedEventCommitment] })),
        );

        await oracle.validateAndStoreEnqueuedNotesAndEvents(
          EphemeralArray.fromValues<NoteValidationRequest>(ephemeralArrays, []),
          EphemeralArray.fromValues(ephemeralArrays, [request]),
          owner,
        );

        const [, , storedContent, storedCommitment, metadata] = privateEventStore.storePrivateEventLog.mock.calls[0];
        expect([metadata.contractAddress, metadata.scope, storedContent, storedCommitment]).toEqual([
          contractAddress,
          owner,
          request.serializedEvent,
          siloedEventCommitment,
        ]);
      });

      it('rejects an event of another contract, storing none of its batch', async () => {
        const oracle = makeOracle({ contractAddress, scopes: [owner] });
        const otherContract = await AztecAddress.random();
        const txHash = TxHash.random();
        const own = await makeEventRequest(txHash);
        const foreign = await makeEventRequest(txHash, otherContract);
        aztecNode.getTxReceipt.mockResolvedValue(
          makeMinedReceipt(
            txHash,
            TxEffect.from({
              ...TxEffect.empty(),
              txHash,
              nullifiers: [own.siloedEventCommitment, foreign.siloedEventCommitment],
            }),
          ),
        );

        await expect(
          oracle.validateAndStoreEnqueuedNotesAndEvents(
            EphemeralArray.fromValues<NoteValidationRequest>(ephemeralArrays, []),
            EphemeralArray.fromValues(ephemeralArrays, [own.request, foreign.request]),
            owner,
          ),
        ).rejects.toThrow(`Contract ${contractAddress} is not allowed to act as ${otherContract}`);
        expect(privateEventStore.storePrivateEventLog).not.toHaveBeenCalled();
      });

      async function makeNoteRequest(txHash: TxHash, noteContractAddress: AztecAddress = contractAddress) {
        const noteNonce = Fr.random();
        const noteHash = Fr.random();
        const request = new NoteValidationRequest(
          noteContractAddress,
          owner,
          Fr.random(),
          Fr.random(),
          noteNonce,
          [Fr.random()],
          noteHash,
          Fr.random(),
          txHash,
        );
        const uniqueNoteHash = await computeUniqueNoteHash(
          noteNonce,
          await siloNoteHash(noteContractAddress, noteHash),
        );
        return { request, uniqueNoteHash };
      }

      async function makeEventRequest(txHash: TxHash, eventContractAddress: AztecAddress = contractAddress) {
        const eventTypeId = EventSelector.random();
        const randomness = Fr.random();
        const serializedEvent = [Fr.random()];
        const eventCommitment = await computePrivateEventCommitment(randomness, eventTypeId.toField(), serializedEvent);
        const request = new EventValidationRequest(
          eventContractAddress,
          eventTypeId,
          randomness,
          serializedEvent,
          eventCommitment,
          txHash,
        );
        return { request, siloedEventCommitment: await siloNullifier(eventContractAddress, eventCommitment) };
      }
    });

    describe('fact store', () => {
      const ephemeralArrays = new EphemeralArrays();
      const typeId = new Fr(10);
      const collectionId = new Fr(20);
      const factTypeId = new Fr(30);
      const noBlock = Option.none<BlockReference>();
      const payloadOf = (value: number) => EphemeralArray.fromValues(ephemeralArrays, [new Fr(value)]);
      const accountScope = (): FactScope => ({ type: 'account', account: scope });

      it('records a fact and reads it back via getFactCollection', async () => {
        const oracle = makeOracle({ scopes: [scope] });
        await oracle.recordFact(
          contractAddress,
          accountScope(),
          typeId,
          collectionId,
          factTypeId,
          payloadOf(7),
          noBlock,
        );

        const result = await oracle.getFactCollection(contractAddress, accountScope(), typeId, collectionId);
        expect(result.isSome()).toBe(true);
        const collection = result.value!;
        expect(collection.contractAddress).toEqual(contractAddress);
        expect(collection.scope).toEqual(accountScope());
        expect(collection.factCollectionTypeId).toEqual(typeId);
        expect(collection.factCollectionId).toEqual(collectionId);
        const facts = collection.facts.readAll(ephemeralArrays);
        expect(facts).toHaveLength(1);
        expect(facts[0].factTypeId).toEqual(factTypeId);
        expect(facts[0].payload.readAll(ephemeralArrays)).toEqual([new Fr(7)]);
        expect(facts[0].originBlock.isNone()).toBe(true);
        // The None origin still occupies its discriminant and the origin's three fields on the wire, zero-filled.
        expect(FACT.serialization!.fn(facts[0]).slice(-4)).toEqual(times(4, () => Fr.ZERO));
      });

      it('returns None for an unrecorded collection', async () => {
        const oracle = makeOracle({ scopes: [scope] });
        const result = await oracle.getFactCollection(contractAddress, accountScope(), typeId, collectionId);
        expect(result.isNone()).toBe(true);
        // The None still occupies its discriminant and the collection's six fields on the wire, zero-filled.
        expect(ORACLE_REGISTRY.aztec_utl_getFactCollection.serializeReturn(result)).toEqual(
          times(7, () => toACVMField(Fr.ZERO)),
        );
      });

      it('returns only the surviving collections of a type after some are removed', async () => {
        const oracle = makeOracle({ scopes: [scope] });

        // Record a fact into a handful of collections of the same type, each with a distinct id, so we can tell which
        // ones come back.
        const ids = [1, 2, 3, 4, 5];
        for (const id of ids) {
          await oracle.recordFact(
            contractAddress,
            accountScope(),
            typeId,
            new Fr(id),
            factTypeId,
            payloadOf(100 + id),
            noBlock,
          );
        }

        // Remove two of them; the rest must remain.
        await oracle.deleteFactCollection(contractAddress, accountScope(), typeId, new Fr(2));
        await oracle.deleteFactCollection(contractAddress, accountScope(), typeId, new Fr(4));

        const collections = (await oracle.getFactCollectionsByType(contractAddress, accountScope(), typeId)).readAll(
          ephemeralArrays,
        );

        // Exactly the survivors come back (order is not guaranteed, so compare as a set).
        const survivingIds = collections
          .map(collection => collection.factCollectionId.toNumber())
          .sort((a, b) => a - b);
        expect(survivingIds).toEqual([1, 3, 5]);
      });

      it('stores a retractable fact when given an origin block', async () => {
        // Pin the finalized tip above the origin block so it classifies deterministically as finalized.
        l2TipsStore.getL2Tips.mockResolvedValue(makeL2Tips(100));
        const oracle = makeOracle({ scopes: [scope] });
        const originBlock = Option.some<BlockReference>({ blockNumber: 5, blockHash: new Fr(0xabc) });
        await oracle.recordFact(
          contractAddress,
          accountScope(),
          typeId,
          collectionId,
          factTypeId,
          payloadOf(42),
          originBlock,
        );

        const result = await oracle.getFactCollection(contractAddress, accountScope(), typeId, collectionId);
        expect(result.isSome()).toBe(true);
        const facts = result.value!.facts.readAll(ephemeralArrays);
        expect(facts).toHaveLength(1);
        expect(facts[0].originBlock.isSome()).toBe(true);
        expect(facts[0].originBlock.value!).toEqual({
          blockNumber: 5,
          blockHash: new Fr(0xabc),
          blockState: OriginBlockState.Finalized,
        });
      });

      it('records and reads a public fact with no allowed accounts', async () => {
        const oracle = makeOracle({ scopes: [] });
        const publicScope: FactScope = { type: 'public' };
        await oracle.recordFact(contractAddress, publicScope, typeId, collectionId, factTypeId, payloadOf(7), noBlock);

        const collection = (await oracle.getFactCollection(contractAddress, publicScope, typeId, collectionId)).value!;
        expect(collection.scope).toEqual(publicScope);
        expect(collection.facts.readAll(ephemeralArrays).map(fact => fact.payload.readAll(ephemeralArrays))).toEqual([
          [new Fr(7)],
        ]);

        const collections = (await oracle.getFactCollectionsByType(contractAddress, publicScope, typeId)).readAll(
          ephemeralArrays,
        );
        expect(collections.map(c => c.scope)).toEqual([publicScope]);
      });

      it('rejects access to another contract', async () => {
        const oracle = makeOracle({ scopes: [scope] });
        const otherContract = await AztecAddress.random();
        expect(() =>
          oracle.recordFact(otherContract, accountScope(), typeId, collectionId, factTypeId, payloadOf(1), noBlock),
        ).toThrow(/not allowed to act as/);
      });

      it('rejects a scope outside the allowed list', async () => {
        const oracle = makeOracle({ scopes: [scope] });
        const otherScope = await AztecAddress.random();
        expect(() =>
          oracle.recordFact(
            contractAddress,
            { type: 'account', account: otherScope },
            typeId,
            collectionId,
            factTypeId,
            payloadOf(1),
            noBlock,
          ),
        ).toThrow(/not in the allowed scopes/);
      });
    });

    const makeOracle = (overrides?: Partial<UtilityExecutionOracleArgs> & { contractAddress?: AztecAddress }) => {
      const { contractAddress: contractAddressOverride, ...rest } = overrides ?? {};
      const scopes = rest.scopes ?? [];
      const changeSetId = 'test-change-set-id';
      const caches = createPxeCaches();
      return new UtilityExecutionOracle({
        callContext: CallContext.from({
          msgSender: AztecAddress.NULL_MSG_SENDER,
          contractAddress: contractAddressOverride ?? contractAddress,
          functionSelector: FunctionSelector.empty(),
          isStaticCall: true,
        }),
        authWitnesses: [],
        capsules: [],
        anchorBlockHeader,
        anchoredContractData: new AnchoredContractData(contractStore, contractClassService, anchorBlockHeader),
        buildServices: address =>
          buildServices({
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
            contractAddress: address,
            anchorBlockHeader,
            scopes,
            changeSetId,
          }),
        aztecNode,
        txResolver,
        contractSyncService,
        changeSetId,
        pendingNotes: undefined,
        scopes,
        simulator,
        utilityExecutor: () => Promise.resolve(),
        transientArrays: new TransientArrays(),
        ephemeralArrays: new EphemeralArrays(),
        ...rest,
      });
    };
  });
});

const ALL_STREAM_KINDS = BoundedVec.from({ data: STREAM_KINDS, maxLength: STREAM_KINDS.length });
