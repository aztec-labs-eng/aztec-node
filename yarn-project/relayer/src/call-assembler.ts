import { EpochNumber } from '@aztec-labs/foundation/branded-types';
import { pick } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  type ExecutionPayload,
  type LookupInputs,
  MAX_OUTER_GAS_LIMIT,
  type OutboxWitness,
  RelayCodecError,
  type RelayErrorReason,
  type RelayExecutionMode,
  RelayFlag,
  type RelayTerms,
  type RelayerInputs,
  assertOuterGasLimit,
  assertPayloadHash,
  buildRelayCall,
  computeRequiredGasLimit,
  encodeRelayExecutionCalldata,
  getOverheadParams,
  hasFlag,
  unpackRelayTerms,
  validateDispatch,
} from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';
import type { Hex } from 'viem';

import { assertArgsFit } from './args-handler.js';
import type { CurrentArgs } from './args-lookups.js';
import { computeNetRelayTip } from './call-price.js';
import type { NodeDeployment } from './deployment.js';
import type { ExpectedProof } from './expected-proofs.js';
import type { CanonicalL1State, OutboxRoot } from './l1-state.js';
import { type InclusionSource, buildLookupInputs } from './lookup-inputs.js';
import { MessageLocator } from './message-locator.js';
import { type MessageSource, MessageWitnessFinder, type RelayWitnesses } from './message-witnesses.js';
import type { ProjectedWitnesses } from './projected-witnesses.js';
import { RelayRejectedError, type RelayResult, toRelayResult, unwrapRelayResult } from './rejection.js';
import type { AnyRelayCandidate, IncludedRelayRequest, RelayCandidate, RelayRequestInclusion } from './request.js';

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

