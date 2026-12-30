import { asyncPool } from '@aztec-labs/foundation/async-pool';
import { LruMap } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import type { DateProvider } from '@aztec-labs/foundation/timer';

import { describeError } from './errors.js';
import type { ScreeningService } from './screening-service.js';

const MINUTE_MS = 60_000;
/** Time to settle after an answer that accepts a payee. Short, since the service can take the answer from its memory. */
const ACCEPTED_MS = MINUTE_MS;
/** Time to sign what was chosen with such an answer. Without it, answers would get too old in the middle of a pass. */
const SIGNING_MS = MINUTE_MS;
/** How long to leave out a payee after an answer that refuses it, or none. Doubles each time. */
const MIN_HOLD_MS = 5 * MINUTE_MS;
const MAX_HOLD_MS = 6 * 60 * MINUTE_MS;

const MAX_KNOWN_PAYEES = 10_000;
/** Most payees to ask about before looking again at which ones are worth it. */
const MAX_PAYEES_PER_CHECK = 20;
const CONCURRENCY = 4;

/**
 * What is known about paying someone:
 * - `accepted`: every check accepted it, not long ago.
 * - `held-back`: it was refused, or there was no clear answer, and it is not time to ask again.
 * - `unknown`: the service has to be asked.
 */
export type PayeeStatus = 'accepted' | 'held-back' | 'unknown';

export type PayeeScreenerDeps = {
  /** Addresses that cannot be paid, in lower case. */
  denylist?: ReadonlySet<string>;
  /** Has to clear every payee. The same one as for the executions, so that they share its answers. */
  service?: Pick<ScreeningService, 'screen' | 'isRefused'>;
  dateProvider: DateProvider;
  log: Logger;
};

/**
 * Says which payees of others can be paid by a settlement. It asks the service in the background, so that what the
 * operator is owed never waits for an answer about a stranger.
 */
export class PayeeScreener {
  private readonly answers = new LruMap<string, { isAccepted: boolean; expiresAt: number; failures: number }>(
    MAX_KNOWN_PAYEES,
  );
  private running: Promise<void> | undefined;
  private stopping = new AbortController();

  constructor(private readonly deps: PayeeScreenerDeps) {}

  public start(): void {
    this.stopping = new AbortController();
  }

  public async stop(): Promise<void> {
    this.stopping.abort();
    await this.running;
  }

  /** Whether some answers are on their way. */
  public get isChecking(): boolean {
    return this.running !== undefined;
  }

  /** Whether a transaction that was prepared while a payee was accepted can still pay it. */
  public canStillPay(payee: EthAddress): boolean {
    return this.getStatusAt(payee, this.deps.dateProvider.now() - SIGNING_MS) === 'accepted';
  }

  public getStatus(payee: EthAddress): PayeeStatus {
    return this.getStatusAt(payee, this.deps.dateProvider.now());
  }

  private getStatusAt(payee: EthAddress, now: number): PayeeStatus {
    const { denylist, service } = this.deps;
    // An execution can have learnt of a refusal after this did of the opposite.
    if (denylist?.has(payee.toString()) || service?.isRefused(payee.toString())) {
      return 'held-back';
    } else if (!service) {
      return 'accepted';
    }
    const answer = this.answers.get(payee.toString());
    if (!answer || answer.expiresAt <= now) {
      return 'unknown';
    }
    return answer.isAccepted ? 'accepted' : 'held-back';
  }

  /** Starts to ask about the payees that are not known, unless it is already asking. Never throws. */
  public check(payees: EthAddress[]): void {
    const { service } = this.deps;
    const unknown = new Map(payees.filter(p => this.getStatus(p) === 'unknown').map(p => [p.toString(), p]));
    if (!service || this.running || unknown.size === 0 || this.stopping.signal.aborted) {
      return;
    }
    const { signal } = this.stopping;
    const asked = [...unknown.values()].slice(0, MAX_PAYEES_PER_CHECK);
    this.running = asyncPool(CONCURRENCY, asked, payee => this.ask(service, payee, signal)).then(() => {
      this.running = undefined;
    });
  }

  private async ask(service: Pick<ScreeningService, 'screen'>, payee: EthAddress, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return;
    }
    const { dateProvider, log } = this.deps;
    const key = payee.toString();
    let reason: string | undefined;
    try {
      const { status } = await service.screen(undefined, [key], signal);
      reason = status === 'accepted' ? undefined : 'the service refuses it';
    } catch (err) {
      reason = describeError(err);
    }
    if (signal.aborted) {
      return;
    }
    if (reason === undefined) {
      this.answers.set(key, { isAccepted: true, expiresAt: dateProvider.now() + ACCEPTED_MS, failures: 0 });
      return;
    }
    const failures = (this.answers.get(key)?.failures ?? 0) + 1;
    const holdMs = Math.min(MIN_HOLD_MS * 2 ** Math.min(failures - 1, 10), MAX_HOLD_MS);
    this.answers.set(key, { isAccepted: false, expiresAt: dateProvider.now() + holdMs, failures });
    log.info(`Not settling the relay requests that pay ${key} for now: ${reason}`, { payee: key, holdMs });
  }
}
