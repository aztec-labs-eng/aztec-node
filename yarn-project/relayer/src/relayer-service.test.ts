import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type PromiseWithResolvers, promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { RelayDeployment } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { RelayerState, RelayerVault } from '@aztec-labs/stdlib/interfaces/server';
import { Attributes, Metrics } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';

import {
  type RelayerComponent,
  type RelayerComponentHealth,
  RelayerService,
  type RelayerServiceDeps,
} from './relayer-service.js';

describe('RelayerService', () => {
  const settings = { payee: EthAddress.random(), publishers: [EthAddress.random()] };
  const vault: RelayerVault = { address: EthAddress.random(), source: 'default' };
  const deployment: RelayDeployment = {
    l1ChainId: 1,
    rollupVersion: 2,
    ledger: AztecAddress.fromNumberUnsafe(3),
    vault: vault.address,
  };

  /** What the components did, in order. */
  let events: string[];
  let dateProvider: ManualDateProvider;
  let service: RelayerService | undefined;

  beforeEach(() => {
    events = [];
    dateProvider = new ManualDateProvider();
  });

  afterEach(async () => {
    await service?.stop();
    service = undefined;
  });

  function* noBackoff() {
    while (true) {
      yield 0.01;
    }
  }

  const makeService = (overrides: Partial<RelayerServiceDeps> = {}) =>
    (service = new RelayerService({
      settings,
      vault,
      checkKeyStore: () => {},
      verifyDeployment: () => Promise.resolve(deployment),
      components: [],
      stores: new AsyncDisposableStack(),
      publishedProofCounter: { countPublished: () => {} },
      proofSpendLimit: {
        holdProofs: () => Promise.resolve({ problem: 'Not used' }),
        adoptProofs: () => Promise.resolve(),
      },
      collector: {
        getPendingCollection: () => ({ completion: 'unknown', isComplete: false, problems: [] }),
        collectPending: () => Promise.reject(new Error('Not running')),
      },
      dateProvider,
      retryBackoff: noBackoff(),
      stopTimeoutMs: 200,
      ...overrides,
    }));

  const makeComponent = (name: string, overrides: Partial<RelayerComponent> = {}): RelayerComponent => ({
    name,
    start: ({ ledger }) => {
      events.push(`start ${name} for ${ledger.toField().toNumber()}`);
      return Promise.resolve();
    },
    stop: () => {
      events.push(`stop ${name}`);
      return Promise.resolve();
    },
    ...overrides,
  });

  const waitForState = (service: RelayerService, state: RelayerState) =>
    retryFastUntil(async () => {
      const status = await service.getStatus();
      return status.state === state ? status : undefined;
    }, `relayer ${state}`);

  it('closes its stores after its components stop for good, and not before each new attempt', async () => {
    const stores = new AsyncDisposableStack();
    stores.defer(() => {
      events.push('close stores');
    });
    let isDown = true;
    const start = () => {
      events.push('start b');
      return isDown ? Promise.reject(new Error('down')) : Promise.resolve();
    };
    const service = makeService({ components: [makeComponent('a'), makeComponent('b', { start })], stores });
    service.start();
    await waitForState(service, 'retrying');
    isDown = false;
    await waitForState(service, 'running');
    expect(events).not.toContain('close stores');
    await service.stop();
    expect(events.slice(-3)).toEqual(['stop b', 'stop a', 'close stores']);
  });

  it('starts components in order once the deployment is verified, and stops them in reverse', async () => {
    const verification = promiseWithResolvers<RelayDeployment>();
    const service = makeService({
      verifyDeployment: () => verification.promise,
      components: [makeComponent('a'), makeComponent('b')],
    });
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'stopped' });

    service.start();
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'starting', deployment: undefined });
    expect(events).toEqual([]);

    verification.resolve(deployment);
    await expect(waitForState(service, 'running')).resolves.toMatchObject({ deployment });
    expect(events).toEqual(['start a for 3', 'start b for 3']);

    await service.stop();
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'stopped' });
    expect(events.slice(2)).toEqual(['stop b', 'stop a']);
  });

  it('ignores repeated starts and stops', async () => {
    const service = makeService({ components: [makeComponent('a')] });
    service.start();
    service.start();
    await waitForState(service, 'running');
    service.start();

    await Promise.all([service.stop(), service.stop()]);
    await service.stop();
    service.start();
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'stopped' });
    expect(events).toEqual(['start a for 3', 'stop a']);
  });

  it('stops without having started', async () => {
    const service = makeService({ components: [makeComponent('a')] });
    await service.stop();
    expect(events).toEqual([]);
  });

  it('stops while the deployment is being verified, and ignores what comes of it', async () => {
    const verification = promiseWithResolvers<RelayDeployment>();
    const service = makeService({ verifyDeployment: () => verification.promise, components: [makeComponent('a')] });
    service.start();
    await service.stop();

    verification.resolve(deployment);
    await verification.promise;
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'stopped', deployment: undefined });
    expect(events).toEqual([]);
  });

  it('stops while waiting to try again', async () => {
    function* longBackoff() {
      yield 3600;
    }
    const service = makeService({
      verifyDeployment: () => Promise.reject(new Error('L1 is down')),
      retryBackoff: longBackoff() as Generator<number>,
    });
    service.start();
    await waitForState(service, 'retrying');
    await service.stop();
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'stopped' });
  });

  it('keeps trying until the deployment is verified, and reports the last error', async () => {
    let attempts = 0;
    dateProvider.setTime(5000);
    const service = makeService({
      verifyDeployment: () =>
        ++attempts < 3 ? Promise.reject(new Error(`failure ${attempts}`)) : Promise.resolve(deployment),
    });
    service.start();
    const { lastError } = await waitForState(service, 'running');
    expect(lastError).toEqual({ message: 'failure 2', timestamp: 5000 });
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('no store at postgres://user:password@host'))],
    [
      'throws',
      () => {
        throw new Error('no store at postgres://user:password@host');
      },
    ],
  ])('stops every component and starts again if one %s on start', async (_, fail) => {
    let attempts = 0;
    const failing = makeComponent('b');
    const service = makeService({
      components: [
        makeComponent('a'),
        { ...failing, start: deployment => (++attempts === 1 ? fail() : failing.start(deployment)) },
        makeComponent('c'),
      ],
    });
    service.start();
    const { lastError } = await waitForState(service, 'running');
    expect(lastError!.message).toBe('Relayer component b failed to start: no store at [url]');
    expect(events).toEqual(['start a for 3', 'stop b', 'stop a', 'start a for 3', 'start b for 3', 'start c for 3']);
  });

  it('reports a component that fails after it started, without starting any again', async () => {
    const health: RelayerComponentHealth = { isWorking: true };
    const service = makeService({
      components: [makeComponent('a', { getHealth: () => health }), makeComponent('b')],
    });
    service.start();
    await waitForState(service, 'running');

    const lastError = { message: 'disk full', timestamp: 7000 };
    Object.assign(health, { isWorking: false, lastError });
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'retrying', lastError });

    health.isWorking = true;
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'running', lastError });
    expect(events).toEqual(['start a for 3', 'start b for 3']);

    health.isWorking = false;
    await service.stop();
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'stopped' });
  });

  it('reports why it does not work, even if a component that works had a later error', async () => {
    const lastError = { message: 'store full', timestamp: 1000 };
    const health = { isWorking: false, lastError };
    const later = { isWorking: true, lastError: { message: 'timeout', timestamp: 2000 } };
    const service = makeService({
      components: [makeComponent('a', { getHealth: () => health }), makeComponent('b', { getHealth: () => later })],
    });
    service.start();
    await expect(waitForState(service, 'retrying')).resolves.toMatchObject({ lastError });
    health.isWorking = true;
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'running', lastError: later.lastError });
  });

  it('does not start again if a component does not stop after an error', async () => {
    const service = makeService({
      components: [
        makeComponent('a', { stop: () => new Promise(() => {}) }),
        makeComponent('b', { start: () => Promise.reject(new Error('broken')) }),
      ],
    });
    service.start();
    const { lastError } = await waitForState(service, 'failed');
    expect(lastError!.message).toContain('broken');
    expect(events).toEqual(['start a for 3', 'stop b']);
  });

  it.each([
    ['hangs', () => new Promise<void>(() => {})],
    ['rejects', () => Promise.reject(new Error('broken'))],
    [
      'throws',
      () => {
        throw new Error('broken');
      },
    ],
  ])('stops the other components if one %s on stop', async (_, stop) => {
    const service = makeService({
      components: [makeComponent('a'), makeComponent('b', { stop }), makeComponent('c', { stop })],
    });
    service.start();
    await waitForState(service, 'running');
    await service.stop();
    expect(events.at(-1)).toEqual('stop a');
    await expect(service.getStatus()).resolves.toMatchObject({ state: 'stopped' });
  });

  describe('with a component that takes a while to stop', () => {
    const slow = makeComponent('slow', {
      stop: async () => {
        events.push('stopping slow');
        await sleep(20);
        events.push('stopped slow');
      },
    });
    const hang = () => new Promise<void>(() => {});

    it('waits for it even if another one hangs on stop', async () => {
      const service = makeService({ components: [slow, makeComponent('b', { stop: hang })] });
      service.start();
      await waitForState(service, 'running');
      await service.stop();
      expect(events.slice(-2)).toEqual(['stopping slow', 'stopped slow']);
    });

    it('waits for it even if another one hangs on start', async () => {
      const service = makeService({ components: [slow, makeComponent('b', { start: hang })] });
      service.start();
      await retryFastUntil(() => events.length > 0, 'component started');
      await service.stop();
      expect(events.slice(-3)).toEqual(['stop b', 'stopping slow', 'stopped slow']);
    });

    it('waits for it if the components were already stopping after an error', async () => {
      const failing = makeComponent('b', { start: () => Promise.reject(new Error('broken')), stop: hang });
      const service = makeService({ components: [slow, failing] });
      service.start();
      await waitForState(service, 'retrying');
      await service.stop();
      expect(events.slice(-2)).toEqual(['stopping slow', 'stopped slow']);
      await expect(service.getStatus()).resolves.toMatchObject({ state: 'stopped' });
    });
  });

  describe('with a component that is starting', () => {
    let starting: PromiseWithResolvers<void>;
    let service: RelayerService;

    beforeEach(async () => {
      starting = promiseWithResolvers<void>();
      const slow = makeComponent('a', {
        start: async () => {
          events.push('starting a');
          await starting.promise;
          events.push('started a');
        },
      });
      service = makeService({ components: [slow, makeComponent('b')] });
      service.start();
      await retryFastUntil(() => events.length > 0, 'component starting');
    });

    it('waits for it before stopping it', async () => {
      const stopped = service.stop();
      starting.resolve();
      await stopped;
      expect(events).toEqual(['starting a', 'started a', 'stop a']);
    });

    it.each([
      ['starts', () => starting.resolve()],
      ['fails', () => starting.reject(new Error('stopped'))],
    ])('stops it if it takes too long, whether it then %s', async (_, settle) => {
      await service.stop();
      expect(events).toEqual(['starting a', 'stop a']);

      settle();
      await starting.promise.catch(() => {});
      await expect(service.getStatus()).resolves.toMatchObject({ state: 'stopped' });
      expect(events).not.toContain('start b for 3');
    });
  });

  it('exports its state', async () => {
    const telemetry = new InMemoryMetrics();
    const service = makeService({ telemetry });
    const getCurrentStates = async () => {
      const points = (await telemetry.collect())[Metrics.RELAYER_STATE.name];
      return points.filter(({ value }) => value === 1).map(({ attributes }) => attributes[Attributes.STATUS]);
    };

    await expect(getCurrentStates()).resolves.toEqual(['stopped']);
    service.start();
    await waitForState(service, 'running');
    await expect(getCurrentStates()).resolves.toEqual(['running']);
    await telemetry.stop();
  });
});