/** Options that constrain selector selection when assembling a call. */
export type AssembleCallOptions = {
  /** Set to false to force legacy `execute` (e.g. guarded proof exits or legacy fallback). Defaults to true. */
  allowAtomic?: boolean;
};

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
  /** Which executor entrypoint `data` encodes (`execute` or atomic `executeAndSettle`). */
  mode: RelayExecutionMode;
  /** Recipient encoded in the executor call. */
  payee: EthAddress;
  executor: Hex;
  data: Hex;
  /** Enough whatever the target does, for the selected execution mode. */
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
type CheckedRequest = {
  terms: RelayTerms;
  mode: RelayExecutionMode;
  gasLimit: bigint;
  executor: Hex;
  found: RelayWitnesses;
};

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
  private readonly atomicExecutionEnabled: boolean;

  /**
   * @param payee - Receives what the vault pays for the calls.
   * @param deployment - The rollup that the requests come from.
   */
  constructor(
    private readonly blockSource: MessageSource & InclusionSource,
    private readonly payee: EthAddress,
    private readonly deployment: Pick<NodeDeployment, 'l1ChainId' | 'rollupVersion' | 'rollupAddress'>,
    options: { atomicExecutionEnabled?: boolean } = {},
  ) {
    this.locator = new MessageLocator(blockSource);
    this.witnessFinder = new MessageWitnessFinder(blockSource);
    this.atomicExecutionEnabled = options.atomicExecutionEnabled ?? false;
  }

  /**
   * Returns whether this request is eligible to assemble as atomic `executeAndSettle` on `state`: atomic execution is
   * enabled, allowed for this caller, `REQUIRE_PROVEN` is already committed in the payload, the outer atomic gas limit
   * fits within `MAX_OUTER_GAS_LIMIT`, and the registered executor is verified to support atomic execution.
   */
  public async canUseAtomic(
    terms: RelayTerms,
    payload: ExecutionPayload,
    state: CanonicalL1State,
    { allowAtomic = true }: AssembleCallOptions = {},
  ): Promise<boolean> {
    if (!this.atomicExecutionEnabled || !allowAtomic || !hasFlag(payload.flags, RelayFlag.REQUIRE_PROVEN)) {
      return false;
    }
    try {
      if (
        computeRequiredGasLimit(
          getOverheadParams(payload, terms.maxArgsLen),
          terms.maxTotalGasLimit,
          'execute-and-settle',
        ) > MAX_OUTER_GAS_LIMIT
      ) {
        return false;
      }
    } catch {
      return false;
    }
    return await state.supportsAtomicExecution(terms.executionAuthorityId);
  }

  /**
   * Builds the call of a request, after checking all that can be known without running it. Never throws.
   * @param resolvedArgs - What the lookup of its arguments returned. Must be set exactly when the flags of the payload ask for it.
   */
  public assemble(
    candidate: AnyRelayCandidate,
    state: CanonicalL1State,
    resolvedArgs?: Buffer,
    options?: AssembleCallOptions,
  ): Promise<RelayResult<AssembledRelayCall>> {
    return toRelayResult(async () =>
      this.buildAssembledCall(
        candidate,
        state,
        await this.checkAndFindWitnesses(candidate, state, options),
        resolvedArgs,
      ),
    );
  }

  /**
   * Collects what the server or the L1 contract of a request needs to return its arguments, after the same checks. So
   * nothing is asked for a request that could not be executed whatever the answer is. Never throws.
   */
  public prepareLookup(
    candidate: RelayCandidate,
    state: CanonicalL1State,
    options?: AssembleCallOptions,
  ): Promise<RelayResult<PreparedLookup>> {
    return toRelayResult(async () => {
      const { request, payload } = candidate;
      const checked = await this.checkAndFindWitnesses(candidate, state, options);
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
    options?: AssembleCallOptions,
  ): Promise<RelayResult<ProjectedRelayCall>> {
    return toRelayResult(async () => {
      const checked = await this.checkRequest(candidate, state, options);
      const projected = await project();
      const { proof, requestTx } = projected;
      if (projected.requestWitness) {
        await assertNotConsumedIfRootExists(projected.requestWitness, state);
      }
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
    { terms, mode, gasLimit, executor }: Omit<CheckedRequest, 'found'>,
    { witnesses, requestWitness }: Pick<RelayWitnesses, 'witnesses' | 'requestWitness'>,
    resolvedArgs: Buffer | undefined,
  ): Promise<RelayCall> {
    const inputs = { witnesses, requestWitness, relayerResolvedArgs: resolvedArgs };
    const data = encodeRelayExecutionCalldata(mode, buildCall(request, payload, inputs), this.payee);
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
      mode,
      payee: this.payee,
      executor,
      data,
      gasLimit,
      netRelayTip,
      state,
    };
  }

  private async checkAndFindWitnesses(
    candidate: AnyRelayCandidate,
    state: CanonicalL1State,
    options?: AssembleCallOptions,
  ): Promise<CheckedRequest> {
    const checked = await this.checkRequest(candidate, state, options);
    // The witnesses go last, since they are by far the most work.
    const found = await this.witnessFinder.find(candidate, state);
    if (found.requestWitness) {
      await assertNotConsumed(found.requestWitness, state);
    }
    return { ...checked, found };
  }

  /** Checks what does not depend on the messages of a request. */
  private async checkRequest(
    { request, payload }: AnyRelayCandidate,
    state: CanonicalL1State,
    options?: AssembleCallOptions,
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
    const executor = await getExecutor(request.id, terms, payload, state);
    const mode: RelayExecutionMode = (await this.canUseAtomic(terms, payload, state, options))
      ? 'execute-and-settle'
      : 'execute';
    const gasLimit = computeGasLimit(terms, payload, mode);
    return { terms, mode, gasLimit, executor };
  }
}

/**
 * Returns the gas limit of the transaction that executes a request.
 * @throws RelayCodecError if none can execute it.
 */
export function computeGasLimit(
  terms: RelayTerms,
  payload: ExecutionPayload,
  mode: RelayExecutionMode = 'execute',
): bigint {
  const gasLimit = computeRequiredGasLimit(getOverheadParams(payload, terms.maxArgsLen), terms.maxTotalGasLimit, mode);
  assertOuterGasLimit(gasLimit);
  return gasLimit;
}

/** Rejects a request whose payment message is already consumed in the Outbox, regardless of local atomic settings. */
async function assertNotConsumed(witness: OutboxWitness, state: CanonicalL1State): Promise<void> {
  if (!(await state.isConsumed(witness))) {
    return;
  }
  const isFinal = await state.isConsumedFinalized(witness);
  throw new RelayRejectedError(
    'already-executed',
    isFinal ? 'never' : 'new-state',
    `The payment message is already consumed in the Outbox (${isFinal ? 'final' : 'reversible'})`,
  );
}

/**
 * Checks Outbox consumption only when the witness's root already exists on the parent L1 block. Projected witnesses for
 * an unsubmitted proof must not be treated as absent/reverted against the parent Outbox.
 */
async function assertNotConsumedIfRootExists(witness: OutboxWitness, state: CanonicalL1State): Promise<void> {
  const root = await state.getOutboxRoot(EpochNumber.fromBigInt(witness.epoch), Number(witness.numCheckpointsInEpoch));
  if (!root.isZero()) {
    await assertNotConsumed(witness, state);
  }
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
