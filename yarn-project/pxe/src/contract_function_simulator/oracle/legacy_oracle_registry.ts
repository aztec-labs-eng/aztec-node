/* eslint-disable camelcase */
import { MAX_NOTE_HASHES_PER_TX, PRIVATE_LOG_CIPHERTEXT_LEN, PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec-labs/constants';
import { createLogger } from '@aztec-labs/foundation/log';
import type { KeyValidationRequest } from '@aztec-labs/stdlib/kernel';
import { OnchainDeliveryMode } from '@aztec-labs/stdlib/logs';
import { computeFeeJuiceMessageNullifier } from '@aztec-labs/stdlib/messaging';

import { BoundedVec } from '../noir-structs/bounded_vec.js';
import type { EphemeralArray } from '../noir-structs/ephemeral_array.js';
import type { LogRetrievalResponse } from '../noir-structs/log_retrieval_response.js';
import { ALL_MESSAGING_SECRET_KINDS } from '../noir-structs/messaging_secret_kind.js';
import { Option } from '../noir-structs/option.js';
import type { PendingTaggedLog } from '../noir-structs/pending_tagged_log.js';
import type { RecipientInfo } from '../noir-structs/recipient_info.js';
import type { ResolvedMessagingSecretStrategy } from '../noir-structs/resolved_messaging_secret_strategy.js';
import type { ResolvedTx } from '../noir-structs/resolved_tx.js';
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
  PROVIDED_SECRET,
  RESOLVED_MESSAGING_SECRET_STRATEGY,
  RESOLVED_TX,
  STRUCT,
  TX_HASH,
  type TypeMapping,
} from './oracle_type_mappings.js';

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
 * Append-only. Drop an entry only once the `ORACLE_VERSION_MAJOR` that introduced its successor is retired, since
 * older contracts can no longer run against this environment.
 */
