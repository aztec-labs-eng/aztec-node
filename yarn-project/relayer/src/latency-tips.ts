import type { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { pick } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { type RelayTerms, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { isDeepStrictEqual } from 'util';

import type { AllowedApps } from './allowed-apps.js';
import type { RelayRequestChanges, RelayRequestStore } from './request-store.js';
import { type RelayRequest, isIncluded, mayBeExecutedByRelayer } from './request.js';

/** The executor that every vault has. It never keeps the vault from settling a request. */
export const DEFAULT_EXECUTION_AUTHORITY_ID = 0;

/** What a request pays to the prover that first proves its checkpoint, if the vault sees that in time. */
export type LatencyTip = Readonly<{
  /** ID of the request. */
  id: string;
  checkpoint: CheckpointNumber;
  /** In AZTEC base units, with the fee of the protocol. */
  amount: bigint;
  /** In seconds. */
  deadline: bigint;
  /** The block that includes the request, as far as the store knows, which can be behind the chain of the node. */
  blockNumber: BlockNumber;
  blockHash: string;
  /** What the relayer may have executed the request for. Only L1 knows if it did. */
  execution?: Pick<RelayTerms, 'executionAuthorityId' | 'relayTip' | 'deadline'>;
}>;

export type LatencyTipsDeps = {
  /** Has the store of requests that is open at each moment. */
  tracker: { readonly requests: Pick<RelayRequestStore, 'getAll' | 'get'> };
  /** IDs of the executors in the vault that the operator uses. */
  executionAuthorityIds: number[];
  /** The apps whose tips count. A proof can also win those of others. */
  allowedApps: AllowedApps;
  dateProvider: DateProvider;
};

/**
 * Knows the latency tips whose deadline has not passed, whether or not their checkpoints are proven. Leaves out the
 * requests that only an executor other than the default one can execute, since it could keep the vault from paying.
 */
export class LatencyTips {
  private readonly tips = new Map<string, LatencyTip>();
  /** Requests that changed in the store since the last update. */
  private readonly changed = new Map<string, Fr>();
  private isLoaded = false;
  private version = 0;
  /** Ends once nothing is reading the store. Never rejects. */
  private reading: Promise<void> = Promise.resolve();

  constructor(private readonly deps: LatencyTipsDeps) {}

  public reset(): void {
    this.tips.clear();
    this.changed.clear();
    this.isLoaded = false;
  }

  /** Has to be called after each change to the store of requests. */
  public onRequestsChanged({ updated, removed }: RelayRequestChanges): void {
    [...updated, ...removed].forEach(id => this.changed.set(id.toString(), id));
  }

  /** Changes when any tip does. The store also reports changes to the rest of what a request has. */
  public getVersion(): number {
    return this.version;
  }

  /** Reads what changed in the store, also what another call is still reading. */
  public update(signal: AbortSignal): Promise<void> {
    const update = this.reading.then(() => this.read(signal));
    this.reading = update.catch(() => {});
    return update;
  }

  /** Returns the tips that a proof can still win if the vault sees it by some time, in seconds. */
  public getOpen(time: bigint): LatencyTip[] {
    const now = BigInt(Math.floor(this.deps.dateProvider.now() / 1000));
    const open: LatencyTip[] = [];
    for (const [key, tip] of this.tips) {
      if (tip.deadline < now && tip.deadline < time) {
        this.tips.delete(key);
      } else if (tip.deadline >= time) {
        open.push(tip);
      }
    }
    return open;
  }

  private async read(signal: AbortSignal): Promise<void> {
    const { requests } = this.deps.tracker;
    if (!this.isLoaded) {
      for await (const request of requests.getAll()) {
        signal.throwIfAborted();
        this.track(request.id, request);
      }
      this.isLoaded = true;
    }
    for (const [key, id] of this.changed) {
      signal.throwIfAborted();
      // Before reading it, so that another change in the meantime is not lost.
      this.changed.delete(key);
      try {
        this.track(id, await requests.get(id));
      } catch (err) {
        this.changed.set(key, id);
        throw err;
      }
    }
  }

  private track(id: Fr, request: RelayRequest | undefined): void {
    const key = id.toString();
    const tip = request && this.getTip(request);
    if (isDeepStrictEqual(tip, this.tips.get(key))) {
      return;
    }
    this.version++;
    if (tip) {
      this.tips.set(key, tip);
    } else {
      this.tips.delete(key);
    }
  }

  private getTip(request: RelayRequest): LatencyTip | undefined {
    const { core } = request;
    const terms = unpackRelayTerms(core);
    const { latencyTip: amount, latencyDeadline: deadline, executionAuthorityId } = terms;
    const isPayable =
      core.payloadHash.isZero() ||
      (executionAuthorityId === DEFAULT_EXECUTION_AUTHORITY_ID &&
        this.deps.executionAuthorityIds.includes(executionAuthorityId));
    return amount > 0n && isPayable && this.deps.allowedApps.has(core) && isIncluded(request)
      ? {
          id: request.id.toString(),
          checkpoint: request.inclusion.checkpointNumber,
          amount,
          deadline,
          ...pick(request.inclusion, 'blockNumber', 'blockHash'),
          ...(mayBeExecutedByRelayer(request) && {
            execution: pick(terms, 'executionAuthorityId', 'relayTip', 'deadline'),
          }),
        }
      : undefined;
  }
}
