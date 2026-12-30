import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';
import type { Hex } from 'viem';

import {
  type RelayDeployment,
  type RelayWithdrawal,
  computeLedgerMessageLeaf,
  computeRelayRequestId,
} from './commitments.js';
import { MAX_TARGET_ARGS_LENGTH, type RelayCore, type RelayTerms, getRelayMode, packRelayTerms } from './core.js';
import { OXIDE_WITHDRAWAL_ADAPTER_ADDRESS } from './deployment.js';
import { RelayCodecError } from './errors.js';
import { RelayFlag, hasFlag } from './flags.js';
import { type OverheadParams, assertOuterGasLimit, computeMaxTotalGasLimit, computeRequiredGasLimit } from './gas.js';
import { OXIDE_RESOLVED_ARGS_LENGTH, type OxideWithdrawal, encodeOxideWithdrawal } from './oxide.js';
import { type ExecutionPayload, RelayPayloadType, computePayloadHash, validateDispatch } from './payload.js';
import { encodeExecutionPayload } from './payload_stream.js';
import { type MessageReference, assertOwnMessageCount } from './references.js';
import { computeTargetArgsLength, splitTargetCalldata } from './target_args.js';
import { assertWithdrawal, computeWithdrawalMessage, encodeFinalizeWithdrawal } from './withdrawal.js';
import { MAX_WITNESS_PATH_LENGTH } from './witness.js';

/** Most seconds that the ledger accepts between the anchor block of a transaction and an execution deadline. */
export const MAX_EXECUTION_WINDOW = 7n * 24n * 3600n;

/** Most seconds that the ledger accepts between the anchor block of a transaction and a latency deadline. */
export const MAX_LATENCY_WINDOW = 24n * 3600n;

/** Who makes a request, and when. */
export type RelayRequestContext = {
  deployment: RelayDeployment;
  /** The L2 contract that pays for the request. It has to be the one that calls the ledger. */
  app: AztecAddress;
  /** Tells apart the requests of the app. Reusing one with the same payload and terms makes the transaction fail. */
  salt: Fr;
  /** Time in seconds of the L2 block that the transaction is built on, from which the ledger measures the deadlines. */
  anchorTimestamp: bigint;
};

/** The reward for a fast proof. */
export type LatencyTerms = Pick<RelayTerms, 'latencyTip' | 'latencyDeadline'>;

/**
 * What an app offers for an execution. The last part says how much gas it can take: either what the target needs, for the
 * initial executor, or the total with the overhead of the executor, for any of them.
 *
 * The ledger accepts a deadline that is about to pass, so a transaction can be included when nobody can execute its
 * request any more. The app gets the reservation back, but whoever paid for the L2 transaction does not get its cost.
 * Leave time for the inclusion of the transaction, the proof of its epoch, and the execution.
 */
export type ExecutionTerms = Pick<RelayTerms, 'maxAztecPerGas' | 'maxPriorityAztecPerGas' | 'relayTip' | 'deadline'> &
  Partial<LatencyTerms> & {
    /**
     * Limit on the encoded arguments of the target call, in bytes. By default, the longest ones that the call can have, up
     * to the 65,536 that relayers take. It has no default if a resolver or a server gives some of them.
     */
    maxArgsLen?: number;
  } & ({ targetGas: number } | Pick<RelayTerms, 'maxTotalGasLimit' | 'executionAuthorityId'>);

/** The terms of a request whose relayer resolves some of the arguments. */
export type ResolvedExecutionTerms = ExecutionTerms & Pick<RelayTerms, 'maxArgsLen'>;

/** An L1 call to ask for. */
export type TargetCall = {
  /** A contract other than the executor. Relayers do not call an account without code. */
  target: EthAddress;
  /**
   * The encoded call. If the executor appends its last argument, this has an empty value for it: `[]` for the witnesses of
   * the messages, `0x` for the arguments that the relayer resolves, or a tuple of both.
   */
  calldata: Hex;
  /** The L2-to-L1 messages that the call consumes. The target gets their witnesses in this order. */
  messages?: MessageReference[];
  /** Whether the executor tells the target which request it is executing. */
  exposeContext?: boolean;
  /** Whether the executor checks that the request itself is proven, for a target without messages that depends on it. */
  requireProven?: boolean;
};

