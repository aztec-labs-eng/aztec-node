import { pick } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  type ExecutionPayload,
  type LookupInputs,
  RelayCodecError,
  type RelayErrorReason,
  RelayFlag,
  type RelayTerms,
  type RelayerInputs,
  assertOuterGasLimit,
  assertPayloadHash,
  buildRelayCall,
  computeRequiredGasLimit,
  encodeExecuteCalldata,
  hasFlag,
  unpackRelayTerms,
  validateDispatch,
} from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';
import type { Hex } from 'viem';

import { assertArgsFit } from './args-handler.js';
import type { CurrentArgs } from './args-lookups.js';
import type { NodeDeployment } from './deployment.js';
import type { ExpectedProof } from './expected-proofs.js';
import type { CanonicalL1State, OutboxRoot } from './l1-state.js';
import { type InclusionSource, buildLookupInputs } from './lookup-inputs.js';
import { MessageLocator } from './message-locator.js';
import { type MessageSource, MessageWitnessFinder, type RelayWitnesses } from './message-witnesses.js';
import type { ProjectedWitnesses } from './projected-witnesses.js';
import { RelayRejectedError, type RelayResult, toRelayResult, unwrapRelayResult } from './rejection.js';
import type { AnyRelayCandidate, IncludedRelayRequest, RelayCandidate, RelayRequestInclusion } from './request.js';

const MAX_BPS = 10_000n;

/**
 * Reasons that depend on what the relayer adds to a request. The arguments of the request itself fit, or it would have
 * no gas limit. But a resolver can return less, and the length of a witness depends on the other blocks of its
 * checkpoint.
 */
const INPUT_REASONS: ReadonlySet<RelayErrorReason> = new Set([
  'missing_resolved_args',
  'unexpected_resolved_args',
  'args_too_long',
]);

/** The L1 call that executes a request, for the state that it was assembled on and no other. */
export type AssembledRelayCall = Readonly<{
  request: Readonly<
    Pick<IncludedRelayRequest, 'id' | 'txHash'> & {
      app: AztecAddress;
      /** The L2 block that has the request. Unset if its transaction is still in the mempool. */
      inclusion?: Readonly<Pick<RelayRequestInclusion, 'blockNumber' | 'blockHash'>>;
    }
  >;
  terms: Readonly<RelayTerms>;
  /** What the request asks for. The data below has it, with what the relayer adds. */
  payload: Readonly<ExecutionPayload>;
  executor: Hex;
  data: Hex;
  /** Enough whatever the target does. */
  gasLimit: bigint;
  /** What is left of the relay tip after the fee of the protocol, in AZTEC base units. */
  netRelayTip: bigint;
  /** The roots of the Outbox that the call needs. */
  roots: readonly OutboxRoot[];
  state: CanonicalL1State;
}>;

/** A call without the roots that it needs, for what does not depend on them. */
export type RelayCall = Omit<AssembledRelayCall, 'roots'>;

/**
 * A call with witnesses for a root that only exists after a proof that is not on L1. It reverts without that proof, so it
 * can only go right after it in the same bundle, and nothing that sends calls by themselves takes it.
 */
export type ProjectedRelayCall = Readonly<{
  type: 'projected';
  proof: ExpectedProof;
  call: RelayCall;
  /**
   * Whether the executor itself checks that the L2 block of the request is proven. The witnesses of other messages are
   * only for the target, which can ignore them.
   */
  provesRequest: boolean;
  /** Until when the arguments that the relayer looked up can be used. Unset if it did not look up any. */
  argsEndAtMs?: number;
}>;

/** What the call of a request needs, except for the arguments that the relayer has to look up. */
type CheckedRequest = { terms: RelayTerms; gasLimit: bigint; executor: Hex; found: RelayWitnesses };

/** A request that only lacks the arguments that the relayer has to look up. */
export type PreparedLookup = {
  inputs: LookupInputs;
  /** Builds the call with the arguments that were found for these inputs, and the same witnesses. Never throws. */
  assemble(resolvedArgs: Buffer): Promise<RelayResult<AssembledRelayCall>>;
};

/** Turns requests into the calls that execute them. Does not decide whether they are worth it. */
export class RelayCallAssembler {
  private readonly locator: MessageLocator;
  private readonly witnessFinder: MessageWitnessFinder;

  /**
   * @param payee - Receives what the vault pays for the calls.
   * @param deployment - The rollup that the requests come from.
   */
  constructor(
    private readonly blockSource: MessageSource & InclusionSource,
    private readonly payee: EthAddress,
    private readonly deployment: Pick<NodeDeployment, 'l1ChainId' | 'rollupVersion' | 'rollupAddress'>,
  ) {
    this.locator = new MessageLocator(blockSource);
    this.witnessFinder = new MessageWitnessFinder(blockSource);
  }

