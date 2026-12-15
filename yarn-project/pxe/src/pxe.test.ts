import { BBBundlePrivateKernelProver } from '@aztec-labs/bb-prover/client/bundle';
import { MAX_TX_LIFETIME } from '@aztec-labs/constants';
import type { L1ContractAddresses } from '@aztec-labs/ethereum/l1-contract-addresses';
import { BlockNumber, CheckpointNumber, IndexWithinCheckpoint } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecLMDBStoreV2, openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { TestContractArtifact } from '@aztec-labs/noir-test-contracts.js/Test';
import { BundledProtocolContractsProvider } from '@aztec-labs/protocol-contracts/providers/bundle';
import { WASMSimulator } from '@aztec-labs/simulator/client';
import { getStandardAuthRegistry } from '@aztec-labs/standard-contracts/auth-registry';
import { getStandardHandshakeRegistry } from '@aztec-labs/standard-contracts/handshake-registry';
import {
  STANDARD_MULTI_CALL_ENTRYPOINT_ADDRESS,
  getStandardMultiCallEntrypoint,
} from '@aztec-labs/standard-contracts/multi-call-entrypoint';
import { EventSelector, FunctionType } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type BlockData,
  BlockHash,
  GENESIS_BLOCK_HEADER_HASH,
  GENESIS_CHECKPOINT_HEADER_HASH,
} from '@aztec-labs/stdlib/block';
import { emptyChainConfig } from '@aztec-labs/stdlib/config';
import {
  CompleteAddress,
  SerializableContractInstancePreimage,
  getContractClassFromArtifact,
} from '@aztec-labs/stdlib/contract';
import type { AztecNode, AztecNodeDebug, BlockResponse } from '@aztec-labs/stdlib/interfaces/client';
import { computeAddressSecret, deriveKeys } from '@aztec-labs/stdlib/keys';
import {
  MessagingSecret,
  OnchainDeliveryMode,
  deriveEcdhSharedSecretPoint,
  protectFromForgery,
} from '@aztec-labs/stdlib/logs';
import {
  makeInvalidAztecAddress,
  randomContractArtifact,
  randomContractInstanceWithAddress,
  randomDeployedContract,
  randomPrivateLogResult,
} from '@aztec-labs/stdlib/testing';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { BlockHeader, GlobalVariables, TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import { mock } from 'jest-mock-extended';
import type { MockProxy } from 'jest-mock-extended/lib/Mock.js';

import type { PXEConfig } from './config/index.js';
import { PXE, type PackedPrivateEvent } from './pxe.js';
import { PrivateEventStore } from './storage/private_event_store/private_event_store.js';
import { computeSiloedTagForIndex, extractTags } from './tagging/testing/tag_query_test_utils.js';

describe('PXE', () => {
  let pxe: PXE;
  let kvStore: AztecLMDBStoreV2;
  let node: MockProxy<AztecNode>;
  let nodeDebug: MockProxy<AztecNodeDebug>;
  let createTestPxe: (configOverrides?: Partial<PXEConfig>) => Promise<PXE>;
  const lastKnownBlockNumber = BlockNumber(42);

  beforeAll(async () => {
    kvStore = await openTmpStore('test');
    node = mock<AztecNode>();
    nodeDebug = mock<AztecNodeDebug>();
    const simulator = new WASMSimulator();
    const kernelProver = new BBBundlePrivateKernelProver(simulator);
    const protocolContractsProvider = new BundledProtocolContractsProvider();
    const preloadedContractsProvider = {
      getPreloadedContracts: async () => [
        await getStandardMultiCallEntrypoint(),
        await getStandardAuthRegistry(),
        await getStandardHandshakeRegistry(),
      ],
    };
    const config: PXEConfig = {
      ...emptyChainConfig,
      l2BlockBatchSize: 50,
      dataDirectory: undefined,
      dataStoreMapSizeKb: 1024 * 1024,
      rollupAddress: EthAddress.random(),
      l1ChainId: 31337,
      rollupVersion: 1,
      autoSync: true,
      concurrentContractSyncEnabled: false,
    };

    // Mock getNodeInfo which is called during PXE creation
    const mockedContracts: L1ContractAddresses = {
      rollupAddress: EthAddress.random(),
      registryAddress: EthAddress.random(),
      inboxAddress: EthAddress.random(),
      outboxAddress: EthAddress.random(),
      feeJuiceAddress: EthAddress.random(),
      stakingAssetAddress: EthAddress.random(),
      feeJuicePortalAddress: EthAddress.random(),
      governanceAddress: EthAddress.random(),
      coinIssuerAddress: EthAddress.random(),
      rewardDistributorAddress: EthAddress.random(),
      governanceProposerAddress: EthAddress.random(),
    };
    node.getNodeInfo.mockResolvedValue({
      nodeVersion: '1.0.0',
      l1ChainId: 31337,
      rollupVersion: 1,
      enr: undefined,
      l1ContractAddresses: mockedContracts,
      protocolContractAddresses: {
        classRegistry: await AztecAddress.random(),
        feeJuice: await AztecAddress.random(),
        instanceRegistry: await AztecAddress.random(),
        multiCallEntrypoint: await AztecAddress.random(),
      },
      realProofs: true,
      txsLimits: { gas: { daGas: 117_668, l2Gas: 6_540_000 } },
    });

    createTestPxe = async (configOverrides = {}) =>
      PXE.create({
        node,
        nodeDebug,
        store: await openTmpStore('test'),
        proofCreator: kernelProver,
        simulator,
        protocolContractsProvider,
        preloadedContractsProvider,
        config: { ...config, ...configOverrides },
      });
    pxe = await PXE.create({
      node,
      nodeDebug,
      store: kvStore,
      proofCreator: kernelProver,
      simulator,
      protocolContractsProvider,
      preloadedContractsProvider,
      config,
    });
  }, 120_000);

  it('registers an account and returns it as an account only and not as a recipient', async () => {
    const privacyKeys = await deriveKeys(Fr.random());
    const randomPartialAddress = Fr.random();
    const completeAddress = await pxe.registerAccount(privacyKeys, randomPartialAddress);

    // Check that the account is correctly registered using the getAccounts and getRecipients methods
    const accounts = await pxe.getRegisteredAccounts();
    expect(accounts).toContainEqual(completeAddress);
  });

  it('refuses to register an invalid address as a sender', async () => {
    await expect(
      pxe.registerMessagingSecretSource({ kind: 'address-derived', sender: makeInvalidAztecAddress() }),
    ).rejects.toThrow(/not valid/);
  });

  it('does not throw when registering the same account twice (just ignores the second attempt)', async () => {
    const privacyKeys = await deriveKeys(Fr.random());
    const randomPartialAddress = Fr.random();

    await pxe.registerAccount(privacyKeys, randomPartialAddress);
    await pxe.registerAccount(privacyKeys, randomPartialAddress);
  });

  it('does not add a keystore account to the sender address book when registered as a sender', async () => {
    const { address } = await pxe.registerAccount(await deriveKeys(Fr.random()), Fr.random());
    await pxe.registerMessagingSecretSource({ kind: 'address-derived', sender: address });
    const senders = await pxe.getMessagingSecretSources({ kind: 'address-derived' });
    const senderAddresses = senders.map(s => s.sender.toString());
    expect(senderAddresses).not.toContain(address.toString());
  });

  it('adds a keystore account as a sender when PXE does not treat its accounts as senders', async () => {
    const explicitSendersPxe = await createTestPxe({ implicitAccountSenders: false });
    try {
      const { address } = await explicitSendersPxe.registerAccount(await deriveKeys(Fr.random()), Fr.random());
      await explicitSendersPxe.registerMessagingSecretSource({ kind: 'address-derived', sender: address });

      const senders = await explicitSendersPxe.getMessagingSecretSources({ kind: 'address-derived' });
      expect(senders.map(s => s.sender)).toEqual([address]);
    } finally {
      await explicitSendersPxe.stop();
    }
  });

  it('refuses to find new logs for an address that is not an account', async () => {
    await expect(
      pxe.findAccountsWithNewLogs({ contracts: [], accounts: [await AztecAddress.random()] }),
    ).rejects.toThrow(/not an account of this PXE/);
  });

  it('lists registered senders and arbitrary secrets together', async () => {
    const sender = (await CompleteAddress.random()).address;
    const recipient = (await CompleteAddress.random()).address;
    const secret = await Point.random();

    await pxe.registerMessagingSecretSource({ kind: 'address-derived', sender });
    await pxe.registerMessagingSecretSource({ kind: 'arbitrary-secret', recipient, secret });

    expect(await pxe.getMessagingSecretSources()).toEqual(
      expect.arrayContaining([
        { kind: 'address-derived', sender },
        { kind: 'arbitrary-secret', recipient, secret },
      ]),
    );
  });

  it('filters messaging secret sources by kind', async () => {
    const sender = (await CompleteAddress.random()).address;
    const recipient = (await CompleteAddress.random()).address;
    const secret = await Point.random();

    await pxe.registerMessagingSecretSource({ kind: 'address-derived', sender });
    await pxe.registerMessagingSecretSource({ kind: 'arbitrary-secret', recipient, secret });

    const senders = await pxe.getMessagingSecretSources({ kind: 'address-derived' });
    expect(senders).toContainEqual({ kind: 'address-derived', sender });
    expect(senders).not.toContainEqual({ kind: 'arbitrary-secret', recipient, secret });

    const secrets = await pxe.getMessagingSecretSources({ kind: 'arbitrary-secret' });
    expect(secrets).toContainEqual({ kind: 'arbitrary-secret', recipient, secret });
    expect(secrets).not.toContainEqual({ kind: 'address-derived', sender });
  });

  it('removes registered senders and arbitrary secrets', async () => {
    const sender = (await CompleteAddress.random()).address;
    const recipient = (await CompleteAddress.random()).address;
    const secret = await Point.random();

    await pxe.registerMessagingSecretSource({ kind: 'address-derived', sender });
    await pxe.registerMessagingSecretSource({ kind: 'arbitrary-secret', recipient, secret });

    await pxe.removeMessagingSecretSource({ kind: 'address-derived', sender });
    await pxe.removeMessagingSecretSource({ kind: 'arbitrary-secret', recipient, secret });

    const remaining = await pxe.getMessagingSecretSources();
    expect(remaining).not.toContainEqual({ kind: 'address-derived', sender });
    expect(remaining).not.toContainEqual({ kind: 'arbitrary-secret', recipient, secret });
  });

  it('registers a handshake by ephemeral key and lists its derived shared secret', async () => {
    const privacyKeys = await deriveKeys(Fr.random());
    const completeAddress = await pxe.registerAccount(privacyKeys, Fr.random());
    const recipient = completeAddress.address;
    const ephPk = (await Point.random()).x;

    await pxe.registerMessagingSecretSource({ kind: 'handshake', recipient, ephPk });

    const addressSecret = await computeAddressSecret(
      await completeAddress.getPreaddress(),
      privacyKeys.masterIncomingViewingSecretKey,
    );
    const ephPkPoint = await Point.fromXAndSign(ephPk, true);
    const expectedSecret = await protectFromForgery(
      await deriveEcdhSharedSecretPoint(addressSecret, ephPkPoint),
      ephPkPoint,
      await recipient.toAddressPoint(),
    );
    expect(await pxe.getMessagingSecretSources({ kind: 'handshake' })).toContainEqual({
      kind: 'handshake',
      recipient,
      secret: expectedSecret,
    });
  });

  it('ignores a handshake registered twice for the same ephemeral key', async () => {
    const { address: recipient } = await pxe.registerAccount(await deriveKeys(Fr.random()), Fr.random());
    const ephPk = (await Point.random()).x;

    await pxe.registerMessagingSecretSource({ kind: 'handshake', recipient, ephPk });
    await pxe.registerMessagingSecretSource({ kind: 'handshake', recipient, ephPk });

    const secrets = await pxe.getMessagingSecretSources({ kind: 'handshake' });
    expect(secrets.filter(s => s.recipient.equals(recipient))).toHaveLength(1);
  });

  it('refuses to register a handshake for a recipient that is not an account', async () => {
    const recipient = (await CompleteAddress.random()).address;
    await expect(
      pxe.registerMessagingSecretSource({ kind: 'handshake', recipient, ephPk: (await Point.random()).x }),
    ).rejects.toThrow(/not an account/);
  });

  it('refuses to register a handshake whose ephemeral key x-coordinate is not on the curve', async () => {
    const { address: recipient } = await pxe.registerAccount(await deriveKeys(Fr.random()), Fr.random());
    // x = 3 is not a valid x-coordinate on the Grumpkin curve
    const ephPk = new Fr(3);
    await expect(pxe.registerMessagingSecretSource({ kind: 'handshake', recipient, ephPk })).rejects.toThrow(
      `Ephemeral public key x-coordinate ${ephPk} does not correspond to a Grumpkin curve point.`,
    );
  });

  it('removes a registered handshake by its listed secret', async () => {
    const { address: recipient } = await pxe.registerAccount(await deriveKeys(Fr.random()), Fr.random());
    const ephPk = (await Point.random()).x;

    await pxe.registerMessagingSecretSource({ kind: 'handshake', recipient, ephPk });

    const [listed] = (await pxe.getMessagingSecretSources({ kind: 'handshake' })).filter(s =>
      s.recipient.equals(recipient),
    );
    await pxe.removeMessagingSecretSource(listed);

    const secrets = await pxe.getMessagingSecretSources({ kind: 'handshake' });
    expect(secrets.filter(s => s.recipient.equals(recipient))).toHaveLength(0);
  });

  it('successfully adds a contract', async () => {
    const contracts = await Promise.all([randomDeployedContract(), randomDeployedContract()]);
    for (const contract of contracts) {
      await pxe.registerContract(contract.instance);
    }

    const expectedContractAddresses = contracts.map(contract => contract.instance.address);
    const contractAddresses = await pxe.getContracts();
    expect(contractAddresses).toEqual(expect.arrayContaining(expectedContractAddresses));
  });

  it('preloads the standard multi-call entrypoint on creation', async () => {
    const { instance: expectedInstance, artifact: expectedArtifact } = await getStandardMultiCallEntrypoint();
    const instance = await pxe.getContractInstance(STANDARD_MULTI_CALL_ENTRYPOINT_ADDRESS);
    expect(instance).toEqual(
      new SerializableContractInstancePreimage(expectedInstance).withAddress(expectedInstance.address),
    );

    const artifact = await pxe.getContractArtifact(expectedInstance.currentContractClassId);
    expect(artifact).toEqual(expectedArtifact);
  });

  it('registers a class and adds a contract for it', async () => {
    const artifact = randomContractArtifact();
    const contractClass = await getContractClassFromArtifact(artifact);
    const contractClassId = contractClass.id;
    const instance = await randomContractInstanceWithAddress({ contractClassId });

    await pxe.registerContractClass(artifact);
    expect(await pxe.getContractArtifact(contractClassId)).toEqual(artifact);

    await pxe.registerContract(instance);
    expect(await pxe.getContractInstance(instance.address)).toEqual(
      new SerializableContractInstancePreimage(instance).withAddress(instance.address),
    );
  });

  it('registers an instance and returns its derived address without checking the class is present', async () => {
    // Registration performs no validation and ignores any caller-supplied address: it derives the address from the
    // preimage and stores the instance. A missing class only surfaces when the contract is later simulated.
    const instance = await randomContractInstanceWithAddress();
    await expect(pxe.registerContract(instance)).resolves.toEqual(instance.address);
    expect(await pxe.getContractInstance(instance.address)).toEqual(
      new SerializableContractInstancePreimage(instance).withAddress(instance.address),
    );
  });

  it('does not call registerContractFunctionSignatures for classes without public functions', async () => {
    const artifact = randomContractArtifact();
    nodeDebug.registerContractFunctionSignatures.mockClear();

    await pxe.registerContractClass(artifact);

    expect(nodeDebug.registerContractFunctionSignatures).not.toHaveBeenCalled();
  });

  it('calls registerContractFunctionSignatures for classes with public functions', async () => {
    const artifact = randomContractArtifact();
    artifact.functions = [
      {
        name: 'my_public_fn',
        functionType: FunctionType.PUBLIC,
        isOnlySelf: false,
        isStatic: false,
        isInitializer: false,
        parameters: [],
        errorTypes: {},
        bytecode: Buffer.from(''),
        debugSymbols: '',
      },
    ];
    nodeDebug.registerContractFunctionSignatures.mockClear();

    await pxe.registerContractClass(artifact);

    expect(nodeDebug.registerContractFunctionSignatures).toHaveBeenCalledWith(['my_public_fn()']);
  });

  /** Mocks the node into serving a chain with no logs, whose tip is {@link lastKnownBlockNumber}. */
  function mockChainWithNoLogs() {
    const globalVariables = GlobalVariables.empty({
      blockNumber: lastKnownBlockNumber,
    });
    const blockHeader = BlockHeader.empty({
      globalVariables,
    });
    const blockHash = BlockHash.random();
    const archive = AppendOnlyTreeSnapshot.empty();
    const checkpointNumber = CheckpointNumber.fromBlockNumber(lastKnownBlockNumber);
    const blockResponse: BlockResponse = {
      header: blockHeader,
      archive,
      hash: blockHash,
      checkpointNumber,
      indexWithinCheckpoint: IndexWithinCheckpoint.ZERO,
      number: lastKnownBlockNumber,
    };
    const blockData: BlockData = {
      header: blockHeader,
      archive,
      blockHash,
      checkpointNumber,
      indexWithinCheckpoint: IndexWithinCheckpoint.ZERO,
    };
    node.getBlock.mockResolvedValue(blockResponse);
    node.getBlockData.mockResolvedValue(blockData);

    // Mock getChainTips which is needed for syncing tagged logs
    const tipId = {
      block: { number: lastKnownBlockNumber, hash: GENESIS_BLOCK_HEADER_HASH.toString() },
      checkpoint: {
        number: CheckpointNumber.fromBlockNumber(lastKnownBlockNumber),
        hash: GENESIS_CHECKPOINT_HEADER_HASH.toString(),
      },
    };
    node.getChainTips.mockResolvedValue({
      proposed: { number: lastKnownBlockNumber, hash: GENESIS_BLOCK_HEADER_HASH.toString() },
      checkpointed: tipId,
      proven: tipId,
      finalized: tipId,
    });

    // Used to sync private logs from the node - the return array needs to have the same length as the number of tags
    // on the input.
    node.getPrivateLogsByTags.mockImplementation(query => Promise.resolve(query.tags.map(() => [])));
  }

  describe('reserveTaggingIndex', () => {
    let recipient: AztecAddress;
    let contractAddress: AztecAddress;

    beforeEach(async () => {
      mockChainWithNoLogs();
      ({ address: recipient } = await pxe.registerAccount(await deriveKeys(Fr.random()), Fr.random()));
      contractAddress = await AztecAddress.random();
    });

    it('reserves an index until the last block that can include a tx anchored at the current one', async () => {
      const { index, expirationTimestamp } = await pxe.reserveTaggingIndex({ recipient, contractAddress });

      expect(index).toBe(0);
      const anchorBlockHeader = await pxe.getSyncedBlockHeader();
      expect(expirationTimestamp).toBe(anchorBlockHeader.globalVariables.timestamp + BigInt(MAX_TX_LIFETIME));
    });

    it('reserves a different index each time', async () => {
      const first = await pxe.reserveTaggingIndex({ recipient, contractAddress });
      const second = await pxe.reserveTaggingIndex({ recipient, contractAddress });

      expect(second.index).toBe(first.index + 1);
    });

    it('reserves the indexes of each contract separately', async () => {
      await pxe.reserveTaggingIndex({ recipient, contractAddress });

      const { index } = await pxe.reserveTaggingIndex({ recipient, contractAddress: await AztecAddress.random() });
      expect(index).toBe(0);
    });

    it('reserves the indexes of each recipient separately', async () => {
      await pxe.reserveTaggingIndex({ recipient, contractAddress });

      const { address: other } = await pxe.registerAccount(await deriveKeys(Fr.random()), Fr.random());
      const { index } = await pxe.reserveTaggingIndex({ recipient: other, contractAddress });
      expect(index).toBe(0);
    });

    it('skips an index found onchain', async () => {
      const { masterTaggingSecretKey } = await pxe.getAccountSecretKeys(recipient);
      const secret = await MessagingSecret.computeFromRecipientTsk(
        masterTaggingSecretKey,
        contractAddress,
        recipient,
        OnchainDeliveryMode.UNCONSTRAINED,
      );
      const usedIndex = 4;
      const usedTag = await computeSiloedTagForIndex(secret, usedIndex);
      node.getPrivateLogsByTags.mockImplementation(query =>
        Promise.resolve(
          extractTags(query).map(tag =>
            tag.equals(usedTag)
              ? [randomPrivateLogResult({ tag: tag.value, blockNumber: lastKnownBlockNumber, txHash: TxHash.random() })]
              : [],
          ),
        ),
      );

      const { index } = await pxe.reserveTaggingIndex({ recipient, contractAddress });
      expect(index).toBe(usedIndex + 1);
    });

    it('refuses to reserve an index for a recipient that is not an account', async () => {
      const { address } = await CompleteAddress.random();

      await expect(pxe.reserveTaggingIndex({ recipient: address, contractAddress })).rejects.toThrow(/not an account/);
    });
  });

  // These tests are meant to quickly exercise PXE as a frontier API so we don't need to rely on slower E2E tests
  // (which in turn are more meaningful for acceptance). For finer grained tests check out
  // storage/private_event_store.test.ts
  describe('getPrivateEvents', () => {
    let contractAddress: AztecAddress;
    let eventSelector: EventSelector;
    let l2BlockHash: BlockHash;
    let scope: AztecAddress;
    let privateEventStore: PrivateEventStore;

    beforeEach(async () => {
      mockChainWithNoLogs();

      // Read when PXE resolves the current class id of a contract instance at the anchor block. Returning undefined
      // makes the contract class service fall back to the local instance's originalContractClassId.
      node.getContract.mockResolvedValue(undefined);

      // Necessary to sync contract private state
      await pxe.registerContractClass(TestContractArtifact);
      const contractClass = await getContractClassFromArtifact(TestContractArtifact);
      const contractClassId = contractClass.id;
      const contractInstance = await randomContractInstanceWithAddress({ contractClassId });
      await pxe.registerContract(contractInstance);

      contractAddress = contractInstance.address;
      eventSelector = EventSelector.random();
      l2BlockHash = BlockHash.random();

      scope = await AztecAddress.random();

      privateEventStore = new PrivateEventStore(kvStore);
      // Leave a change set open for the tests to operate under: every store operation requires one.
      privateEventStore.beginChangeSet('test');
    });

    let eventCounter = 0;

    async function storeEvent(blockNumber?: number): Promise<PackedPrivateEvent> {
      const event = {
        packedEvent: [Fr.random(), Fr.random()],
        randomness: Fr.random(),
        l2BlockNumber: BlockNumber(blockNumber ?? lastKnownBlockNumber),
        l2BlockHash,
        txHash: TxHash.random(),
        eventSelector,
      };

      const siloedEventCommitment = Fr.random();

      await privateEventStore.storePrivateEventLog(
        eventSelector,
        event.randomness,
        event.packedEvent,
        siloedEventCommitment,
        {
          contractAddress,
          scope,
          txHash: event.txHash,
          l2BlockNumber: event.l2BlockNumber,
          l2BlockHash: event.l2BlockHash,
          txIndexInBlock: 0,
          eventIndexInTx: eventCounter++,
        },
        'test',
      );

      return event;
    }

    it('returns private events', async () => {
      // Store a couple of events to exercise `getPrivateEvents`
      const event1 = await storeEvent();
      const event2 = await storeEvent();
      await privateEventStore.commitChangeSet('test');

      const events = await pxe.getPrivateEvents(eventSelector, {
        contractAddress,
        fromBlock: lastKnownBlockNumber,
        scopes: [scope],
      });

      expect(events).toEqual([event1, event2]);
    });

    it('returns no events', async () => {
      const events = await pxe.getPrivateEvents(eventSelector, {
        contractAddress,
        fromBlock: lastKnownBlockNumber,
        scopes: [scope],
      });

      expect(events).toEqual([]);
    });

    describe('filtering', () => {
      let eventsInPastBlocks: PackedPrivateEvent[];
      let eventsInLatestKnownBlock: PackedPrivateEvent[];

      beforeEach(async () => {
        eventsInPastBlocks = await Promise.all([
          storeEvent(lastKnownBlockNumber - 1),
          storeEvent(lastKnownBlockNumber - 1),
        ]);

        eventsInLatestKnownBlock = await Promise.all([
          storeEvent(lastKnownBlockNumber),
          storeEvent(lastKnownBlockNumber),
        ]);

        // Events in not-yet-synced blocks; stored only to verify they are filtered out.
        await Promise.all([storeEvent(lastKnownBlockNumber + 1), storeEvent(lastKnownBlockNumber + 1)]);

        await privateEventStore.commitChangeSet('test');
      });

      it('filters by txHash', async () => {
        const events = await pxe.getPrivateEvents(eventSelector, {
          contractAddress,
          scopes: [scope],
          txHash: eventsInLatestKnownBlock[1].txHash,
        });

        expect(events).toEqual([eventsInLatestKnownBlock[1]]);
      });

      it('filters by block', async () => {
        const events = await pxe.getPrivateEvents(eventSelector, {
          contractAddress,
          scopes: [scope],
          fromBlock: BlockNumber(lastKnownBlockNumber - 1),
          toBlock: lastKnownBlockNumber,
        });

        expect(events).toEqual([...eventsInPastBlocks]);
      });
    });
  });
  // Note: Not testing a successful run of `proveTx`, `sendTx`, `getTxReceipt` and `executeUtility` here as it
  //       requires a larger setup and it's sufficiently tested in the e2e tests.
});