export const LEGACY_ORACLE_REGISTRY: Record<string, LegacyOracleEntry> = {
  aztec_utl_getL1ToL2MembershipWitness: legacyOracle({
    modernOracle: 'aztec_utl_getL1ToL2MembershipWitnessV2',
    // The old wire passed the contract address and a single-field secret, the modern one takes the unsiloed nullifier
    // (plus the address to silo it with) instead. We derive it here so already-deployed contracts that still emit the
    // old call keep working.
    //
    // This is the fee juice message nullifier derivation: only contracts using that scheme call this retired oracle.
    params: {
      legacyType: [
        { name: 'contractAddress', type: AZTEC_ADDRESS },
        { name: 'messageHash', type: FIELD },
        { name: 'secret', type: FIELD },
      ],
      mapping: async ([contractAddress, messageHash, secret]) => {
        const privateContent = [secret];
        const nullifier = await computeFeeJuiceMessageNullifier(messageHash, privateContent);
        return [messageHash, Option.some({ contractAddress, nullifier })];
      },
    },
  }),
  aztec_utl_getLogsByTag: legacyOracle({
    modernOracle: 'aztec_utl_getLogsByTagV2',
    returnType: {
      legacyType: EPHEMERAL_ARRAY(EPHEMERAL_ARRAY(LEGACY_LOG_RETRIEVAL_RESPONSE)),
      // We can map this directly, since the new type is a superset of the old type
      mapping: result => result as unknown as EphemeralArray<EphemeralArray<LegacyLogRetrievalResponse>>,
    },
  }),
  aztec_utl_getPendingTaggedLogs: legacyPendingTaggedLogsOracle({
    legacyType: EPHEMERAL_ARRAY(LEGACY_PENDING_TAGGED_LOG),
    // We can map this directly, since `ResolvedTx` carries the legacy context's fields under the same names
    mapping: result => result as unknown as EphemeralArray<LegacyPendingTaggedLog>,
  }),
  aztec_utl_getPendingTaggedLogsV2: legacyPendingTaggedLogsOracle({
    legacyType: EPHEMERAL_ARRAY(PENDING_TAGGED_LOG_V2),
    // We can map this directly, since the new type is a superset of the old type
    mapping: result => result as unknown as EphemeralArray<PendingTaggedLogV2>,
  }),
  aztec_utl_getPendingTaggedLogsV3: legacyPendingTaggedLogsOracle(),
  aztec_prv_getAppTaggingSecret: legacyOracle({
    modernOracle: 'aztec_prv_getAddressDerivedMessagingSecret',
  }),
  aztec_prv_getAppAddressDerivedTaggingSecret: legacyOracle({
    modernOracle: 'aztec_prv_getAddressDerivedMessagingSecret',
  }),
  // Contracts calling this name look up an existing handshake themselves, and only call it when there is none. They
  // cannot use a post-quantum public key, so the recipient is reported as having none.
  aztec_prv_resolveMessagingSecretStrategy: legacyOracle({
    modernOracle: 'aztec_prv_resolveMessagingSecretStrategyV2',
    params: {
      legacyType: [
        { name: 'sender', type: AZTEC_ADDRESS },
        { name: 'recipient', type: AZTEC_ADDRESS },
        { name: 'deliveryMode', type: DELIVERY_MODE },
      ],
      mapping: ([sender, recipient, deliveryMode]) => [sender, recipient, deliveryMode, NO_RECIPIENT_INFO],
    },
  }),
  // Like `aztec_prv_resolveMessagingSecretStrategy`, contracts calling this name only call it when there is no existing
  // handshake.
  aztec_prv_resolveTaggingStrategy: legacyOracle({
    modernOracle: 'aztec_prv_resolveMessagingSecretStrategyV2',
    params: {
      legacyType: [
        { name: 'sender', type: AZTEC_ADDRESS },
        { name: 'recipient', type: AZTEC_ADDRESS },
        { name: 'deliveryMode', type: DELIVERY_MODE },
      ],
      mapping: ([sender, recipient, deliveryMode]) => [sender, recipient, deliveryMode, NO_RECIPIENT_INFO],
    },
    returnType: {
      legacyType: RESOLVED_MESSAGING_SECRET_STRATEGY,
      // Contracts calling this name cannot parse the recipient-tsk kind. They can use its secret for unconstrained
      // delivery, but cannot prove it for constrained delivery, so they get a non-interactive handshake there instead
      // (which they can constrain).
      mapping: (result, [sender, recipient, deliveryMode]): ResolvedMessagingSecretStrategy => {
        if (result.type !== 'recipient-tsk') {
          return result;
        }
        if (deliveryMode === OnchainDeliveryMode.CONSTRAINED) {
          log.warn(
            'Contract called the retired resolveTaggingStrategy oracle, which cannot return the recipient-tsk ' +
              'strategy, so its constrained delivery falls back to a non-interactive handshake. Recompile it against ' +
              'Aztec.nr with oracle version 33.5 or later to use the recipient tsk.',
            { sender, recipient },
          );
          return { type: 'new-non-interactive-handshake' };
        }
        return { type: 'unconstrained-secret', secret: result.secret };
      },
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
  aztec_utl_getSharedSecrets: legacyOracle({
    modernOracle: 'aztec_utl_getEcdhMessagingSecrets',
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
   * result to that subset's value type, and also receives the args the handler was called with. Omit when the return
   * wire is unchanged.
   */
  returnType?: { legacyType: TypeMapping; mapping: (result: any, handlerArgs: any) => unknown };
}

function legacyOracle<K extends keyof Registry, W = never, const TLegacyParams extends RegistryParam[] = []>(entry: {
  modernOracle: K;
  params?: {
    legacyType: [...TLegacyParams];
    mapping: (
      legacyArgs: ParamTypes<InferDeserializedParams<TLegacyParams>>,
    ) => HandlerArgsOf<K> | Promise<HandlerArgsOf<K>>;
  };
  returnType?: { legacyType: TypeMapping<W>; mapping: (result: ReturnValueOf<K>, handlerArgs: HandlerArgsOf<K>) => W };
}): LegacyOracleEntry {
  return entry;
}

/**
 * An adapter for a retired `getPendingTaggedLogs` name. The old param wire could not select secret kinds, and searched
 * with all of them.
 */
function legacyPendingTaggedLogsOracle<W = never>(returnType?: {
  legacyType: TypeMapping<W>;
  mapping: (result: ReturnValueOf<'aztec_utl_getPendingTaggedLogsV4'>) => W;
}): LegacyOracleEntry {
  return legacyOracle({
    modernOracle: 'aztec_utl_getPendingTaggedLogsV4',
    params: {
      legacyType: [
        { name: 'scope', type: AZTEC_ADDRESS },
        { name: 'providedSecrets', type: EPHEMERAL_ARRAY(PROVIDED_SECRET) },
      ],
      mapping: ([scope, providedSecrets]) => [
        scope,
        BoundedVec.from({ data: [...ALL_MESSAGING_SECRET_KINDS], maxLength: ALL_MESSAGING_SECRET_KINDS.length }),
        providedSecrets,
      ],
    },
    returnType,
  });
}