  /**
   * Builds the call of a request, after checking all that can be known without running it. Never throws.
   * @param resolvedArgs - What the lookup of its arguments returned. Must be set exactly when the flags of the payload ask for it.
   */
  public assemble(
    candidate: AnyRelayCandidate,
    state: CanonicalL1State,
    resolvedArgs?: Buffer,
  ): Promise<RelayResult<AssembledRelayCall>> {
    return toRelayResult(async () =>
      this.buildAssembledCall(candidate, state, await this.checkAndFindWitnesses(candidate, state), resolvedArgs),
    );
  }

  /**
   * Collects what the server or the L1 contract of a request needs to return its arguments, after the same checks. So
   * nothing is asked for a request that could not be executed whatever the answer is. Never throws.
   */
  public prepareLookup(candidate: RelayCandidate, state: CanonicalL1State): Promise<RelayResult<PreparedLookup>> {
    return toRelayResult(async () => {
      const { request, payload } = candidate;
      const checked = await this.checkAndFindWitnesses(candidate, state);
      const { terms, executor, found } = checked;
      const { witnesses, requestWitness } = found;
      buildCall(request, payload, { witnesses, requestWitness, relayerResolvedArgs: Buffer.alloc(0) });
      const requestTx = await this.locator.getRequestTx(request);
      const context = { terms, executor: EthAddress.fromString(executor), deployment: this.deployment };
      return {
        inputs: await buildLookupInputs(candidate, context, requestTx, found, this.blockSource),
        assemble: resolvedArgs => toRelayResult(() => this.buildAssembledCall(candidate, state, checked, resolvedArgs)),
      };
    });
  }

  /**
   * Collects what the server of a request will need if a proof lands, after the checks that do not depend on the proof.
   * The witnesses only leave this in those inputs, not in a call. Never throws.
   * @param project - Finds the witnesses for the root that the proof would write to the Outbox.
   */
  public prepareEarlyLookup(
    candidate: RelayCandidate,
    state: CanonicalL1State,
    project: () => Promise<ProjectedWitnesses>,
  ): Promise<RelayResult<{ inputs: LookupInputs; proof: ExpectedProof }>> {
    return toRelayResult(async () => {
      const { core } = candidate.request;
      // What building the call checks later, without a call.
      assertPayloadHash(core, candidate.payload);
      validateDispatch(candidate.payload, unpackRelayTerms(core).maxArgsLen);
      const { terms, executor } = await this.checkRequest(candidate, state);
      const projected = await project();
      const context = { terms, executor: EthAddress.fromString(executor), deployment: this.deployment };
      const { requestTx, proof } = projected;
      const inputs = await buildLookupInputs(candidate, context, requestTx, projected, this.blockSource);
      assertArgsFit(Buffer.alloc(0), inputs);
      return { inputs, proof };
    });
  }

  /**
   * Builds the call that a request can have right after a proof that is not on L1. Never throws.
   * @param project - Finds the witnesses for the root that the proof would write to the Outbox.
   * @param getArgs - Returns the arguments that the relayer already found for some inputs, if the payload leaves any to it.
   */
  public assembleAfterProof(
    candidate: RelayCandidate,
    state: CanonicalL1State,
    project: () => Promise<ProjectedWitnesses>,
    getArgs: (inputs: LookupInputs) => Promise<RelayResult<CurrentArgs | undefined>>,
  ): Promise<RelayResult<ProjectedRelayCall>> {
    return toRelayResult(async () => {
      const checked = await this.checkRequest(candidate, state);
      const projected = await project();
      const { proof, requestTx } = projected;
      let resolved: CurrentArgs | undefined;
      if (hasFlag(candidate.payload.flags, RelayFlag.RESOLVED_ARGS)) {
        const context = {
          terms: checked.terms,
          executor: EthAddress.fromString(checked.executor),
          deployment: this.deployment,
        };
        const inputs = await buildLookupInputs(candidate, context, requestTx, projected, this.blockSource);
        resolved = unwrapRelayResult(await getArgs(inputs));
        if (!resolved) {
          throw new RelayRejectedError('lookup-failed', 'after-error', 'Its arguments were not found before the proof');
        }
      }
      const call = await this.buildCall(candidate, state, checked, projected, resolved?.args);
      const provesRequest =
        hasFlag(candidate.payload.flags, RelayFlag.REQUIRE_PROVEN) && projected.requestWitness !== undefined;
      return Object.freeze({
        type: 'projected' as const,
        proof,
        call: Object.freeze(call),
        provesRequest,
        argsEndAtMs: resolved?.endsAtMs,
      });
    });
  }

  private async buildAssembledCall(
    candidate: AnyRelayCandidate,
    state: CanonicalL1State,
    { found, ...checked }: CheckedRequest,
    resolvedArgs: Buffer | undefined,
  ): Promise<AssembledRelayCall> {
    const call = await this.buildCall(candidate, state, checked, found, resolvedArgs);
    return Object.freeze({ ...call, roots: Object.freeze(found.roots) });
  }

