import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import {
  type ExecutionPayload,
  type RelayDeployment,
  RelayFlag,
  type RelayTerms,
  computeRequiredGasLimit,
} from '@aztec-labs/relay-lib';

import type { ExitMeasurementDeps } from '../exit-measurement.js';
import type { RelayCandidate } from '../request.js';
import { VAULT_GAS } from '../vault-costs.js';
import { getInclusionKey } from '../work-queue.js';
import { makeCapturedRequest, makeExecutionPayload } from './requests.js';

const GAS_TERMS = { maxTotalGasLimit: 1_000_000, maxArgsLen: 1000 };

/** The part of a relayer that has requests that wait for a proof of their own block. */
export class TestExits implements Pick<ExitMeasurementDeps, 'tracker' | 'worker' | 'reservations' | 'inFlight'> {
  /** Last proven checkpoint. */
  public proven = 0;
  /** IDs of the requests that no block has any more, that another part of the relayer has, and that came from the mempool. */
  public readonly dropped = new Set<string>();
  public readonly reserved = new Set<string>();
  public readonly fromMempool = new Set<string>();
  private readonly candidates = new Map<string, RelayCandidate>();

  constructor(private readonly deployment: RelayDeployment) {}

  public readonly tracker: ExitMeasurementDeps['tracker'] = {
    requests: {
      getExecutable: id => Promise.resolve(this.candidates.get(id.toString())),
      get: id => {
        const request = this.candidates.get(id.toString())?.request;
        return Promise.resolve(
          request && this.dropped.has(id.toString()) ? { ...request, inclusion: undefined } : request,
        );
      },
    },
  };

  public readonly worker: ExitMeasurementDeps['worker'] = {
    getWaitingForProof: () =>
      [...this.candidates.values()]
        .filter(({ request }) => request.inclusion.checkpointNumber > this.proven)
        .map(({ request }) => ({
          ...{ id: request.id, inclusionKey: getInclusionKey(request), attempted: false, isTipSelected: false },
          ...{ relayTip: 0n, endsAt: 0n, tries: 0, misses: 0, errors: 0, turn: 0 },
          ...{ wasUnlucky: false, hasNewArgs: false, waitedForProof: true },
          ...{ waitsForCheckpoint: true, warnedOfLimit: false },
        })),
  };

  public readonly reservations: ExitMeasurementDeps['reservations'] = {
    isReserved: id => this.reserved.has(id.toString()),
    getHistories: () => new Map(),
  };

  public readonly inFlight = { wasFromMempool: (id: { toString(): string }) => this.fromMempool.has(id.toString()) };

  /**
   * Adds a request, if AZTEC and ETH are worth the same and there is no priority fee. Returns its ID.
   * @param value - What it earns after its settlement if it uses all the gas that it is signed with, in wei.
   */
  public add(
    checkpoint: number,
    value: bigint,
    gasPrice: bigint,
    { payload: overrides, ...terms }: Partial<RelayTerms> & { payload?: Partial<ExecutionPayload> } = {},
  ): string {
    const payload = { ...makeExecutionPayload(), flags: RelayFlag.REQUIRE_PROVEN, ...overrides };
    const { fixedArgs, flags, messages } = payload;
    const params = { ...GAS_TERMS, fixedArgsLength: fixedArgs.length, flags, messageCount: messages.length };
    const gasLimit = computeRequiredGasLimit(params, GAS_TERMS.maxTotalGasLimit);
    const unpaidGas = gasLimit - BigInt(GAS_TERMS.maxTotalGasLimit) + VAULT_GAS.settle.marginal;
    const prices = { maxAztecPerGas: 2n * gasPrice, maxPriorityAztecPerGas: gasPrice };
    const { id, core, messageHash, txHash } = makeCapturedRequest(this.deployment, {
      payload,
      terms: { ...GAS_TERMS, ...prices, relayTip: value + unpaidGas * gasPrice, ...terms },
    });
    const inclusion = { checkpointNumber: CheckpointNumber(checkpoint), blockHash: '0x' };
    const request = { id, core, messageHash, txHash, inclusion } as RelayCandidate['request'];
    this.candidates.set(id.toString(), { request, payload });
    return id.toString();
  }
}