/** A request that is ready for the ledger. */
export type BuiltRelayRequest = {
  id: Fr;
  core: RelayCore;
  terms: RelayTerms;
  /** Hash of the message by which the ledger sends the ID to the vault. */
  messageHash: Fr;
  /** Undefined for a request that only rewards a fast proof. */
  payload: ExecutionPayload | undefined;
  /** The payload as the ledger takes it, padded to one of its sizes. Empty if there is no payload. */
  payloadFields: Fr[];
};

/** Builds a request for a call whose only argument to append, if any, is the witnesses of its messages. */
export function buildVanillaRequest(
  context: RelayRequestContext,
  call: TargetCall,
  terms: ExecutionTerms,
): BuiltRelayRequest {
  return buildExecutionRequest(context, buildPayload(RelayPayloadType.VANILLA, call, Buffer.alloc(0)), terms);
}

/**
 * Builds a request for a call with arguments that the relayer reads from an L1 contract.
 * @param call - The call, with the contract that implements `RELAY_RESOLVER_ABI`.
 */
export function buildResolverRequest(
  context: RelayRequestContext,
  call: TargetCall & { resolver: EthAddress },
  terms: ResolvedExecutionTerms,
): BuiltRelayRequest {
  const payload = buildPayload(RelayPayloadType.L1_RESOLVER, call, call.resolver.toBuffer());
  return buildExecutionRequest(context, payload, terms);
}

/**
 * Builds a request for a call with arguments that the relayer gets from a server.
 * @param call - The call, with the absolute HTTPS URL to send a POST to. The request commits to it byte by byte. It needs
 * a host name and the default port, and cannot have a user or password.
 */
export function buildHttpRequest(
  context: RelayRequestContext,
  call: TargetCall & { url: string },
  terms: ResolvedExecutionTerms,
): BuiltRelayRequest {
  return buildExecutionRequest(context, buildPayload(RelayPayloadType.PLAIN_HTTP, call, Buffer.from(call.url)), terms);
}

/** A withdrawal from Oxide to finalize on L1. */
export type OxideWithdrawalCall = {
  withdrawal: OxideWithdrawal;
  /**
   * The message with which the L2 token tells the portal about the withdrawal. It can be in the transaction of the
   * request, or in an earlier one.
   */
  message: MessageReference;
  /**
   * The absolute HTTPS URL of the fleet of enclaves of that portal. The request commits to it byte by byte. It needs a
   * host name and the default port, and cannot have a user or password.
   */
  fleetUrl: string;
  /**
   * Whether to commit `REQUIRE_PROVEN` and quote the payment witness, making the request eligible for atomic
   * `executeAndSettle`. Defaults to false.
   */
  requireProven?: boolean;
};

/**
 * Builds a request that finalizes a withdrawal from Oxide, with any portal. The relayer gets a signature from the fleet
 * once the message is proven. Nothing here checks that the message is the one of the withdrawal, or that the fleet is
 * the one of the portal. With others, nobody can execute the request, and its funds are locked until the deadline.
 */
export function buildOxideRequest(
  context: RelayRequestContext,
  { withdrawal, message, fleetUrl, requireProven = false }: OxideWithdrawalCall,
  terms: ExecutionTerms,
): BuiltRelayRequest {
  const call = {
    target: OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
    calldata: encodeOxideWithdrawal(withdrawal),
    messages: [message],
    requireProven,
  };
  const payload = buildPayload(RelayPayloadType.OXIDE_WITHDRAWAL, call, Buffer.from(fleetUrl));
  const { maxArgsLen = computeMaxArgsLength(getCallShape(payload), OXIDE_RESOLVED_ARGS_LENGTH) } = terms;
  return buildExecutionRequest(context, payload, { ...terms, maxArgsLen });
}

