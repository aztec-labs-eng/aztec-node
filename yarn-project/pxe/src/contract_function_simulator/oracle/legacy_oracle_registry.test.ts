/* eslint-disable camelcase */
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type ACVMField, toACVMField } from '@aztec-labs/simulator/client';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { KeyValidationRequest } from '@aztec-labs/stdlib/kernel';
import { MessagingSecretKind } from '@aztec-labs/stdlib/logs';
import { computeFeeJuiceMessageNullifier } from '@aztec-labs/stdlib/messaging';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';

import { STREAM_KINDS } from '../../test_utils.js';
import { EphemeralArrayService } from '../ephemeral_array_service.js';
import { EphemeralArray } from '../noir-structs/ephemeral_array.js';
import { LEGACY_STREAM_KINDS } from '../noir-structs/messaging_secret_kind.js';
import { Option } from '../noir-structs/option.js';
import type { PendingTaggedLog } from '../noir-structs/pending_tagged_log.js';
import { buildACIRCallback } from './acir_callback.js';
import type { IMiscOracle, IPrivateExecutionOracle, IUtilityExecutionOracle } from './interfaces.js';
import { LEGACY_ORACLE_REGISTRY, type LegacyOracleEntry } from './legacy_oracle_registry.js';
import { FIELD, U32, makeEntry } from './oracle_registry.js';
import { KEY_VALIDATION_REQUEST, type OutputSlot } from './oracle_type_mappings.js';

// How aztec-nr serializes `OnchainDeliveryMode::onchain_unconstrained()` and `onchain_constrained()`. stdlib does not
// export its own constants for these values, to keep its public API small.
const ONCHAIN_UNCONSTRAINED_DELIVERY_MODE = 2;
const ONCHAIN_CONSTRAINED_DELIVERY_MODE = 3;

// How Aztec.nr prior to 6.2 numbers the kinds of `ResolvedTaggingStrategy`.
const LEGACY_NEW_NON_INTERACTIVE_HANDSHAKE_KIND = 1;
const LEGACY_UNCONSTRAINED_SECRET_KIND = 2;

type Handler = Parameters<typeof buildACIRCallback>[0];
type PrivateHandler = IMiscOracle & IPrivateExecutionOracle;
type UtilityHandler = IMiscOracle & IUtilityExecutionOracle;

