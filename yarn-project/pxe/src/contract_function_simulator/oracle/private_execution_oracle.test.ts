import { MAX_PROCESSABLE_L2_GAS, MAX_TX_DA_GAS } from '@aztec-labs/constants';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Point } from '@aztec-labs/foundation/curves/grumpkin';
import { KeyStore } from '@aztec-labs/key-store';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { WASMSimulator } from '@aztec-labs/simulator/client';
import { FunctionSelector } from '@aztec-labs/stdlib/abi';
import type { AuthWitness } from '@aztec-labs/stdlib/auth-witness';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash, type L2TipsProvider } from '@aztec-labs/stdlib/block';
import { CompleteAddress } from '@aztec-labs/stdlib/contract';
import { Gas, GasFees, GasSettings } from '@aztec-labs/stdlib/gas';
import { siloNullifier } from '@aztec-labs/stdlib/hash';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/server';
import { deriveKeys } from '@aztec-labs/stdlib/keys';
import {
  DeliveryMode,
  OnchainDeliveryMode,
  computeAddressDerivedPreMessagingSecret,
  computeArbitrarySecretPreMessagingSecret,
  computeRecipientTskPreMessagingSecret,
} from '@aztec-labs/stdlib/logs';
import { makeInvalidAztecAddress } from '@aztec-labs/stdlib/testing';
import { BlockHeader, CallContext, type Capsule, TxContext } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { type MockProxy, mock } from 'jest-mock-extended';

import type { ContractSyncService } from '../../contract/contract_sync_service.js';
import type { EventService } from '../../events/event_service.js';
import type {
  AuthorizeClassicalDelivery,
  ClassicalDeliveryAuthorizationRequest,
} from '../../hooks/authorize_classical_delivery.js';
import type { ResolveCustomRequest } from '../../hooks/resolve_custom_request.js';
import {
  type MessagingSecretStrategy,
  type MessagingSecretStrategyRequest,
  type ResolveMessagingSecretStrategy,
  defaultMessagingSecretStrategy,
} from '../../hooks/resolve_messaging_secret_strategy.js';
import { KeyService } from '../../keys/key_service.js';
import type { LogService } from '../../logs/log_service.js';
import type { TxResolverService } from '../../messages/tx_resolver_service.js';
import type { NoteService } from '../../notes/note_service.js';
import { createPxeCaches } from '../../pxe_caches.js';
import type { AddressStore } from '../../storage/address_store/address_store.js';
import type { CapsuleService } from '../../storage/capsule_store/capsule_service.js';
import type { FactService } from '../../storage/fact_store/index.js';
import type { SenderTaggingStore } from '../../storage/tagging_store/sender_tagging_store.js';
import type { AnchoredContractData } from '../anchored_contract_data.js';
import { EphemeralArrayService } from '../ephemeral_array_service.js';
import { ExecutionNoteCache } from '../execution_note_cache.js';
import { ExecutionTaggingIndexCache } from '../execution_tagging_index_cache.js';
import { HashedValuesCache } from '../hashed_values_cache.js';
import { EphemeralArray } from '../noir-structs/ephemeral_array.js';
import type { ExistingHandshake } from '../noir-structs/existing_handshake.js';
import { Option } from '../noir-structs/option.js';
import type { RecipientInfo } from '../noir-structs/recipient_info.js';
import { TransientArrayService } from '../transient_array_service.js';
import { PrivateExecutionOracle, type PrivateExecutionOracleArgs } from './private_execution_oracle.js';

const INVALID_ADDRESS = makeInvalidAztecAddress();

