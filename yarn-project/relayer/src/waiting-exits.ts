import type { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { RelayFlag, type RelayTerms, hasFlag, unpackRelayTerms } from '@aztec-labs/relay-lib';

import { computeGasLimit, subtractTipFee } from './call-assembler.js';
import { type RelayPayment, type RelayPrice, estimateRelayPrice } from './call-price.js';
import type { L1Fees } from './l1-state.js';
import { DEFAULT_EXECUTION_AUTHORITY_ID } from './latency-tips.js';
import { toRelayResult } from './rejection.js';
import type { RelayWorker } from './relay-worker.js';
import type { RequestReservations } from './request-reservations.js';
import type { RelayRequestStore } from './request-store.js';
import { type WorkItem, getInclusionKey } from './work-queue.js';

/** A request that waits for a proof of its own block. What it says about its execution never changes. */
export type WaitingExit = Readonly<{
  id: Fr;
  terms: RelayTerms;
  checkpoint: CheckpointNumber;
}>;

export type WaitingExitsDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'getExecutable'> };
  /** Knows which requests wait for a proof. */
  worker: Pick<RelayWorker, 'getWaitingForProof'>;
  reservations: Pick<RequestReservations, 'isReserved' | 'getHistories'>;
  inFlight: { wasFromMempool(id: Fr): boolean };
};

/** Prices an exit in the next L1 block as any other execution, before anything can run it. */
export function estimateExitPrice(
  { terms }: WaitingExit,
  tipFeeBps: number,
  state: RelayPayment['state'],
  fees: L1Fees,
): RelayPrice {
  return estimateRelayPrice({ terms, netRelayTip: subtractTipFee(terms.relayTip, tipFeeBps), state }, fees);
}

/** Finds the requests that the relayer could execute if their own block was proven. */
export class WaitingExits {
  /** The ones of the last time, by their ID and block. Unset for those that do not need the proof. */
  private known = new Map<string, WaitingExit | undefined>();

  constructor(private readonly deps: WaitingExitsDeps) {}

  /**
   * @param opts.includesBusy - Whether to have those that the relayer is executing or offering in a bundle now too.
   * @param opts.isStopped - Asked before reading each one. If it says so, the answer is empty.
   */
  public async getAll({
    includesBusy = false,
    isStopped = () => false,
  }: { includesBusy?: boolean; isStopped?: () => boolean } = {}): Promise<WaitingExit[]> {
    const { worker, reservations, inFlight } = this.deps;
    const histories = reservations.getHistories();
    const items = worker.getWaitingForProof().filter(({ id }) => !inFlight.wasFromMempool(id));
    const known = new Map<string, WaitingExit | undefined>();
    const exits: (WaitingExit | undefined)[] = [];
    for (const item of items) {
      if (isStopped()) {
        return [];
      }
      const key = `${item.id}:${item.inclusionKey}`;
      const exit = this.known.has(key) ? this.known.get(key) : await this.read(item);
      known.set(key, exit);
      const history = histories.get(item.id.toString());
      const isBusy = reservations.isReserved(item.id) || !!history?.isPending;
      if (!history?.wasMined && (includesBusy || !isBusy)) {
        exits.push(exit);
      }
    }
    this.known = known;
    return compactArray(exits);
  }

  /** Reads a request that waits for a proof. Returns undefined if it can be executed without it, or not at all. */
  private async read({ id, inclusionKey }: Readonly<WorkItem>): Promise<WaitingExit | undefined> {
    const candidate = await this.deps.tracker.requests.getExecutable(id);
    if (
      !candidate ||
      getInclusionKey(candidate.request) !== inclusionKey ||
      !hasFlag(candidate.payload.flags, RelayFlag.REQUIRE_PROVEN)
    ) {
      return undefined;
    }
    const { core, inclusion } = candidate.request;
    const terms = unpackRelayTerms(core);
    const gasLimit = await toRelayResult(() => Promise.resolve(computeGasLimit(terms, candidate.payload)));
    return gasLimit.status === 'ok' && terms.executionAuthorityId === DEFAULT_EXECUTION_AUTHORITY_ID
      ? { id, terms, checkpoint: inclusion.checkpointNumber }
      : undefined;
  }
}
