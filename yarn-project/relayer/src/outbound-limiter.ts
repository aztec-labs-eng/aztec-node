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

/** How a request that nobody waits for gives its place to one that somebody does. */
export type Preemption = {
  /** Whether it still can. */
  canPreempt: () => boolean;
  /** Stops the request, whose place is no longer its own. */
  preempt: () => void;
};

type Place = { app: string; destination: Destination; preemption?: Preemption };

type AdmissionPlan =
  | { status: 'busy'; retryAfterMs: number }
  | {
      status: 'admitted';
      /** The key of the destination, which may not be in memory yet. */
      key: string;
      destination: Destination;
      /** When the requests to the destination would have ended, with this one. */
      busyUntil: number;
      /** Requests that lose their places. */
      preempted: Place[];
    };

/** Wait for a slot, which can take as long as another request. */
export const SLOT_RETRY_MS = 1000;

/**
 * Limits the requests of all apps together, so that a slow server only delays those that use it. It never waits: a
 * request over a limit has to come back later.
 */
export class OutboundLimiter {
  private active = 0;
  private readonly activeByApp = new Map<string, number>();
  private readonly destinations = new Map<string, Destination>();
  private readonly places = new Set<Place>();

  constructor(
    private readonly limits: OutboundRateLimits,
    private readonly dateProvider: DateProvider,
  ) {}

  /** Number of destinations and apps in memory. */
  public get size(): number {
    return this.destinations.size + this.activeByApp.size;
  }

  /**
   * Admits a request, or says when to come back.
   * @param preemption - If it is set, the request never takes the place of another, only uses half of the burst of its
   * destination, and loses its place as soon as a request without this needs it.
   */
  public tryAcquire(app: string, hostname: string, preemption?: Preemption): OutboundAdmission {
    const plan = this.plan(app, hostname, preemption);
    if (plan.status === 'busy') {
      return plan;
    }
    const { key, destination, busyUntil, preempted } = plan;
    for (const place of preempted) {
      this.release(place);
      place.preemption?.preempt();
    }
    const place = { app, destination, preemption };
    this.places.add(place);
    this.active++;
    this.activeByApp.set(app, (this.activeByApp.get(app) ?? 0) + 1);
    destination.active++;
    destination.busyUntil = busyUntil;
    this.destinations.set(key, destination);
    return { status: 'admitted', slot: { [Symbol.dispose]: () => this.release(place) } };
  }

  /** Returns how long to wait if {@link tryAcquire} would not admit a request now, or undefined if it would. */
  public getRetryDelay(app: string, hostname: string, preemption?: Preemption): number | undefined {
    const plan = this.plan(app, hostname, preemption);
    return plan.status === 'busy' ? plan.retryAfterMs : undefined;
  }

  /** Decides what to do with a request, without doing it. */
  private plan(app: string, hostname: string, preemption: Preemption | undefined): AdmissionPlan {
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
    // The one with all of them goes last, since a place in any other is also in it.
    const fullGroups: ((place: Place) => boolean)[] = [
      ...((this.activeByApp.get(app) ?? 0) >= maxConcurrentPerApp ? [(place: Place) => place.app === app] : []),
      ...(destination.active >= maxConcurrentPerDestination
        ? [(place: Place) => place.destination === destination]
        : []),
      ...(this.active >= maxConcurrent ? [() => true] : []),
    ];
    const preempted = fullGroups.length === 0 ? [] : preemption ? undefined : this.findPreemptible(fullGroups);
    if (!preempted) {
      return { status: 'busy', retryAfterMs: SLOT_RETRY_MS };
    }
    const busyUntil = Math.max(destination.busyUntil, now) + destinationIntervalMs;
    const burst = preemption ? Math.ceil(destinationBurst / 2) : destinationBurst;
    const excessMs = busyUntil - now - destinationIntervalMs * burst;
    if (excessMs > 0) {
      return { status: 'busy', retryAfterMs: excessMs };
    }
    return { status: 'admitted', key, destination, busyUntil, preempted };
  }

  /** Returns requests that leave a place in each of the groups that are full, or undefined if there are not enough. */
  private findPreemptible(fullGroups: ((place: Place) => boolean)[]): Place[] | undefined {
    const found: Place[] = [];
    for (const isInGroup of fullGroups) {
      if (found.some(isInGroup)) {
        continue;
      }
      const place = [...this.places].findLast(place => isInGroup(place) && place.preemption?.canPreempt());
      if (!place) {
        return undefined;
      }
      found.push(place);
    }
    return found;
  }

  private release(place: Place): void {
    if (!this.places.delete(place)) {
      return;
    }
    const { app, destination } = place;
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
