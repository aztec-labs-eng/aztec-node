import { times } from '@aztec-labs/foundation/collection';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';

import { type OutboundAdmission, OutboundLimiter, type OutboundRateLimits } from './outbound-limiter.js';

describe('OutboundLimiter', () => {
  const unlimited: OutboundRateLimits = {
    maxConcurrent: 1000,
    maxConcurrentPerApp: 1000,
    maxConcurrentPerDestination: 1000,
    destinationIntervalMs: 1,
    destinationBurst: 1000,
  };

  let dateProvider: ManualDateProvider;

  beforeEach(() => {
    dateProvider = new ManualDateProvider();
  });

  const makeLimiter = (limits: Partial<OutboundRateLimits>) =>
    new OutboundLimiter({ ...unlimited, ...limits }, dateProvider);

  const release = (admission: OutboundAdmission) => {
    if (admission.status === 'admitted') {
      admission.slot[Symbol.dispose]();
    }
  };

  it('limits the requests at a time of an app, whatever their destinations', () => {
    const limiter = makeLimiter({ maxConcurrentPerApp: 2 });
    const [first] = times(2, i => limiter.tryAcquire('app', `host${i}.test`));
    expect(limiter.tryAcquire('app', 'other.test').status).toBe('busy');
    expect(limiter.tryAcquire('another', 'other.test').status).toBe('admitted');
    release(first);
    expect(limiter.tryAcquire('app', 'other.test').status).toBe('admitted');
  });

  it('limits the requests at a time to a destination, whatever their apps', () => {
    const limiter = makeLimiter({ maxConcurrentPerDestination: 2 });
    const [first] = times(2, i => limiter.tryAcquire(`app${i}`, 'slow.test'));
    expect(limiter.tryAcquire('app', 'slow.test').status).toBe('busy');
    expect(limiter.tryAcquire('app', 'healthy.test').status).toBe('admitted');
    release(first);
    expect(limiter.tryAcquire('app', 'slow.test').status).toBe('admitted');
  });

  it('limits all the requests at a time', () => {
    const limiter = makeLimiter({ maxConcurrent: 2 });
    const [first] = times(2, i => limiter.tryAcquire(`app${i}`, `host${i}.test`));
    expect(limiter.tryAcquire('app', 'other.test').status).toBe('busy');
    release(first);
    expect(limiter.tryAcquire('app', 'other.test').status).toBe('admitted');
  });

  it.each([
    ['subdomains', 'a.evil.test', 'b.c.evil.test'],
    ['a domain and its subdomains', 'evil.test', 'a.evil.test'],
    ['a name with a dot at the end', 'evil.test', 'evil.test.'],
    ['names under a domain of a country', 'a.example.co.uk', 'b.example.co.uk'],
    ['names of a customer of a hosting provider', 'a.alice.github.io', 'alice.github.io'],
    ['names in another alphabet', 'a.例子.公司.cn', 'b.例子.公司.cn'],
    ['names with characters that are not of a host name', 'a_1.evil.test', '-b!.evil.test'],
    ['names with labels that are too long', `${'a'.repeat(64)}.evil.test`, `${'b'.repeat(64)}.evil.test`],
    ['a suffix and itself', 'github.io', 'github.io'],
    ['a suffix with more dots around it', 'github.io', '.github.io..'],
    ['a name without dots and itself', 'intranet', 'intranet'],
  ])('takes %s for the same destination', (_, first, second) => {
    const limiter = makeLimiter({ maxConcurrentPerDestination: 1 });
    limiter.tryAcquire('app', getHostname(first));
    expect(limiter.tryAcquire('app', getHostname(second)).status).toBe('busy');
  });

  it.each([
    ['domains of a country', 'a.example.co.uk', 'a.another.co.uk'],
    ['customers of a hosting provider', 'alice.github.io', 'bob.github.io'],
    ['domains in another alphabet', 'a.例子.公司.cn', 'a.例え.公司.cn'],
    ['a suffix and the names under it', 'github.io', 'alice.github.io'],
  ])('takes %s for different destinations', (_, first, second) => {
    const limiter = makeLimiter({ maxConcurrentPerDestination: 1 });
    limiter.tryAcquire('app', getHostname(first));
    expect(limiter.tryAcquire('app', getHostname(second)).status).toBe('admitted');
  });

  /** Returns a name as the client gets it from a URL. */
  const getHostname = (name: string) => new URL(`https://${name}`).hostname;

  it('limits the rate of a destination after a burst, and says when to come back', () => {
    const limiter = makeLimiter({ destinationIntervalMs: 500, destinationBurst: 3 });
    const send = (hostname: string) => {
      const admission = limiter.tryAcquire('app', hostname);
      release(admission);
      return admission.status === 'busy' ? admission.retryAfterMs : 0;
    };
    expect(times(3, () => send('busy.test'))).toEqual([0, 0, 0]);
    const retryAfterMs = send('busy.test');
    expect(retryAfterMs).toBeGreaterThan(0);
    expect(send('other.test')).toBe(0);

    dateProvider.advanceTimeMs(retryAfterMs - 1);
    expect(send('busy.test')).toBeGreaterThan(0);
    dateProvider.advanceTimeMs(1);
    expect(send('busy.test')).toBe(0);
    expect(send('busy.test')).toBeGreaterThan(0);
  });

  describe('with requests that nobody waits for', () => {
    let preempted: string[];

    beforeEach(() => {
      preempted = [];
    });

    const acquireEarly = (limiter: OutboundLimiter, name: string, app = name, canPreempt = () => true) =>
      limiter.tryAcquire(app, `${name}.test`, { canPreempt, preempt: () => preempted.push(name) });

    it('gives the place of the last one to another request, in each limit that is full', () => {
      const limiter = makeLimiter({ maxConcurrent: 3, maxConcurrentPerApp: 1, maxConcurrentPerDestination: 1 });
      const admissions = ['a', 'b', 'c'].map(name => acquireEarly(limiter, name));
      expect(limiter.tryAcquire('a', 'b.test').status).toBe('admitted');
      expect(preempted).toEqual(['a', 'b']);
      expect(limiter.tryAcquire('d', 'd.test').status).toBe('admitted');
      expect(limiter.tryAcquire('e', 'e.test').status).toBe('admitted');
      expect(preempted).toEqual(['a', 'b', 'c']);
      // They end later than their places, which others have by now.
      admissions.forEach(release);
      expect(limiter.tryAcquire('f', 'f.test').status).toBe('busy');
    });

    it('stops none of them if that is not enough', () => {
      const limiter = makeLimiter({ maxConcurrentPerApp: 1, maxConcurrentPerDestination: 1 });
      acquireEarly(limiter, 'early', 'app');
      limiter.tryAcquire('another', 'full.test');
      expect(limiter.tryAcquire('app', 'full.test').status).toBe('busy');
      const slow = makeLimiter({ maxConcurrent: 1, destinationIntervalMs: 500, destinationBurst: 1 });
      release(slow.tryAcquire('app', 'busy.test'));
      acquireEarly(slow, 'early');
      expect(slow.tryAcquire('app', 'busy.test').status).toBe('busy');
      expect(preempted).toEqual([]);
    });

    it('does not take the place of one that is needed by now, nor gives one the place of another', () => {
      const limiter = makeLimiter({ maxConcurrent: 1 });
      let isNeeded = false;
      acquireEarly(limiter, 'first', 'first', () => !isNeeded);
      expect(acquireEarly(limiter, 'second').status).toBe('busy');
      isNeeded = true;
      expect(limiter.tryAcquire('app', 'host.test').status).toBe('busy');
      expect(preempted).toEqual([]);
    });

    it('leaves half of the burst of a destination to the others', () => {
      const limiter = makeLimiter({ destinationIntervalMs: 500, destinationBurst: 4 });
      const getStatuses = (count: number, acquire: () => OutboundAdmission) => times(count, () => acquire().status);
      expect(getStatuses(3, () => acquireEarly(limiter, 'a'))).toEqual(['admitted', 'admitted', 'busy']);
      expect(getStatuses(3, () => limiter.tryAcquire('a', 'a.test'))).toEqual(['admitted', 'admitted', 'busy']);
    });
  });

  it('forgets the destinations and apps that no longer count', () => {
    const limiter = makeLimiter({ destinationIntervalMs: 1000 });
    for (let i = 0; i < 100; i++) {
      release(limiter.tryAcquire(`app${i}`, `host${i}.test`));
      dateProvider.advanceTimeMs(1000);
    }
    expect(limiter.size).toBeLessThanOrEqual(1);
  });
});