  private async buildCall(
    { request, payload }: AnyRelayCandidate,
    state: CanonicalL1State,
    { terms, gasLimit, executor }: Omit<CheckedRequest, 'found'>,
    { witnesses, requestWitness }: Pick<RelayWitnesses, 'witnesses' | 'requestWitness'>,
    resolvedArgs: Buffer | undefined,
  ): Promise<RelayCall> {
    const inputs = { witnesses, requestWitness, relayerResolvedArgs: resolvedArgs };
    const data = encodeExecuteCalldata(buildCall(request, payload, inputs), this.payee);
    const netRelayTip = await computeNetRelayTip(terms, state);

    const { id, txHash, inclusion, core } = request;
    return {
      request: Object.freeze({
        id,
        txHash,
        app: core.app,
        inclusion: inclusion && pick(inclusion, 'blockNumber', 'blockHash'),
      }),
      terms: Object.freeze(terms),
      payload,
      executor,
      data,
      gasLimit,
      netRelayTip,
      state,
    };
  }

  private async checkAndFindWitnesses(candidate: AnyRelayCandidate, state: CanonicalL1State): Promise<CheckedRequest> {
    const checked = await this.checkRequest(candidate, state);
    // The witnesses go last, since they are by far the most work.
    return { ...checked, found: await this.witnessFinder.find(candidate, state) };
  }

  /** Checks what does not depend on the messages of a request. */
  private async checkRequest(
    { request, payload }: AnyRelayCandidate,
    state: CanonicalL1State,
  ): Promise<Omit<CheckedRequest, 'found'>> {
    const terms = unpackRelayTerms(request.core);
    if (state.nextBlock.timestamp > terms.deadline) {
      // A reorg can take the time back a little. The store closes the request once its deadline is final.
      throw new RelayRejectedError(
        'expired',
        'new-state',
        `The deadline ${terms.deadline} is before the next L1 block`,
      );
    }
    const gasLimit = computeGasLimit(terms, payload);
    const executor = await getExecutor(request.id, terms, payload, state);
    return { terms, gasLimit, executor };
  }
}

/** Computes what is left of the relay tip after the fee of the protocol, in AZTEC base units. */
export function computeNetRelayTip(
  { relayTip, deadline }: Pick<RelayTerms, 'relayTip' | 'deadline'>,
  state: Pick<CanonicalL1State, 'getTipFeeBps'>,
): Promise<bigint> {
  return computeNetTip(relayTip, deadline, state);
}

/** Computes what is left of a tip with some deadline after the fee of the protocol, in AZTEC base units. */
export async function computeNetTip(
  tip: bigint,
  deadline: bigint,
  state: Pick<CanonicalL1State, 'getTipFeeBps'>,
): Promise<bigint> {
  return subtractTipFee(tip, await state.getTipFeeBps(deadline));
}

/** Returns what is left of a tip after a fee in hundredths of a percent. */
export function subtractTipFee(tip: bigint, feeBps: number): bigint {
  return tip - (tip * BigInt(feeBps)) / MAX_BPS;
}

/**
 * Returns the gas limit of the transaction that executes a request.
 * @throws RelayCodecError if none can execute it.
 */
export function computeGasLimit({ maxArgsLen, maxTotalGasLimit }: RelayTerms, payload: ExecutionPayload): bigint {
  const { fixedArgs, flags, messages } = payload;
  const params = { maxArgsLen, fixedArgsLength: fixedArgs.length, flags, messageCount: messages.length };
  const gasLimit = computeRequiredGasLimit(params, maxTotalGasLimit);
  assertOuterGasLimit(gasLimit);
  return gasLimit;
}

async function getExecutor(id: Fr, terms: RelayTerms, payload: ExecutionPayload, state: CanonicalL1State) {
  const { executionAuthorityId } = terms;
  const executor = await state.getExecutor(executionAuthorityId);
  if (!executor) {
    throw new RelayRejectedError(
      'unknown-executor',
      'new-state',
      `The vault has no executor with ID ${executionAuthorityId}`,
    );
  }
  if (payload.target.equals(EthAddress.fromString(executor))) {
    throw new RelayRejectedError('invalid-request', 'never', 'The target is the executor itself');
  }
  const execution = await state.getExecution(executor, id);
  if (execution !== 'none') {
    const retry = execution === 'final' ? 'never' : 'new-state';
    throw new RelayRejectedError('already-executed', retry, `The executor has a receipt, which is ${execution}`);
  }
  return executor;
}

function buildCall({ core }: Pick<IncludedRelayRequest, 'core'>, payload: ExecutionPayload, inputs: RelayerInputs) {
  try {
    return buildRelayCall(core, payload, inputs);
  } catch (err) {
    if (err instanceof RelayCodecError && INPUT_REASONS.has(err.reason)) {
      throw new RelayRejectedError('invalid-request', 'new-state', err.message, { reason: err.reason });
    }
    throw err;
  }
}