/** Builds a request that only rewards a fast proof of its transaction. */
export function buildProofRequest(context: RelayRequestContext, terms: LatencyTerms): BuiltRelayRequest {
  const { latencyTip, latencyDeadline } = terms;
  return buildRequest(context, {
    maxTotalGasLimit: 0,
    maxArgsLen: 0,
    maxAztecPerGas: 0n,
    maxPriorityAztecPerGas: 0n,
    executionAuthorityId: 0,
    relayTip: 0n,
    deadline: 0n,
    latencyTip,
    latencyDeadline,
  });
}

/** Options for building a relayed ledger withdrawal finalization request. */
export type FinalizeWithdrawalOptions = Omit<MessageReference, 'hash'> & {
  /**
   * Whether to commit `REQUIRE_PROVEN` and quote the payment witness, making the request eligible for atomic
   * `executeAndSettle`. Defaults to false.
   */
  requireProven?: boolean;
};

/**
 * Builds a request for the call that finalizes a withdrawal from the ledger, so that its recipient needs no ETH. Only the
 * app can withdraw, so it needs a function that calls `withdraw` in the ledger, in the same transaction or, if the message
 * has a `txHash`, in an earlier one. An app that leaves for good cannot pay for this with what it withdraws. It has to keep
 * the withdrawal and its transaction hash, and finalize it on L1 with `encodeFinalizeWithdrawal`.
 * @param options - Where the withdrawal is, if it is not in the transaction of the request, and whether to commit `REQUIRE_PROVEN`.
 */
export function buildFinalizeWithdrawalRequest(
  context: RelayRequestContext,
  withdrawal: RelayWithdrawal,
  terms: ExecutionTerms,
  { requireProven = false, ...source }: FinalizeWithdrawalOptions = {},
): BuiltRelayRequest {
  const { deployment } = context;
  assertWithdrawal(withdrawal, deployment);
  const call = {
    target: deployment.vault,
    calldata: encodeFinalizeWithdrawal(withdrawal, []),
    messages: [{ hash: computeWithdrawalMessage(withdrawal, deployment), ...source }],
    requireProven,
  };
  return buildVanillaRequest(context, call, terms);
}

/**
 * Builds a request for the call of a payload. Rejects one that the ledger does not accept, or that no relayer would
 * execute, since the funds of the app would be locked until the deadline. Neither the balance of the app nor the state of
 * L1 are checked, and neither is the gas for an executor other than the initial one.
 */
export function buildExecutionRequest(
  context: RelayRequestContext,
  payload: ExecutionPayload,
  executionTerms: ExecutionTerms,
): BuiltRelayRequest {
  if (payload.target.isZero()) {
    throw new RelayCodecError('invalid_target', 'The target of a request cannot be the zero address');
  }
  assertOwnMessageCount(payload.messages);
  const { maxArgsLen = computeDefaultMaxArgsLength(payload), latencyTip = 0n, latencyDeadline = 0n } = executionTerms;
  validateDispatch(payload, maxArgsLen);
  const { maxAztecPerGas, maxPriorityAztecPerGas, relayTip, deadline } = executionTerms;
  const terms = {
    ...computeGasTerms(getOverheadParams(payload, maxArgsLen), executionTerms),
    maxArgsLen,
    maxAztecPerGas,
    maxPriorityAztecPerGas,
    relayTip,
    deadline,
    latencyTip,
    latencyDeadline,
  };
  return buildRequest(context, terms, payload);
}

/** Returns what determines how much gas the executor needs for a payload. */
export function getOverheadParams(payload: ExecutionPayload, maxArgsLen: number): OverheadParams {
  return { maxArgsLen, ...getCallShape(payload) };
}

function getCallShape({ fixedArgs, flags, messages }: ExecutionPayload): Omit<OverheadParams, 'maxArgsLen'> {
  return { fixedArgsLength: fixedArgs.length, flags, messageCount: messages.length };
}

