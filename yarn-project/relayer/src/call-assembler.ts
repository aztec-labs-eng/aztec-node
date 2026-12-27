import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  type ExecutionPayload,
  type LookupInputs,
  RelayCodecError,
  type RelayErrorReason,
  type RelayTerms,
  type RelayerInputs,
  assertOuterGasLimit,
  buildRelayCall,
  computeRequiredGasLimit,
  encodeExecuteCalldata,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';
import type { Hex } from 'viem';

import type { NodeDeployment } from './deployment.js';
import type { CanonicalL1State, OutboxRoot } from './l1-state.js';
import { type InclusionSource, buildLookupInputs } from './lookup-inputs.js';
import { MessageLocator } from './message-locator.js';
import { type MessageSource, MessageWitnessFinder, type RelayWitnesses } from './message-witnesses.js';
import { RelayRejectedError, type RelayResult, toRelayResult } from './rejection.js';
import type { IncludedRelayRequest, RelayCandidate } from './request.js';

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
  request: Readonly<Pick<IncludedRelayRequest, 'id' | 'txHash'> & { app: AztecAddress; blockHash: string }>;
  terms: Readonly<RelayTerms>;
  target: EthAddress;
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
    candidate: RelayCandidate,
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

  private async buildAssembledCall(
    { request, payload }: RelayCandidate,
    state: CanonicalL1State,
    { terms, gasLimit, executor, found }: CheckedRequest,
    resolvedArgs: Buffer | undefined,
  ): Promise<AssembledRelayCall> {
    const { witnesses, requestWitness, roots } = found;
    const inputs = { witnesses, requestWitness, relayerResolvedArgs: resolvedArgs };
    const data = encodeExecuteCalldata(buildCall(request, payload, inputs), this.payee);
    const netRelayTip = await computeNetRelayTip(terms, state);

    const { id, txHash, inclusion, core } = request;
    return Object.freeze({
      request: Object.freeze({ id, txHash, app: core.app, blockHash: inclusion.blockHash }),
      terms: Object.freeze(terms),
      target: payload.target,
      executor,
      data,
      gasLimit,
      netRelayTip,
      roots: Object.freeze(roots),
      state,
    });
  }

  private async checkAndFindWitnesses(
    { request, payload }: RelayCandidate,
    state: CanonicalL1State,
  ): Promise<CheckedRequest> {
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

    // The witnesses go last, since they are by far the most work.
    const found = await this.witnessFinder.find({ request, payload }, state);
    return { terms, gasLimit, executor, found };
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
  return tip - (tip * BigInt(await state.getTipFeeBps(deadline))) / MAX_BPS;
}

function computeGasLimit({ maxArgsLen, maxTotalGasLimit }: RelayTerms, payload: ExecutionPayload): bigint {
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

function buildCall({ core }: IncludedRelayRequest, payload: ExecutionPayload, inputs: RelayerInputs) {
  try {
    return buildRelayCall(core, payload, inputs);
  } catch (err) {
    if (err instanceof RelayCodecError && INPUT_REASONS.has(err.reason)) {
      throw new RelayRejectedError('invalid-request', 'new-state', err.message, { reason: err.reason });
    }
    throw err;
  }
}
