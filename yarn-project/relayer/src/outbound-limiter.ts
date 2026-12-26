import type { DateProvider } from '@aztec-labs/foundation/timer';
import { parse } from 'tldts';

export type OutboundRateLimits = {
  /** Most requests at a time. */
  maxConcurrent: number;
  maxConcurrentPerApp: number;
  maxConcurrentPerDestination: number;
  /** Time between the requests to a destination, on average. */
  destinationIntervalMs: number;
  /** Requests to a destination that can go at once after a time without any. */
  destinationBurst: number;
};

type Destination = {
  active: number;
  /** When its requests so far would have ended, with one per interval. */
  busyUntil: number;
};

export type OutboundAdmission =
  | { status: 'admitted'; /** Ends when the request does. */ slot: Disposable }
  | { status: 'busy'; retryAfterMs: number };

/** Wait for a slot, which can take as long as another request. */
const SLOT_RETRY_MS = 1000;

/**
 * Limits the requests of all apps together, so that a slow server only delays those that use it. It never waits: a
 * request over a limit has to come back later.
 */
export class OutboundLimiter {
  private active = 0;
  private readonly activeByApp = new Map<string, number>();
  private readonly destinations = new Map<string, Destination>();

  constructor(
    private readonly limits: OutboundRateLimits,
    private readonly dateProvider: DateProvider,
  ) {}

  /** Number of destinations and apps in memory. */
  public get size(): number {
    return this.destinations.size + this.activeByApp.size;
  }

  public tryAcquire(app: string, hostname: string): OutboundAdmission {
    const now = this.dateProvider.now();
    const { maxConcurrent, maxConcurrentPerApp, maxConcurrentPerDestination } = this.limits;
    const { destinationIntervalMs, destinationBurst } = this.limits;
    // Apps choose the hosts, so none stays in memory for longer than it affects its next request.
    for (const [key, { active, busyUntil }] of this.destinations) {
      if (active === 0 && busyUntil <= now) {
        this.destinations.delete(key);
      }
    }

    const key = getDestination(hostname);
    const destination = this.destinations.get(key) ?? { active: 0, busyUntil: now };
    const activeOfApp = this.activeByApp.get(app) ?? 0;
    if (
      this.active >= maxConcurrent ||
      activeOfApp >= maxConcurrentPerApp ||
      destination.active >= maxConcurrentPerDestination
    ) {
      return { status: 'busy', retryAfterMs: SLOT_RETRY_MS };
    }
    const busyUntil = Math.max(destination.busyUntil, now) + destinationIntervalMs;
    const excessMs = busyUntil - now - destinationIntervalMs * destinationBurst;
    if (excessMs > 0) {
      return { status: 'busy', retryAfterMs: excessMs };
    }

    this.active++;
    this.activeByApp.set(app, activeOfApp + 1);
    destination.active++;
    destination.busyUntil = busyUntil;
    this.destinations.set(key, destination);
    return { status: 'admitted', slot: { [Symbol.dispose]: () => this.release(app, destination) } };
  }

  private release(app: string, destination: Destination): void {
    this.active--;
    destination.active--;
    const activeOfApp = this.activeByApp.get(app)! - 1;
    if (activeOfApp === 0) {
      this.activeByApp.delete(app);
    } else {
      this.activeByApp.set(app, activeOfApp);
    }
  }
}

/**
 * Returns what shares the limits of a destination: the registrable domain of the name, since whoever has a domain can make
 * any number of names under it. It comes from the public suffix list, with its private part, so the customers of a hosting
 * provider in the list do not share theirs. A name that is a suffix itself, such as `github.io`, is a destination alone.
 */
function getDestination(hostname: string): string {
  // Without the validation, it finds the domain of names that are not valid for a host but that a DNS server can still
  // resolve. They would have limits of their own otherwise.
  const options = { allowPrivateDomains: true, extractHostname: false, validateHostname: false };
  const { domain, publicSuffix } = parse(hostname, options);
  return domain ?? publicSuffix ?? hostname;
}