describe('PrivateExecutionOracle', () => {
  let contractAddress: AztecAddress;
  let callContext: CallContext;
  let txContext: TxContext;

  beforeAll(async () => {
    contractAddress = await AztecAddress.random();
    callContext = new CallContext(
      AztecAddress.fromFieldUnsafe(Fr.MAX_FIELD_VALUE),
      contractAddress,
      FunctionSelector.empty(),
      false,
    );
    txContext = TxContext.from({
      chainId: new Fr(10),
      version: new Fr(20),
      gasSettings: GasSettings.fallback({
        gasLimits: new Gas(MAX_TX_DA_GAS, MAX_PROCESSABLE_L2_GAS),
        maxFeesPerGas: new GasFees(10, 10),
      }),
    });
  });

  describe('senderForTags', () => {
    it('returns the initial default', async () => {
      const wallet = await AztecAddress.random();
      const oracle = makeOracle({ senderForTags: wallet });

      const result = await oracle.getSenderForTags();
      expect(result.value).toEqual(wallet);
    });

    it('returns none when no default was provided', async () => {
      const oracle = makeOracle();

      const result = await oracle.getSenderForTags();
      expect(result.isNone()).toBe(true);
    });
  });

  describe('getAddressDerivedPreMessagingSecret', () => {
    it('rejects a sender outside the execution scopes', async () => {
      const inScopeSender = await AztecAddress.random();
      const outOfScopeSender = await AztecAddress.random();
      const recipient = await AztecAddress.random();
      const oracle = makeOracle({ scopes: [inScopeSender] });

      await expect(oracle.getAddressDerivedPreMessagingSecret(outOfScopeSender, recipient)).rejects.toThrow(
        'is not in the allowed scopes list',
      );
    });

    it('rejects a sender inside the execution scopes whose keys are not held', async () => {
      const sender = await AztecAddress.random();
      const recipient = await AztecAddress.random();
      const oracle = makeOracle({ scopes: [sender], keyStore: await makeEmptyKeyStore() });

      await expect(oracle.getAddressDerivedPreMessagingSecret(sender, recipient)).rejects.toThrow(
        `keys of account ${sender}, which are not held`,
      );
    });

    it('returns a secret for a sender inside the execution scopes', async () => {
      const account = await makeAccount();
      const recipient = (await CompleteAddress.random()).address;

      const oracle = makeOracle(account.oracleArgs);

      const result = await oracle.getAddressDerivedPreMessagingSecret(account.address, recipient);
      expect(result.isSome()).toBe(true);
    });

    it('returns none for an invalid recipient', async () => {
      const account = await makeAccount();

      const oracle = makeOracle(account.oracleArgs);

      const result = await oracle.getAddressDerivedPreMessagingSecret(account.address, INVALID_ADDRESS);
      expect(result.isNone()).toBe(true);
    });
  });

  describe('resolveMessagingSecretStrategy', () => {
    const NO_RECIPIENT_INFO: RecipientInfo = { existingHandshake: Option.none(), hasPostQuantumPublicKey: false };
    const recipientInfo = (overrides: Partial<RecipientInfo>): RecipientInfo => ({
      ...NO_RECIPIENT_INFO,
      ...overrides,
    });

    let sender: AztecAddress;
    let recipient: AztecAddress;

    beforeAll(async () => {
      sender = await AztecAddress.random();
      recipient = await AztecAddress.random();
    });

    it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
      'defaults a %s self-send to the recipient tsk',
      async deliveryMode => {
        const account = await makeAccount();
        const oracle = makeOracle(account.oracleArgs);

        await expect(
          oracle.resolveMessagingSecretStrategyV3(account.address, account.address, deliveryMode, NO_RECIPIENT_INFO),
        ).resolves.toEqual({
          type: 'recipient-tsk',
          preMessagingSecret: await recipientTskPreMessagingSecret(account),
        });
      },
    );

    it('defaults to a non-interactive handshake for a held recipient outside the execution scopes', async () => {
      const account = await makeAccount();
      const oracle = makeOracle({ ...account.oracleArgs, scopes: [sender] });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          account.address,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).resolves.toEqual({ type: 'new-non-interactive-handshake' });
    });

    it('defaults to a post-quantum non-interactive handshake for unconstrained delivery to a post-quantum recipient', async () => {
      const oracle = makeOracle({ scopes: [sender] });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          recipientInfo({ hasPostQuantumPublicKey: true }),
        ),
      ).resolves.toEqual({ type: 'new-post-quantum-non-interactive-handshake' });
    });

    it('defaults to a non-interactive handshake for unconstrained delivery to a recipient without a post-quantum public key', async () => {
      const oracle = makeOracle({ scopes: [sender] });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          recipientInfo({ hasPostQuantumPublicKey: false }),
        ),
      ).resolves.toEqual({ type: 'new-non-interactive-handshake' });
    });

    it('defaults to a non-interactive handshake for constrained delivery to a post-quantum recipient', async () => {
      const oracle = makeOracle({ scopes: [sender] });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.CONSTRAINED,
          recipientInfo({ hasPostQuantumPublicKey: true }),
        ),
      ).resolves.toEqual({ type: 'new-non-interactive-handshake' });
    });

    it('defaults to a non-interactive handshake for a recipient in scope whose keys are not held', async () => {
      const oracle = makeOracle({ scopes: [recipient], keyStore: await makeEmptyKeyStore() });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          recipient,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).resolves.toEqual({ type: 'new-non-interactive-handshake' });
    });

    it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
      'defaults a %s self-send to the recipient tsk even when there is an existing handshake',
      async deliveryMode => {
        const account = await makeAccount();
        const oracle = makeOracle(account.oracleArgs);

        await expect(
          oracle.resolveMessagingSecretStrategyV3(
            account.address,
            account.address,
            deliveryMode,
            recipientInfo({ existingHandshake: Option.some({ postQuantum: true }) }),
          ),
        ).resolves.toEqual({
          type: 'recipient-tsk',
          preMessagingSecret: await recipientTskPreMessagingSecret(account),
        });
      },
    );

    it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
      'defaults to an existing handshake for %s delivery to a recipient outside the execution scopes',
      async deliveryMode => {
        const oracle = makeOracle({ scopes: [sender] });

        await expect(
          oracle.resolveMessagingSecretStrategyV3(
            sender,
            recipient,
            deliveryMode,
            recipientInfo({ existingHandshake: Option.some({ postQuantum: true }) }),
          ),
        ).resolves.toEqual({ type: 'existing-handshake' });
      },
    );

    it('defaults without a hook for a contract whose class cannot be resolved', async () => {
      const account = await makeAccount();
      const oracle = makeOracle({ ...account.oracleArgs, anchoredContractData: makeAnchoredContractData(undefined) });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          account.address,
          account.address,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).resolves.toEqual({ type: 'recipient-tsk', preMessagingSecret: await recipientTskPreMessagingSecret(account) });
    });

    it('lets a hook fall back to the default strategy', async () => {
      const account = await makeAccount();
      const hooks = { resolveMessagingSecretStrategy: defaultMessagingSecretStrategy };
      const oracle = makeOracle({ hooks, ...account.oracleArgs });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          account.address,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).resolves.toEqual({ type: 'recipient-tsk', preMessagingSecret: await recipientTskPreMessagingSecret(account) });
    });

    it('keeps a hooked interactive handshake on an unconstrained self-send', async () => {
      const { oracle } = makeHookedOracle({ strategy: { type: 'new-interactive-handshake' } });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(sender, sender, OnchainDeliveryMode.UNCONSTRAINED, NO_RECIPIENT_INFO),
      ).resolves.toEqual({
        type: 'new-interactive-handshake',
      });
    });

    it('resolves an address-derived strategy to its pre messaging secret', async () => {
      const account = await makeAccount();
      const { oracle } = makeHookedOracle({ strategy: { type: 'address-derived' }, ...account.oracleArgs });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          account.address,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).resolves.toEqual({
        type: 'address-derived',
        preMessagingSecret: await addressDerivedPreMessagingSecret(account, recipient),
      });
    });

    it('rejects an address-derived strategy for a sender outside the execution scopes', async () => {
      const { oracle } = makeHookedOracle({ strategy: { type: 'address-derived' }, scopes: [recipient] });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).rejects.toThrow('is not in the allowed scopes list');
    });

    it('rejects an address-derived strategy for an invalid recipient', async () => {
      const account = await makeAccount();
      const { oracle } = makeHookedOracle({ strategy: { type: 'address-derived' }, ...account.oracleArgs });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          account.address,
          INVALID_ADDRESS,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).rejects.toThrow(`invalid recipient ${INVALID_ADDRESS}`);
    });

    it.each([OnchainDeliveryMode.UNCONSTRAINED, OnchainDeliveryMode.CONSTRAINED])(
      'resolves a %s recipient-tsk strategy to the recipient tsk pre messaging secret whoever the sender is',
      async deliveryMode => {
        const account = await makeAccount();
        const { oracle } = makeHookedOracle({ strategy: { type: 'recipient-tsk' }, ...account.oracleArgs });

        await expect(
          oracle.resolveMessagingSecretStrategyV3(sender, account.address, deliveryMode, NO_RECIPIENT_INFO),
        ).resolves.toEqual({
          type: 'recipient-tsk',
          preMessagingSecret: await recipientTskPreMessagingSecret(account),
        });
      },
    );

    it('rejects a recipient-tsk strategy for a recipient outside the execution scopes', async () => {
      const account = await makeAccount();
      const { oracle } = makeHookedOracle({
        strategy: { type: 'recipient-tsk' },
        ...account.oracleArgs,
        scopes: [sender],
      });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          account.address,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).rejects.toThrow("chose the recipient-tsk strategy, which needs the recipient to be in the execution's scopes");
    });

    it('rejects a recipient-tsk strategy for a recipient whose keys are not held', async () => {
      const { oracle } = makeHookedOracle({
        strategy: { type: 'recipient-tsk' },
        scopes: [recipient],
        keyStore: await makeEmptyKeyStore(),
      });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).rejects.toThrow("chose the recipient-tsk strategy, which needs PXE to hold the recipient's keys");
    });

    it('app-silos a raw arbitrary-secret point before handing it to the contract', async () => {
      const point = await Point.random();
      const { oracle } = makeHookedOracle({ strategy: { type: 'arbitrary-secret', secret: point } });

      const expected = await computeArbitrarySecretPreMessagingSecret(point, contractAddress, recipient);
      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).resolves.toEqual({ type: 'arbitrary-secret', preMessagingSecret: expected });
    });

    it('keeps a hooked non-interactive handshake on an unconstrained self-send', async () => {
      const { oracle } = makeHookedOracle({ strategy: { type: 'new-non-interactive-handshake' } });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(sender, sender, OnchainDeliveryMode.UNCONSTRAINED, NO_RECIPIENT_INFO),
      ).resolves.toEqual({
        type: 'new-non-interactive-handshake',
      });
    });

    it('resolves an existing-handshake strategy for the contract to reuse the handshake', async () => {
      const { oracle } = makeHookedOracle({ strategy: { type: 'existing-handshake' } });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.CONSTRAINED,
          recipientInfo({ existingHandshake: Option.some({ postQuantum: false }) }),
        ),
      ).resolves.toEqual({ type: 'existing-handshake' });
    });

    it('applies a hooked new handshake even when a handshake exists', async () => {
      const { oracle } = makeHookedOracle({ strategy: { type: 'new-non-interactive-handshake' } });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          recipientInfo({ existingHandshake: Option.some({ postQuantum: false }) }),
        ),
      ).resolves.toEqual({ type: 'new-non-interactive-handshake' });
    });

    it('rejects a hooked existing-handshake strategy when there is no handshake', async () => {
      const { oracle } = makeHookedOracle({ strategy: { type: 'existing-handshake' } });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).rejects.toThrow(
        `The resolveMessagingSecretStrategy hook chose the existing-handshake strategy, which needs the sender to ` +
          `have established a handshake with the recipient, for a message from ${sender} to ${recipient} in contract ` +
          `${contractAddress}`,
      );
    });

    it('keeps a hooked post-quantum non-interactive handshake for unconstrained delivery to a post-quantum recipient', async () => {
      const { oracle } = makeHookedOracle({ strategy: { type: 'new-post-quantum-non-interactive-handshake' } });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          recipientInfo({ hasPostQuantumPublicKey: true }),
        ),
      ).resolves.toEqual({ type: 'new-post-quantum-non-interactive-handshake' });
    });

    it('rejects a hooked post-quantum non-interactive handshake to a recipient without a post-quantum public key', async () => {
      const { oracle } = makeHookedOracle({ strategy: { type: 'new-post-quantum-non-interactive-handshake' } });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).rejects.toThrow(
        'chose the new-post-quantum-non-interactive-handshake strategy, which needs the recipient to have registered ' +
          'a post-quantum public key',
      );
    });

    it('rejects a hooked post-quantum non-interactive handshake for constrained delivery', async () => {
      const { oracle } = makeHookedOracle({ strategy: { type: 'new-post-quantum-non-interactive-handshake' } });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.CONSTRAINED,
          recipientInfo({ hasPostQuantumPublicKey: true }),
        ),
      ).rejects.toThrow(
        'chose the new-post-quantum-non-interactive-handshake strategy, which is not available for constrained delivery',
      );
    });

    it('rejects a hooked strategy it does not know', async () => {
      // @ts-expect-error a wallet may return a strategy that PXE does not know
      const strategy: MessagingSecretStrategy = { type: 'unknown-strategy' };
      const { oracle } = makeHookedOracle({ strategy });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          NO_RECIPIENT_INFO,
        ),
      ).rejects.toThrow('Unhandled messaging secret strategy: unknown-strategy');
    });

    it.each([
      ['address-derived', (): Promise<MessagingSecretStrategy> => Promise.resolve({ type: 'address-derived' })],
      [
        'arbitrary-secret',
        async (): Promise<MessagingSecretStrategy> => ({ type: 'arbitrary-secret', secret: await Point.random() }),
      ],
    ])('rejects a hooked %s strategy for constrained delivery', async (type, makeStrategy) => {
      const { oracle } = makeHookedOracle({ strategy: await makeStrategy() });

      await expect(
        oracle.resolveMessagingSecretStrategyV3(sender, recipient, OnchainDeliveryMode.CONSTRAINED, NO_RECIPIENT_INFO),
      ).rejects.toThrow(`chose the ${type} strategy, which is not available for constrained delivery`);
    });

    it.each([
      ['a classical handshake', Option.some({ postQuantum: false }), { postQuantum: false }],
      ['a post-quantum handshake', Option.some({ postQuantum: true }), { postQuantum: true }],
      ['no handshake', Option.none<ExistingHandshake>(), undefined],
    ])('tells the hook about the message, with %s', async (_, existingHandshake, expected) => {
      const contractClassId = Fr.random();
      const { oracle, requests } = makeHookedOracle({
        strategy: { type: 'new-interactive-handshake' },
        contractClassId,
      });

      await oracle.resolveMessagingSecretStrategyV3(
        sender,
        recipient,
        OnchainDeliveryMode.CONSTRAINED,
        recipientInfo({ existingHandshake }),
      );

      expect(requests).toEqual([
        expect.objectContaining({
          contractAddress,
          contractClassId,
          sender,
          recipient,
          deliveryMode: OnchainDeliveryMode.CONSTRAINED,
          existingHandshake: expected,
          recipientTskAvailable: false,
        }),
      ]);
    });

    it.each([true, false])(
      'tells the hook whether the recipient has a post-quantum public key: %s',
      async recipientHasPostQuantumPublicKey => {
        const { oracle, requests } = makeHookedOracle({ strategy: { type: 'new-non-interactive-handshake' } });

        await oracle.resolveMessagingSecretStrategyV3(
          sender,
          recipient,
          OnchainDeliveryMode.UNCONSTRAINED,
          recipientInfo({ hasPostQuantumPublicKey: recipientHasPostQuantumPublicKey }),
        );

        expect(requests).toEqual([expect.objectContaining({ recipientHasPostQuantumPublicKey })]);
      },
    );

    const makeHookedOracle = ({
      strategy,
      contractClassId = Fr.random(),
      ...overrides
    }: {
      strategy: MessagingSecretStrategy;
      contractClassId?: Fr;
    } & OracleOverrides) => {
      const requests: MessagingSecretStrategyRequest[] = [];
      const resolveMessagingSecretStrategy: ResolveMessagingSecretStrategy = request => {
        requests.push(request);
        return Promise.resolve(strategy);
      };
      const oracle = makeOracle({
        hooks: { resolveMessagingSecretStrategy },
        anchoredContractData: makeAnchoredContractData(contractClassId),
        ...overrides,
      });
      return { oracle, requests };
    };

    const addressDerivedPreMessagingSecret = async (account: Account, recipient: AztecAddress) =>
      (await computeAddressDerivedPreMessagingSecret({
        localAddress: account.completeAddress,
        localIvsk: account.ivsk,
        externalAddress: recipient,
        app: contractAddress,
        recipient,
      }))!;

    const recipientTskPreMessagingSecret = (account: Account) =>
      computeRecipientTskPreMessagingSecret(account.tsk, contractAddress, account.address);
  });

  describe('getNullifierStatuses', () => {
    const pending = new Fr(1);
    const settled = new Fr(2);
    const missing = new Fr(3);
    const settledBlock = { l2BlockNumber: BlockNumber(7), l2BlockHash: BlockHash.random() };

    const service = new EphemeralArrayService();
    let noteCache: ExecutionNoteCache;
    let aztecNode: MockProxy<AztecNode>;
    let oracle: PrivateExecutionOracle;

    const getNullifierStatuses = async (innerNullifiers: Fr[]) =>
      (await oracle.getNullifierStatuses(EphemeralArray.fromValues(service, innerNullifiers))).readAll(service);

    beforeEach(async () => {
      noteCache = new ExecutionNoteCache(Fr.ZERO);
      await noteCache.nullifierCreated(contractAddress, pending);

      const settledSiloed = await siloNullifier(contractAddress, settled);
      aztecNode = mock<AztecNode>();
      aztecNode.findLeavesIndexes.mockImplementation((_referenceBlock, _treeId, leaves) =>
        Promise.resolve(leaves.map(leaf => (leaf.equals(settledSiloed) ? { data: 0n, ...settledBlock } : undefined))),
      );

      oracle = makeOracle({ noteCache, aztecNode, anchorBlockHeader: BlockHeader.empty() });
    });

    it('reports a nullifier emitted in this transaction as existing with no origin block, without querying the node', async () => {
      await expect(getNullifierStatuses([pending])).resolves.toEqual([{ exists: true, originBlock: Option.none() }]);
      expect(aztecNode.findLeavesIndexes).not.toHaveBeenCalled();
    });

    it('reports a settled nullifier with the block it was included in', async () => {
      await expect(getNullifierStatuses([settled])).resolves.toEqual([
        {
          exists: true,
          originBlock: Option.some({ blockNumber: 7, blockHash: new Fr(settledBlock.l2BlockHash.toBuffer()) }),
        },
      ]);
    });

    it('keeps results aligned across pending, settled and nonexistent nullifiers', async () => {
      const statuses = await getNullifierStatuses([missing, pending, settled, pending]);

      expect(statuses.map(status => status.exists)).toEqual([false, true, true, true]);
      expect(statuses.map(status => status.originBlock.isSome())).toEqual([false, false, true, false]);
    });
  });

  describe('authorizeClassicalDelivery', () => {
    it('authorizes the delivery when no hook is configured', async () => {
      const recipient = await AztecAddress.random();
      const oracle = makeOracle();

      await expect(
        oracle.authorizeClassicalDelivery(recipient, DeliveryMode.ONCHAIN_CONSTRAINED),
      ).resolves.toBeUndefined();
    });

    it('authorizes the delivery when the hook does', async () => {
      const recipient = await AztecAddress.random();
      const oracle = makeOracle({
        hooks: { authorizeClassicalDelivery: () => Promise.resolve({ authorized: true }) },
      });

      await expect(
        oracle.authorizeClassicalDelivery(recipient, DeliveryMode.ONCHAIN_CONSTRAINED),
      ).resolves.toBeUndefined();
    });

    it('throws when the hook denies the delivery', async () => {
      const recipient = await AztecAddress.random();
      const oracle = makeOracle({
        hooks: { authorizeClassicalDelivery: () => Promise.resolve({ authorized: false }) },
      });

      await expect(oracle.authorizeClassicalDelivery(recipient, DeliveryMode.ONCHAIN_CONSTRAINED)).rejects.toThrow(
        `Classical delivery denied. ${contractAddress} attempted to deliver a message to ${recipient} with delivery ` +
          `mode ONCHAIN_CONSTRAINED`,
      );
    });

    it('includes the reason the hook gives for denying the delivery', async () => {
      const recipient = await AztecAddress.random();
      const oracle = makeOracle({
        hooks: {
          authorizeClassicalDelivery: () => Promise.resolve({ authorized: false, reason: 'post-quantum only' }),
        },
      });

      await expect(oracle.authorizeClassicalDelivery(recipient, DeliveryMode.ONCHAIN_CONSTRAINED)).rejects.toThrow(
        'Classical delivery denied: post-quantum only.',
      );
    });

    it('gives the hook the recipient, the delivery mode and the delivering contract', async () => {
      const recipient = await AztecAddress.random();
      const contractClassId = Fr.random();
      const requests: ClassicalDeliveryAuthorizationRequest[] = [];
      const authorizeClassicalDelivery: AuthorizeClassicalDelivery = request => {
        requests.push(request);
        return Promise.resolve({ authorized: true });
      };
      const oracle = makeOracle({
        hooks: { authorizeClassicalDelivery },
        anchoredContractData: makeAnchoredContractData(contractClassId),
      });

      await oracle.authorizeClassicalDelivery(recipient, DeliveryMode.ONCHAIN_CONSTRAINED);

      expect(requests).toEqual([
        { contractAddress, contractClassId, recipient, deliveryMode: DeliveryMode.ONCHAIN_CONSTRAINED },
      ]);
    });
  });

  describe('resolveCustomRequest', () => {
    it('relays the request to the hook with the issuing contract context and returns its result', async () => {
      const result = [Fr.random(), Fr.random()];
      const resolveCustomRequest = jest.fn<ResolveCustomRequest>().mockResolvedValue(result);
      const contractClassId = Fr.random();
      const anchoredContractData = mock<AnchoredContractData>();
      anchoredContractData.getCurrentClassId.mockResolvedValue(contractClassId);
      const oracle = makeOracle({ hooks: { resolveCustomRequest }, anchoredContractData });

      const kind = Fr.random();
      const payload = [Fr.random(), Fr.random(), Fr.random()];
      await expect(oracle.resolveCustomRequest(kind, payload)).resolves.toEqual(result);
      expect(resolveCustomRequest).toHaveBeenCalledWith({ contractAddress, contractClassId, kind, payload });
    });

    it('throws when no resolveCustomRequest hook is configured', async () => {
      const oracle = makeOracle();
      await expect(oracle.resolveCustomRequest(Fr.random(), [Fr.random()])).rejects.toThrow(
        'no resolveCustomRequest hook',
      );
    });
  });

  type Account = Awaited<ReturnType<typeof makeAccount>>;

  type OracleOverrides = Partial<PrivateExecutionOracleArgs> & { keyStore?: KeyStore; addressStore?: AddressStore };

  /** An account with its keys in the stores of `oracleArgs`, which also put it in the execution scopes. */
  const makeAccount = async () => {
    const keys = await deriveKeys(Fr.random());
    const keyStore = await makeEmptyKeyStore();
    const completeAddress = await keyStore.addAccount(keys, Fr.random());

    const addressStore = mock<AddressStore>();
    addressStore.getCompleteAddress.mockResolvedValue(completeAddress);

    return {
      address: completeAddress.address,
      completeAddress,
      ivsk: keys.masterIncomingViewingSecretKey,
      tsk: keys.masterTaggingSecretKey,
      oracleArgs: { scopes: [completeAddress.address], addressStore, keyStore },
    };
  };

  const makeEmptyKeyStore = async () => new KeyStore(await openTmpStore('test'));

  const makeAnchoredContractData = (contractClassId: Fr | undefined) => {
    const anchoredContractData = mock<AnchoredContractData>();
    anchoredContractData.getCurrentClassId.mockResolvedValue(contractClassId);
    return anchoredContractData;
  };

  const makeOracle = ({
    keyStore = mock<KeyStore>(),
    addressStore = mock<AddressStore>(),
    scopes = [],
    ...overrides
  }: OracleOverrides = {}): PrivateExecutionOracle => {
    return new PrivateExecutionOracle({
      argsHash: Fr.ZERO,
      txContext,
      protocolNullifier: Fr.ZERO,
      callContext,
      anchorBlockHeader: mock<BlockHeader>(),
      utilityExecutor: () => Promise.resolve(),
      authWitnesses: [] as AuthWitness[],
      capsules: [] as Capsule[],
      executionCache: HashedValuesCache.create([]),
      noteCache: new ExecutionNoteCache(Fr.ZERO),
      taggingIndexCache: new ExecutionTaggingIndexCache(),
      anchoredContractData: makeAnchoredContractData(Fr.random()),
      keyService: new KeyService(keyStore, addressStore, scopes),
      aztecNode: mock<AztecNode>(),
      senderTaggingStore: mock<SenderTaggingStore>(),
      caches: createPxeCaches(),
      noteService: mock<NoteService>(),
      capsuleService: mock<CapsuleService>(),
      factService: mock<FactService>(),
      logService: mock<LogService>(),
      eventService: mock<EventService>(),
      txResolver: mock<TxResolverService>(),
      contractSyncService: mock<ContractSyncService>(),
      l2TipsStore: mock<L2TipsProvider>(),
      changeSetId: 'test',
      scopes,
      simulator: new WASMSimulator(),
      transientArrayService: new TransientArrayService(),
      ephemeralArrayService: new EphemeralArrayService(),
      ...overrides,
    });
  };
});