function buildRequest(
  { deployment, app, salt, anchorTimestamp }: RelayRequestContext,
  terms: RelayTerms,
  payload?: ExecutionPayload,
): BuiltRelayRequest {
  const payloadHash = payload ? computePayloadHash(payload) : Fr.ZERO;
  const core = { app, salt, payloadHash, ...packRelayTerms(terms) };
  if (getRelayMode(core) === 'execution') {
    assertDeadline('Execution', terms.deadline, anchorTimestamp, MAX_EXECUTION_WINDOW);
  }
  if (terms.latencyTip > 0n) {
    assertDeadline('Latency', terms.latencyDeadline, anchorTimestamp, MAX_LATENCY_WINDOW);
  }
  const id = computeRelayRequestId(core, deployment);
  return {
    id,
    core,
    terms,
    messageHash: computeLedgerMessageLeaf(id, deployment),
    payload,
    payloadFields: payload ? encodeExecutionPayload(payload) : [],
  };
}

function buildPayload(payloadType: RelayPayloadType, call: TargetCall, handlerData: Buffer): ExecutionPayload {
  const { target, calldata, messages = [], exposeContext = false, requireProven = false } = call;
  const calldataBuffer = hexToBuffer(calldata);
  if (bufferToHex(calldataBuffer) !== calldata.toLowerCase()) {
    throw new RelayCodecError('invalid_calldata', 'The calldata of a request has to be a hex string of whole bytes');
  }
  const flags =
    (messages.length > 0 ? RelayFlag.WITNESSES : 0) |
    (payloadType === RelayPayloadType.VANILLA ? 0 : RelayFlag.RESOLVED_ARGS) |
    (exposeContext ? RelayFlag.EXPOSE_CONTEXT : 0) |
    (requireProven ? RelayFlag.REQUIRE_PROVEN : 0);
  return { payloadType, target, flags, messages, handlerData, ...splitTargetCalldata(flags, calldataBuffer) };
}

function computeGasTerms(
  params: OverheadParams,
  terms: ExecutionTerms,
): Pick<RelayTerms, 'maxTotalGasLimit' | 'executionAuthorityId'> {
  if ('targetGas' in terms) {
    return { maxTotalGasLimit: computeMaxTotalGasLimit(params, terms.targetGas), executionAuthorityId: 0 };
  }
  const { maxTotalGasLimit, executionAuthorityId } = terms;
  if (executionAuthorityId === 0) {
    assertOuterGasLimit(computeRequiredGasLimit(params, maxTotalGasLimit));
  }
  return { maxTotalGasLimit, executionAuthorityId };
}

function computeDefaultMaxArgsLength(payload: ExecutionPayload): number {
  if (hasFlag(payload.flags, RelayFlag.RESOLVED_ARGS)) {
    throw new RelayCodecError(
      'max_args_len_out_of_range',
      'A request with arguments to resolve needs a limit on their length',
    );
  }
  return computeMaxArgsLength(getCallShape(payload), 0);
}

/** Returns the length of the longest arguments that a call can have, up to the limit of the protocol. */
export function computeMaxArgsLength(
  { flags, fixedArgsLength, messageCount }: Omit<OverheadParams, 'maxArgsLen'>,
  resolvedArgsLength: number,
): number {
  const length = computeTargetArgsLength({
    flags,
    fixedArgsLength,
    pathLengths: times(messageCount, () => MAX_WITNESS_PATH_LENGTH),
    resolvedArgsLength,
  });
  return Math.min(length, MAX_TARGET_ARGS_LENGTH);
}

function assertDeadline(name: string, deadline: bigint, anchorTimestamp: bigint, maxWindow: bigint): void {
  if (deadline <= anchorTimestamp || deadline > anchorTimestamp + maxWindow) {
    throw new RelayCodecError(
      'deadline_out_of_range',
      `${name} deadline ${deadline} is not in the ${maxWindow} seconds after the anchor block, at ${anchorTimestamp}`,
    );
  }
}