describe('legacy oracle dispatch', () => {
  it('adapts the return wire: handler runs, result is mapped, then serialized through the legacy type', async () => {
    // Fixture scenario: the return override maps the handler's current result to the legacy value the old bytecode
    // expects, then serializes it through the legacy type.
    const handler = { isMisc: true, getRandomField: () => Promise.resolve(new Fr(41)) } as Handler;

    const legacyRegistry: Record<string, LegacyOracleEntry> = {
      aztec_misc_legacyReturn: {
        modernOracle: 'aztec_misc_getRandomField',
        returnType: { legacyType: FIELD, mapping: (result: Fr) => new Fr(result.toBigInt() + 1n) },
      },
    };

    const callback = buildACIRCallback(handler, { legacyRegistry });

    // Handler produces 41; the override maps it to the legacy value (41 + 1) the old bytecode expects.
    const wire = await callback['aztec_misc_legacyReturn']();

    expect(wire).toEqual([toACVMField(new Fr(42))]);
  });

  it('adapts the param wire: legacy args are deserialized, mapped, then passed to the modern handler', async () => {
    // Fixture scenario: the retired wire carried a single `major` field, but the current handler signature is
    // (major, minor). The param override deserializes that one-field wire and reshapes it into the modern arg tuple,
    // defaulting the `minor` the old bytecode never sent.
    const DEFAULTED_MINOR = 0;

    let handlerArgs: unknown[] | undefined;
    const handler = {
      isMisc: true,
      assertCompatibleOracleVersion: (...args: unknown[]) => {
        handlerArgs = args;
      },
    } as Handler;

    const legacyRegistry: Record<string, LegacyOracleEntry> = {
      aztec_misc_legacyParams: {
        modernOracle: 'aztec_misc_assertCompatibleOracleVersion',
        params: {
          legacyType: [{ name: 'major', type: U32 }],
          mapping: ([major]: number[]) => [major, DEFAULTED_MINOR],
        },
      },
    };

    const callback = buildACIRCallback(handler, { legacyRegistry });

    // Old bytecode sends one field (major = 5); the handler must still receive the full (major, minor) tuple.
    await callback['aztec_misc_legacyParams']([toACVMField(new Fr(5))]);

    expect(handlerArgs).toEqual([5, DEFAULTED_MINOR]);
  });

  it('awaits an async param mapping before invoking the modern handler', async () => {
    let handlerArgs: unknown[] | undefined;
    const handler = {
      isMisc: true,
      assertCompatibleOracleVersion: (...args: unknown[]) => {
        handlerArgs = args;
      },
    } as Handler;

    const legacyRegistry: Record<string, LegacyOracleEntry> = {
      aztec_misc_legacyAsyncParams: {
        modernOracle: 'aztec_misc_assertCompatibleOracleVersion',
        params: {
          legacyType: [{ name: 'major', type: U32 }],
          mapping: ([major]: number[]) => Promise.resolve([major + 1, 0]),
        },
      },
    };

    const callback = buildACIRCallback(handler, { legacyRegistry });

    await callback['aztec_misc_legacyAsyncParams']([toACVMField(new Fr(5))]);

    expect(handlerArgs).toEqual([6, 0]);
  });

  it('adapts the retired getL1ToL2MembershipWitness wire into the modern (messageHash, nullifier) args', async () => {
    // The retired oracle passed (contractAddress, messageHash, secret), the modern one takes the unsiloed nullifier
    // plus the address to silo it with. The adapter must derive exactly the fee juice nullifier so already-deployed
    // contracts keep working.
    const contractAddress = await AztecAddress.random();
    const messageHash = Fr.random();
    const secret = Fr.random();
    const privateContent = [secret];

    const entry = LEGACY_ORACLE_REGISTRY['aztec_utl_getL1ToL2MembershipWitness'];
    const [mappedMessageHash, mappedNullifier] = await entry.params!.mapping([contractAddress, messageHash, secret]);

    expect(mappedMessageHash).toEqual(messageHash);
    expect(mappedNullifier).toEqual(
      Option.some({ contractAddress, nullifier: await computeFeeJuiceMessageNullifier(messageHash, privateContent) }),
    );
  });

  it.each([
    'aztec_prv_getAddressDerivedMessagingSecret',
    'aztec_prv_getAppTaggingSecret',
    'aztec_prv_getAppAddressDerivedTaggingSecret',
  ])('serves the retired %s name the address-derived pre messaging secret over the same wire', async retiredName => {
    const secret = Fr.random();
    const handler = mock<PrivateHandler>({
      isPrivate: true,
      getAddressDerivedPreMessagingSecret: () => Promise.resolve(Option.some(secret)),
    });
    const inputs = [[toACVMField(await AztecAddress.random())], [toACVMField(await AztecAddress.random())]];

    const callback = buildACIRCallback(handler);

    const legacyWire = await callback[retiredName](...inputs);
    expect(legacyWire).toEqual(await callback['aztec_prv_getAddressDerivedPreMessagingSecret'](...inputs));
  });

  it.each(['aztec_prv_resolveMessagingSecretStrategy', 'aztec_prv_resolveTaggingStrategy'])(
    'reports no handshake or post-quantum key to the messaging secret strategy handler for the retired %s name',
    async retiredName => {
      const handlerCalls: unknown[][] = [];
      const handler = mock<PrivateHandler>({
        isPrivate: true,
        resolveMessagingSecretStrategyV3: (...args: unknown[]) => {
          handlerCalls.push(args);
          return Promise.resolve({ type: 'new-non-interactive-handshake' });
        },
      });

      const legacyWire = await buildACIRCallback(handler)[retiredName](
        ...(await resolveInputs(ONCHAIN_UNCONSTRAINED_DELIVERY_MODE)),
      );

      expect(legacyWire).toEqual([
        toACVMField(new Fr(LEGACY_NEW_NON_INTERACTIVE_HANDSHAKE_KIND)),
        toACVMField(Fr.ZERO),
      ]);
      expect(handlerCalls[0].slice(3)).toEqual([{ existingHandshake: Option.none(), hasPostQuantumPublicKey: false }]);
    },
  );

  // The contracts calling these names use the secret they get as their messaging secret, which tags their messages
  // with its kind's legacy stream.
  it.each([
    ['aztec_prv_resolveMessagingSecretStrategy', 'address-derived'],
    ['aztec_prv_resolveMessagingSecretStrategy', 'arbitrary-secret'],
    ['aztec_prv_resolveTaggingStrategy', 'address-derived'],
    ['aztec_prv_resolveTaggingStrategy', 'arbitrary-secret'],
  ] as const)(
    'serves the retired %s name a %s pre messaging secret as an unconstrained secret',
    async (retiredName, type) => {
      const preMessagingSecret = Fr.random();
      const handler = mock<PrivateHandler>({
        isPrivate: true,
        resolveMessagingSecretStrategyV3: () => Promise.resolve({ type, preMessagingSecret }),
      });

      const legacyWire = await buildACIRCallback(handler)[retiredName](
        ...(await resolveInputs(ONCHAIN_UNCONSTRAINED_DELIVERY_MODE)),
      );

      expect(legacyWire).toEqual([
        toACVMField(new Fr(LEGACY_UNCONSTRAINED_SECRET_KIND)),
        toACVMField(preMessagingSecret),
      ]);
    },
  );

  // Those contracts have no kind for a recipient-tsk secret, and the retired search names do not search its stream.
  it.each([
    ['aztec_prv_resolveMessagingSecretStrategy', 'unconstrained', ONCHAIN_UNCONSTRAINED_DELIVERY_MODE],
    ['aztec_prv_resolveMessagingSecretStrategy', 'constrained', ONCHAIN_CONSTRAINED_DELIVERY_MODE],
    ['aztec_prv_resolveTaggingStrategy', 'unconstrained', ONCHAIN_UNCONSTRAINED_DELIVERY_MODE],
    ['aztec_prv_resolveTaggingStrategy', 'constrained', ONCHAIN_CONSTRAINED_DELIVERY_MODE],
  ])(
    'gives the retired %s name a non-interactive handshake in place of a recipient-tsk secret for %s delivery to another account',
    async (retiredName, _deliveryModeName, deliveryMode) => {
      const handler = mock<PrivateHandler>({
        isPrivate: true,
        resolveMessagingSecretStrategyV3: () =>
          Promise.resolve({ type: 'recipient-tsk', preMessagingSecret: Fr.random() }),
      });

      const legacyWire = await buildACIRCallback(handler)[retiredName](...(await resolveInputs(deliveryMode)));

      expect(legacyWire).toEqual([
        toACVMField(new Fr(LEGACY_NEW_NON_INTERACTIVE_HANDSHAKE_KIND)),
        toACVMField(Fr.ZERO),
      ]);
    },
  );

  it.each(['aztec_prv_resolveMessagingSecretStrategy', 'aztec_prv_resolveTaggingStrategy'])(
    'gives the retired %s name a non-interactive handshake in place of a recipient-tsk secret for a constrained self-send',
    async retiredName => {
      const handler = {
        isPrivate: true,
        resolveMessagingSecretStrategyV3: () =>
          Promise.resolve({ type: 'recipient-tsk', preMessagingSecret: Fr.random() }),
      } as unknown as Handler;

      const legacyWire = await buildACIRCallback(handler)[retiredName](
        ...(await resolveSelfSendInputs(ONCHAIN_CONSTRAINED_DELIVERY_MODE)),
      );

      expect(legacyWire).toEqual([
        toACVMField(new Fr(LEGACY_NEW_NON_INTERACTIVE_HANDSHAKE_KIND)),
        toACVMField(Fr.ZERO),
      ]);
    },
  );

  it.each(['aztec_prv_resolveMessagingSecretStrategy', 'aztec_prv_resolveTaggingStrategy'])(
    'gives the retired %s name an address-derived secret in place of a recipient-tsk secret for an unconstrained self-send',
    async retiredName => {
      const addressDerivedSecret = Fr.random();
      const handler = {
        isPrivate: true,
        resolveMessagingSecretStrategyV3: () =>
          Promise.resolve({ type: 'recipient-tsk', preMessagingSecret: Fr.random() }),
        getAddressDerivedPreMessagingSecret: () => Promise.resolve(Option.some(addressDerivedSecret)),
      } as unknown as Handler;

      const legacyWire = await buildACIRCallback(handler)[retiredName](
        ...(await resolveSelfSendInputs(ONCHAIN_UNCONSTRAINED_DELIVERY_MODE)),
      );

      expect(legacyWire).toEqual([
        toACVMField(new Fr(LEGACY_UNCONSTRAINED_SECRET_KIND)),
        toACVMField(addressDerivedSecret),
      ]);
    },
  );

  it('serves the retired getPendingTaggedLogsV2 name with the V5 wire minus the messaging secret', async () => {
    const service = new EphemeralArrayService();
    const pendingTaggedLog: PendingTaggedLog = {
      log: [Fr.random(), Fr.random()],
      context: {
        txHash: TxHash.random(),
        uniqueNoteHashesInTx: [Fr.random()],
        firstNullifierInTx: Fr.random(),
        blockNumber: 7,
        blockHash: Fr.random(),
      },
      messagingSecret: Fr.random(),
    };
    const handler = mock<UtilityHandler>({
      isUtility: true,
      getPendingTaggedLogsV5: () => Promise.resolve(EphemeralArray.fromValues(service, [pendingTaggedLog])),
    });
    const scope = [toACVMField(await AztecAddress.random())];
    const providedSecrets = [toACVMField(service.newArray([]))];
    const noKinds = [STREAM_KINDS.map(() => toACVMField(0)), [toACVMField(0)]];
    const legacyKinds = [LEGACY_STREAM_KINDS.map(kind => toACVMField(kind)), [toACVMField(LEGACY_STREAM_KINDS.length)]];
    const inputs = [scope, providedSecrets];

    const callback = buildACIRCallback(handler);

    const readOnlyElement = ([slot]: OutputSlot[]) => {
      if (Array.isArray(slot)) {
        throw new Error(`Expected an ephemeral array slot, got ${slot}`);
      }
      const [element] = service.readArrayAt(Fr.fromString(slot));
      return element;
    };
    const modernElement = readOnlyElement(
      await callback['aztec_utl_getPendingTaggedLogsV5'](scope, ...noKinds, ...legacyKinds, providedSecrets),
    );
    const legacyElement = readOnlyElement(await callback['aztec_utl_getPendingTaggedLogsV2'](...inputs));

    expect(modernElement.at(-1)).toEqual(pendingTaggedLog.messagingSecret);
    expect(legacyElement).toEqual(modernElement.slice(0, -1));
  });

  it.each(['aztec_utl_getPendingTaggedLogs', 'aztec_utl_getPendingTaggedLogsV2', 'aztec_utl_getPendingTaggedLogsV3'])(
    'searches only legacy streams, those of every kind that has one, for the retired %s name, which cannot select kinds',
    async retiredName => {
      const service = new EphemeralArrayService();
      const getPendingTaggedLogsV5 = jest
        .fn<UtilityHandler['getPendingTaggedLogsV5']>()
        .mockReturnValue(Promise.resolve(EphemeralArray.fromValues<PendingTaggedLog>(service, [])));
      const handler = mock<UtilityHandler>({ isUtility: true, getPendingTaggedLogsV5 });
      const scope = await AztecAddress.random();

      await buildACIRCallback(handler)[retiredName]([toACVMField(scope)], [toACVMField(service.newArray([]))]);

      const [calledScope, secretKinds, legacySecretKinds] = getPendingTaggedLogsV5.mock.calls[0];
      expect(calledScope).toEqual(scope);
      expect(secretKinds.data).toEqual([]);
      expect(legacySecretKinds.data).toEqual(LEGACY_STREAM_KINDS);
    },
  );

  describe('the retired getPendingTaggedLogsV4 name', () => {
    const MAX_SECRET_KINDS = 16;

    const callWithKinds = async (handler: Handler, kinds: MessagingSecretKind[]) => {
      const service = new EphemeralArrayService();
      return await buildACIRCallback(handler)['aztec_utl_getPendingTaggedLogsV4'](
        [toACVMField(await AztecAddress.random())],
        [...kinds, ...Array(MAX_SECRET_KINDS - kinds.length).fill(0)].map(kind => toACVMField(kind)),
        [toACVMField(kinds.length)],
        [toACVMField(service.newArray([]))],
      );
    };

    it('searches only the legacy streams of the kinds it selects', async () => {
      const service = new EphemeralArrayService();
      const getPendingTaggedLogsV5 = jest
        .fn<UtilityHandler['getPendingTaggedLogsV5']>()
        .mockReturnValue(Promise.resolve(EphemeralArray.fromValues<PendingTaggedLog>(service, [])));
      const handler = mock<UtilityHandler>({ isUtility: true, getPendingTaggedLogsV5 });

      await callWithKinds(handler, LEGACY_STREAM_KINDS);

      const [, secretKinds, legacySecretKinds] = getPendingTaggedLogsV5.mock.calls[0];
      expect(secretKinds.data).toEqual([]);
      expect(legacySecretKinds.data).toEqual(LEGACY_STREAM_KINDS);
    });

    it('fails when it selects a kind that has no legacy stream', async () => {
      const handler = mock<UtilityHandler>({
        isUtility: true,
        getPendingTaggedLogsV5: jest.fn<UtilityHandler['getPendingTaggedLogsV5']>(),
      });

      await expect(
        callWithKinds(handler, [MessagingSecretKind.WALLET_REGISTERED_HANDSHAKE, MessagingSecretKind.RECIPIENT_TSK]),
      ).rejects.toThrow('RECIPIENT_TSK messaging secret kind, which has no legacy stream');
    });
  });

  it('serves the retired getKeyValidationRequest name the request the V2 handler finds', async () => {
    const request = KeyValidationRequest.random();
    const handler = mock<UtilityHandler>({
      isUtility: true,
      getKeyValidationRequestV2: () => Promise.resolve(Option.some(request)),
    });
    const inputs = [[toACVMField(Fr.random())], [toACVMField(new Fr(0))]];

    const legacyWire = await buildACIRCallback(handler)['aztec_utl_getKeyValidationRequest'](...inputs);

    expect(legacyWire).toEqual(makeEntry({ returnType: KEY_VALIDATION_REQUEST }).serializeReturn(request));
  });

  it('fails the retired getKeyValidationRequest call when no account in scope has the key', async () => {
    const handler = mock<UtilityHandler>({
      isUtility: true,
      getKeyValidationRequestV2: () => Promise.resolve(Option.none()),
    });
    const inputs = [[toACVMField(Fr.random())], [toACVMField(new Fr(0))]];

    await expect(buildACIRCallback(handler)['aztec_utl_getKeyValidationRequest'](...inputs)).rejects.toThrow(
      'Key validation request denied',
    );
  });

  it('rejects a legacy name that collides with a live oracle', () => {
    const handler = { isMisc: true, getRandomField: () => Promise.resolve(new Fr(0)) } as Handler;
    const legacyRegistry: Record<string, LegacyOracleEntry> = {
      aztec_misc_getRandomField: {
        modernOracle: 'aztec_misc_getRandomField',
        returnType: { legacyType: FIELD, mapping: (result: Fr) => result },
      },
    };

    expect(() => buildACIRCallback(handler, { legacyRegistry })).toThrow('collides with a live oracle');
  });

  /** The inputs of a retired name of the messaging secret strategy oracle, which lack the `recipientInfo` argument. */
  async function resolveInputs(deliveryMode: number): Promise<ACVMField[][]> {
    return [
      [toACVMField(await AztecAddress.random())],
      [toACVMField(await AztecAddress.random())],
      [toACVMField(new Fr(deliveryMode))],
    ];
  }

  /** The {@link resolveInputs} inputs of a self-send. */
  async function resolveSelfSendInputs(deliveryMode: number): Promise<ACVMField[][]> {
    const [account, , deliveryModeInput] = await resolveInputs(deliveryMode);
    return [account, account, deliveryModeInput];
  }
});
