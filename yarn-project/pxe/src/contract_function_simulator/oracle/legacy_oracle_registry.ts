/* eslint-disable camelcase */
import { MAX_NOTE_HASHES_PER_TX, PRIVATE_LOG_CIPHERTEXT_LEN, PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec-labs/constants';
import { createLogger } from '@aztec-labs/foundation/log';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { KeyValidationRequest } from '@aztec-labs/stdlib/kernel';
import { OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';
import { computeFeeJuiceMessageNullifier } from '@aztec-labs/stdlib/messaging';

import type { EphemeralArray } from '../noir-structs/ephemeral_array.js';
import type { LogRetrievalResponse } from '../noir-structs/log_retrieval_response.js';
import { Option } from '../noir-structs/option.js';
import type { PendingTaggedLog } from '../noir-structs/pending_tagged_log.js';
import type { ProvidedSecret } from '../noir-structs/provided_secret.js';
import type { RecipientInfo } from '../noir-structs/recipient_info.js';
import {
  type LegacyResolvedMessagingSecretStrategy,
  type ResolvedMessagingSecretStrategy,
  toLegacyResolvedMessagingSecretStrategy,
} from '../noir-structs/resolved_messaging_secret_strategy.js';
import type { ResolvedTx } from '../noir-structs/resolved_tx.js';
import type { IPrivateExecutionOracle, IUtilityExecutionOracle } from './interfaces.js';
import {
  type InferDeserializedParams,
  ORACLE_REGISTRY,
  type OracleRegistryEntry,
  type ParamTypes,
  type RegistryParam,
} from './oracle_registry.js';
import {
  AZTEC_ADDRESS,
  DELIVERY_MODE,
  EPHEMERAL_ARRAY,
  FIELD,
  FIXED_BOUNDED_VEC,
  KEY_VALIDATION_REQUEST,
  LEGACY_RESOLVED_MESSAGING_SECRET_STRATEGY,
  PROVIDED_SECRET,
  RESOLVED_TX,
  STRUCT,
  TX_HASH,
  type TypeMapping,
} from './oracle_type_mappings.js';
import type { OracleHandlers } from './protocol_oracle_registry.js';

const log = createLogger('simulator:legacy_oracle_registry');

const NO_RECIPIENT_INFO: RecipientInfo = { existingHandshake: Option.none(), hasPostQuantumPublicKey: false };

const LEGACY_LOG_RETRIEVAL_RESPONSE: TypeMapping<LegacyLogRetrievalResponse> = STRUCT([
  { name: 'logPayload', type: FIXED_BOUNDED_VEC(FIELD, PRIVATE_LOG_CIPHERTEXT_LEN) },
  { name: 'txHash', type: TX_HASH },
  { name: 'uniqueNoteHashesInTx', type: FIXED_BOUNDED_VEC(FIELD, MAX_NOTE_HASHES_PER_TX) },
  { name: 'firstNullifierInTx', type: FIELD },
]);

// Block-less transaction context: the prefix of `ResolvedTx`'s wire carried by the original `getPendingTaggedLogs`
// oracle. Known as `MessageContext` in the Aztec.nr versions that call that oracle.
const LEGACY_MESSAGE_CONTEXT: TypeMapping<LegacyMessageContext> = STRUCT<LegacyMessageContext>([
  { name: 'txHash', type: TX_HASH },
  { name: 'uniqueNoteHashesInTx', type: FIXED_BOUNDED_VEC(FIELD, MAX_NOTE_HASHES_PER_TX) },
  { name: 'firstNullifierInTx', type: FIELD },
]);

const LEGACY_PENDING_TAGGED_LOG: TypeMapping<LegacyPendingTaggedLog> = STRUCT<LegacyPendingTaggedLog>([
  { name: 'log', type: FIXED_BOUNDED_VEC(FIELD, PRIVATE_LOG_SIZE_IN_FIELDS) },
  { name: 'context', type: LEGACY_MESSAGE_CONTEXT },
]);

// The pending tagged log carried by `getPendingTaggedLogsV2`, which predates the messaging secret that found the log.
const PENDING_TAGGED_LOG_V2: TypeMapping<PendingTaggedLogV2> = STRUCT<PendingTaggedLogV2>([
  { name: 'log', type: FIXED_BOUNDED_VEC(FIELD, PRIVATE_LOG_SIZE_IN_FIELDS) },
  { name: 'context', type: RESOLVED_TX },
]);

/**
 * Wire shapes that already-deployed contracts still call by their original oracle name, keyed by that retired name.
 * New Aztec.nr calls the current name in `ORACLE_REGISTRY`; old bytecode keeps calling the name compiled into it and
 * is served from here, so versioning an oracle's wire (e.g. adding return fields) stops being a breaking change.
 *
 * Append-only. Drop an entry only once the `ORACLE_VERSION_MAJOR` that introduced its successor is retired, since older
 * contracts can no longer run against this environment.
 */
export const LEGACY_ORACLE_REGISTRY: Record<string, LegacyOracleEntry> = {
  aztec_utl_getL1ToL2MembershipWitness: legacyOracle({
    modernOracle: 'aztec_utl_getL1ToL2MembershipWitnessV2',
    // The old wire passed the contract address and secret, the modern oracle takes the unsiloed nullifier (plus the
    // address to silo it with) instead. We derive it here so already-deployed contracts that still emit the old call
    // keep working.
    //
    // This is the fee juice message nullifier derivation: only contracts using that scheme call this retired oracle.
    params: {
      legacyType: [
        { name: 'contractAddress', type: AZTEC_ADDRESS },
        { name: 'messageHash', type: FIELD },
        { name: 'secret', type: FIELD },
      ],
      mapping: async ([contractAddress, messageHash, secret]) => [
        messageHash,
        Option.some({ contractAddress, nullifier: await computeFeeJuiceMessageNullifier(messageHash, secret) }),
      ],
    },
  }),
  aztec_utl_getLogsByTag: legacyOracle({
    modernOracle: 'aztec_utl_getLogsByTagV2',
    returnType: {
      legacyType: EPHEMERAL_ARRAY(EPHEMERAL_ARRAY(LEGACY_LOG_RETRIEVAL_RESPONSE)),
      // We can map this directly, since the new type is a superset of the old type
      mapping: result => result,
    },
  }),
  aztec_utl_getPendingTaggedLogs: legacyPendingTaggedLogsOracle({
    legacyType: EPHEMERAL_ARRAY(LEGACY_PENDING_TAGGED_LOG),
    // We can map this directly, since `ResolvedTx` carries the legacy context's fields under the same names
    mapping: result => result,
  }),
  aztec_utl_getPendingTaggedLogsV2: legacyPendingTaggedLogsOracle({
    legacyType: EPHEMERAL_ARRAY(PENDING_TAGGED_LOG_V2),
    // We can map this directly, since the new type is a superset of the old type
    mapping: result => result,
  }),
<<<<<<< HEAD
  aztec_utl_getPendingTaggedLogsV3: legacyPendingTaggedLogsOracle(),
  // Contracts calling this name only tag messages with legacy streams, so it searches the legacy streams of the kinds
  // they select, and fails for a kind that has none.
  aztec_utl_getPendingTaggedLogsV4: legacyOracle({
    modernOracle: 'aztec_utl_getPendingTaggedLogsV5',
    params: {
      legacyType: [
        { name: 'scope', type: AZTEC_ADDRESS },
        { name: 'secretKinds', type: BOUNDED_VEC(MESSAGING_SECRET_KIND) },
        { name: 'providedSecrets', type: EPHEMERAL_ARRAY(PROVIDED_SECRET) },
      ],
      mapping: ([scope, secretKinds, providedSecrets]) => {
        const kindWithoutLegacyStream = secretKinds.data.find(kind => !LEGACY_STREAM_KINDS.includes(kind));
        if (kindWithoutLegacyStream !== undefined) {
          throw new Error(
            `Contract selected the ${MessagingSecretKind[kindWithoutLegacyStream]} messaging secret kind, which has no ` +
              'legacy stream to search. Recompile it against Aztec.nr 6.3 or later to search it.',
          );
        }
        return [scope, BoundedVec.from({ data: [], maxLength: 0 }), secretKinds, providedSecrets];
      },
    },
  }),
=======
>>>>>>> 44a520dea2 (feat!: separate salts and ephemeral keys from message ciphertexts (#893))
  // The messaging secrets of the contracts calling these names are their pre messaging secrets, which are their legacy
  // streams.
  aztec_prv_getAddressDerivedMessagingSecret: legacyOracle({
    modernOracle: 'aztec_prv_getAddressDerivedPreMessagingSecret',
  }),
  aztec_prv_getAppTaggingSecret: legacyOracle({
    modernOracle: 'aztec_prv_getAddressDerivedPreMessagingSecret',
  }),
  aztec_prv_getAppAddressDerivedTaggingSecret: legacyOracle({
    modernOracle: 'aztec_prv_getAddressDerivedPreMessagingSecret',
  }),
  // Contracts calling this name look up an existing handshake themselves, and only call it when there is none. They
  // cannot use a post-quantum public key, so the recipient is reported as having none.
  aztec_prv_resolveMessagingSecretStrategy: legacyOracle({
    modernOracle: 'aztec_prv_resolveMessagingSecretStrategyV3',
    params: {
      legacyType: [
        { name: 'sender', type: AZTEC_ADDRESS },
        { name: 'recipient', type: AZTEC_ADDRESS },
        { name: 'deliveryMode', type: DELIVERY_MODE },
      ],
      mapping: ([sender, recipient, deliveryMode]) => [sender, recipient, deliveryMode, NO_RECIPIENT_INFO],
    },
    returnType: {
      legacyType: LEGACY_RESOLVED_MESSAGING_SECRET_STRATEGY,
      mapping: toLegacyStrategyForRetiredName,
    },
  }),
  // Like `aztec_prv_resolveMessagingSecretStrategy`, contracts calling this name only call it when there is no existing
  // handshake.
  aztec_prv_resolveTaggingStrategy: legacyOracle({
    modernOracle: 'aztec_prv_resolveMessagingSecretStrategyV3',
    params: {
      legacyType: [
        { name: 'sender', type: AZTEC_ADDRESS },
        { name: 'recipient', type: AZTEC_ADDRESS },
        { name: 'deliveryMode', type: DELIVERY_MODE },
      ],
      mapping: ([sender, recipient, deliveryMode]) => [sender, recipient, deliveryMode, NO_RECIPIENT_INFO],
    },
    returnType: {
      legacyType: LEGACY_RESOLVED_MESSAGING_SECRET_STRATEGY,
      mapping: toLegacyStrategyForRetiredName,
    },
  }),
  aztec_utl_getKeyValidationRequest: legacyOracle({
    modernOracle: 'aztec_utl_getKeyValidationRequestV2',
    returnType: {
      legacyType: KEY_VALIDATION_REQUEST,
      mapping: (result, [pkMHash]): KeyValidationRequest => {
        if (!result.isSome()) {
          throw new Error(
            `Key validation request denied: no scoped account has a key with hash ${pkMHash.toString()}.`,
          );
        }
        return result.value;
      },
    },
  }),
};

type LegacyLogRetrievalResponse = Pick<
  LogRetrievalResponse,
  'logPayload' | 'txHash' | 'uniqueNoteHashesInTx' | 'firstNullifierInTx'
>;

type LegacyMessageContext = Pick<ResolvedTx, 'txHash' | 'uniqueNoteHashesInTx' | 'firstNullifierInTx'>;

type LegacyPendingTaggedLog = {
  log: PendingTaggedLog['log'];
  context: LegacyMessageContext;
};

type PendingTaggedLogV2 = Omit<PendingTaggedLog, 'messagingSecret'>;

type Registry = typeof ORACLE_REGISTRY;

/** The handler return value type of a modern oracle entry. */
type ReturnValueOf<K extends keyof Registry> = Registry[K] extends OracleRegistryEntry<any, infer R> ? R : never;

/** The modern handler's positional argument tuple, derived from the oracle's declared params. */
type HandlerArgsOf<K extends keyof Registry> = ParamTypes<ReturnType<Registry[K]['deserializeParams']>>;

/** The handler type of a modern oracle's oracle kind. */
type HandlerOf<K extends keyof Registry> = K extends `aztec_${infer TOracleKind extends keyof OracleHandlers}_${string}`
  ? OracleHandlers[TOracleKind]
  : never;

/**
 * A legacy oracle adapter, stored under the retired oracle name that already-deployed contracts still call. It reuses
 * the handler of `modernOracle` and overrides only the wire side(s) that changed; an omitted side falls back to that
 * modern entry.
 */
export interface LegacyOracleEntry {
  /** The current oracle whose handler this reuses and whose param/return wire it inherits by default. */
  modernOracle: keyof Registry;
  /**
   * Old param wire. `legacyType` deserializes the old wire; `mapping` bridges the deserialized legacy args to the
   * modern handler's args. The mapping may be async. Omit when the param wire is unchanged.
   */
  params?: {
    legacyType: readonly RegistryParam[];
    mapping: (legacyArgs: any) => readonly unknown[] | Promise<readonly unknown[]>;
  };
  /**
   * Old return wire. `legacyType` serializes the subset the old contract reads; `mapping` bridges the handler's current
   * result to that subset's value type, and also receives the args the handler was called with and the handler itself.
   * The mapping may be async. Omit when the return wire is unchanged.
   */
  returnType?: { legacyType: TypeMapping; mapping: (result: any, handlerArgs: any, handler: any) => unknown };
  /**
   * Serves the call in place of `modernOracle`'s handler method, from the args `params.mapping` returns, for a retired
   * name that needs a handler method no current oracle's wire reaches. Its result goes to `returnType.mapping`.
   */
  serve?: (handler: any, args: any) => unknown;
}

function legacyOracle<K extends keyof Registry, W = never, const TLegacyParams extends RegistryParam[] = []>(entry: {
  modernOracle: K;
  params?: {
    legacyType: [...TLegacyParams];
    mapping: (
      legacyArgs: ParamTypes<InferDeserializedParams<TLegacyParams>>,
    ) => HandlerArgsOf<K> | Promise<HandlerArgsOf<K>>;
  };
  returnType?: {
    legacyType: TypeMapping<W>;
    mapping: (result: ReturnValueOf<K>, handlerArgs: HandlerArgsOf<K>, handler: HandlerOf<K>) => W | Promise<W>;
  };
}): LegacyOracleEntry {
  return entry;
}

/**
 * Converts the strategy resolved for a contract calling a retired strategy name to the legacy form the contract reads.
 * Those contracts have no kind for a recipient-tsk secret, and the retired search names do not search its stream, so
 * they get an address-derived secret for an unconstrained self-send, and a non-interactive handshake for any other
 * message.
 */
async function toLegacyStrategyForRetiredName(
  resolved: ResolvedMessagingSecretStrategy,
  [sender, recipient, deliveryMode]: HandlerArgsOf<'aztec_prv_resolveMessagingSecretStrategyV3'>,
  handler: IPrivateExecutionOracle,
): Promise<LegacyResolvedMessagingSecretStrategy> {
  if (resolved.type !== 'recipient-tsk') {
    return toLegacyResolvedMessagingSecretStrategy(resolved);
  }

  if (deliveryMode === OnchainDeliveryMode.UNCONSTRAINED && sender.equals(recipient)) {
    const secret = await handler.getAddressDerivedPreMessagingSecret(sender, recipient);
    if (!secret.isSome()) {
      throw new Error(`Cannot derive an address-derived messaging secret for invalid recipient ${recipient}`);
    }
    return toLegacyResolvedMessagingSecretStrategy({ type: 'address-derived', preMessagingSecret: secret.value });
  }
  log.warn(
    'Contract compiled against Aztec.nr prior to 6.3 cannot use the recipient-tsk messaging secret strategy, so it ' +
      'establishes a non-interactive handshake instead. Recompile it against Aztec.nr 6.3 or later to use the ' +
      'recipient tsk.',
    { sender, recipient },
  );
  return { type: 'new-non-interactive-handshake' };
}

/**
 * An adapter for a retired `getPendingTaggedLogs` name. The old param wire could not select secret kinds, so it
 * searches the legacy streams of every kind that has one, which are the only streams the contracts calling it tag
 * messages with.
 */
function legacyPendingTaggedLogsOracle<W>(returnType: {
  legacyType: TypeMapping<W>;
  mapping: (result: ReturnValueOf<'aztec_utl_getPendingTaggedLogsV6'>) => W;
}): LegacyOracleEntry {
  return {
    modernOracle: 'aztec_utl_getPendingTaggedLogsV6',
    params: {
      legacyType: [
        { name: 'scope', type: AZTEC_ADDRESS },
        { name: 'providedSecrets', type: EPHEMERAL_ARRAY(PROVIDED_SECRET) },
      ],
      mapping: legacyArgs => legacyArgs,
    },
    returnType,
    serve: (
      handler: IUtilityExecutionOracle,
      [scope, providedSecrets]: [AztecAddress, EphemeralArray<ProvidedSecret>],
    ) => handler.getPendingTaggedLogsFromLegacyStreams(scope, providedSecrets),
  };
}
