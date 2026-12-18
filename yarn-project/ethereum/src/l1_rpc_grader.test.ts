import { times } from '@aztec-labs/foundation/collection';
import { createLogger } from '@aztec-labs/foundation/log';
import { jest } from '@jest/globals';

import type { L1RpcGraderConfig } from './l1_reader.js';
import { L1RpcGrader } from './l1_rpc_grader.js';

const CHAIN_ID = 31337;

/** What a fake URL answers to the grader's probes: a block number, or an error. */
type Answer = bigint | 'error';

describe('L1RpcGrader', () => {
  const urls = ['https://a.example/key-a', 'https://b.example/key-b', 'https://c.example/key-c'];

  let answers: Answer[];
  let chainIds: number[];
  let orders: (readonly number[])[];

  const defaults: L1RpcGraderConfig = {
    l1RpcGraderIntervalMS: 4_000,
    l1RpcGraderFallbackIntervalMS: 120_000,
    l1RpcGraderProbeTimeoutMS: 1_000,
    l1RpcGraderMaxBlocksBehind: 2,
    l1RpcGraderThreshold: 3,
    l1RpcGraderWindow: 5,
    l1RpcGraderKeepDemoted: false,
  };

  /** Creates a grader over as many URLs as there are answers. */
  const makeGrader = (config: Partial<L1RpcGraderConfig> = {}) =>
    new L1RpcGrader(
      urls.slice(0, answers.length),
      {
        getBlockNumber: index => {
          const answer = answers[index];
          return answer === 'error' ? Promise.reject(new Error('unreachable')) : Promise.resolve(answer);
        },
        getChainId: index =>
          answers[index] === 'error' ? Promise.reject(new Error('unreachable')) : Promise.resolve(chainIds[index]),
      },
      {
        config: { ...defaults, ...config },
        chainId: CHAIN_ID,
        ethereumSlotDuration: 12,
        onOrderChange: order => orders.push(order),
      },
    );

  const probeTimes = async (grader: L1RpcGrader, times: number) => {
    for (let i = 0; i < times; i++) {
      await grader.probeAll();
    }
  };

  beforeEach(() => {
    answers = [100n, 100n, 100n];
    chainIds = [CHAIN_ID, CHAIN_ID, CHAIN_ID];
    orders = [];
  });

  it('keeps the configured order before any probe', () => {
    expect(makeGrader().getOrder()).toEqual([0, 1, 2]);
  });

  it('keeps the configured order while every URL is healthy', async () => {
    const grader = makeGrader();
    await probeTimes(grader, 5);
    expect(grader.getOrder()).toEqual([0, 1, 2]);
    expect(orders).toEqual([]);
  });

  it('demotes a lagging URL after enough lagging samples and restores it after enough good ones', async () => {
    const grader = makeGrader();
    answers = [90n, 100n, 99n];

    await probeTimes(grader, 2);
    expect(grader.getOrder()).toEqual([0, 1, 2]);

    await grader.probeAll();
    expect(grader.getOrder()).toEqual([1, 2]);

    answers = [100n, 100n, 100n];
    await probeTimes(grader, 2);
    expect(grader.getOrder()).toEqual([1, 2]);

    await grader.probeAll();
    expect(grader.getOrder()).toEqual([0, 1, 2]);
    expect(orders).toEqual([
      [1, 2],
      [0, 1, 2],
    ]);
  });

  it('does not count a URL within the allowed blocks behind as lagging', async () => {
    const grader = makeGrader();
    answers = [98n, 100n, 100n];
    await probeTimes(grader, 5);
    expect(grader.getOrder()).toEqual([0, 1, 2]);
  });

  it('demotes a URL whose probes fail', async () => {
    const grader = makeGrader();
    answers = [100n, 'error', 100n];

    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([0, 2]);

    answers = [100n, 100n, 100n];
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([0, 1, 2]);
  });

  it('demotes a URL whose probes time out', async () => {
    const grader = new L1RpcGrader(
      urls.slice(0, 2),
      {
        getBlockNumber: index => (index === 0 ? new Promise<bigint>(() => {}) : Promise.resolve(100n)),
        getChainId: () => Promise.resolve(CHAIN_ID),
      },
      {
        config: { ...defaults, l1RpcGraderProbeTimeoutMS: 10, l1RpcGraderThreshold: 1, l1RpcGraderWindow: 1 },
        chainId: CHAIN_ID,
        ethereumSlotDuration: 12,
      },
    );
    await grader.probeAll();
    expect(grader.getOrder()).toEqual([1]);
  });

  it('aborts the request of a probe that times out', async () => {
    const signals: AbortSignal[] = [];
    const grader = new L1RpcGrader(
      urls.slice(0, 2),
      {
        getBlockNumber: (index, signal) => {
          signals[index] = signal;
          return index === 0 ? new Promise<bigint>(() => {}) : Promise.resolve(100n);
        },
        getChainId: () => Promise.resolve(CHAIN_ID),
      },
      { config: { ...defaults, l1RpcGraderProbeTimeoutMS: 10 }, chainId: CHAIN_ID, ethereumSlotDuration: 12 },
    );
    await grader.probeAll();
    expect(signals[0].aborted).toBe(true);
  });

  it('keeps a lagging URL out when its probes fail before it catches up', async () => {
    const grader = makeGrader();
    answers = [90n, 100n, 100n];
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([1, 2]);

    answers = ['error', 100n, 100n];
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([1, 2]);

    // Answering again, but still behind: reachable, yet still lagging.
    answers = [90n, 100n, 100n];
    await probeTimes(grader, 4);
    expect(grader.getOrder()).toEqual([1, 2]);

    answers = [100n, 100n, 100n];
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([0, 1, 2]);
  });

  it('does not let failed probes count towards restoring a lagging URL', async () => {
    const grader = makeGrader();
    answers = [90n, 100n, 100n];
    await probeTimes(grader, 3);

    answers = [100n, 100n, 100n];
    await probeTimes(grader, 2);
    answers = ['error', 100n, 100n];
    await grader.probeAll();
    answers = [100n, 100n, 100n];
    await grader.probeAll();

    expect(grader.getOrder()).toEqual([1, 2]);
  });

  it('demotes a URL that alternates between good and lagging answers', async () => {
    const grader = makeGrader();
    for (let i = 0; i < 6; i++) {
      answers = [i % 2 === 0 ? 100n : 90n, 100n, 100n];
      await grader.probeAll();
    }
    expect(grader.getOrder()).toEqual([1, 2]);
  });

  it('never uses a URL on the wrong chain', async () => {
    chainIds = [CHAIN_ID, 1, CHAIN_ID];
    answers = [100n, 1_000n, 100n];
    const grader = makeGrader();

    await grader.probeAll();
    expect(grader.getOrder()).toEqual([0, 2]);

    chainIds = [CHAIN_ID, CHAIN_ID, CHAIN_ID];
    await probeTimes(grader, 5);
    expect(grader.getOrder()).toEqual([0, 2]);
  });

  it('never uses a URL on the wrong chain, even when every other URL is demoted', async () => {
    chainIds = [1, CHAIN_ID, CHAIN_ID];
    const grader = makeGrader();
    await grader.probeAll();
    expect(grader.getOrder()).toEqual([1, 2]);

    answers = [100n, 'error', 'error'];
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([1, 2]);
  });

  it('leaves no URL when every one of them is on the wrong chain', async () => {
    chainIds = [1, 1, 5];
    const grader = makeGrader();
    await grader.probeAll();
    expect(grader.getOrder()).toEqual([]);
  });

  it('does not restore a lagging URL when the URL ahead of it stops answering', async () => {
    answers = [90n, 100n];
    const grader = makeGrader();
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([1]);

    // With the URL ahead gone, the lagging URL is the highest answer, but it is still behind the chain's head.
    answers = [90n, 'error'];
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([0, 1]);

    answers = [90n, 101n];
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([1]);
  });

  it('does not let a URL on the wrong chain set the head', async () => {
    chainIds = [1, CHAIN_ID, CHAIN_ID];
    answers = [1_000n, 100n, 100n];
    const grader = makeGrader();
    await probeTimes(grader, 5);
    expect(grader.getOrder()).toEqual([1, 2]);
  });

  it('keeps demoted URLs after the healthy ones when asked to', async () => {
    const grader = makeGrader({ l1RpcGraderKeepDemoted: true });
    answers = [90n, 'error', 100n];
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([2, 0, 1]);
  });

  it('falls back to the configured order when every URL is demoted', async () => {
    const grader = makeGrader();
    answers = [90n, 100n, 100n];
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([1, 2]);

    answers = ['error', 'error', 'error'];
    await probeTimes(grader, 3);
    expect(grader.getOrder()).toEqual([0, 1, 2]);
  });

  it('keeps what it learnt from earlier probes when started', async () => {
    jest.useFakeTimers();
    try {
      const grader = makeGrader();
      answers = [90n, 100n, 100n];
      await probeTimes(grader, 3);

      grader.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(grader.getOrder()).toEqual([1, 2]);

      answers = [100n, 100n, 100n];
      await jest.advanceTimersByTimeAsync(defaults.l1RpcGraderIntervalMS * 3);
      expect(grader.getOrder()).toEqual([0, 1, 2]);
      await grader.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects a threshold larger than the window', () => {
    expect(() => makeGrader({ l1RpcGraderThreshold: 6, l1RpcGraderWindow: 5 })).toThrow(/threshold/);
  });

  describe('on its interval', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('probes right away and then on every interval until stopped', async () => {
      const grader = makeGrader();
      answers = [90n, 100n, 100n];
      grader.start();

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(defaults.l1RpcGraderIntervalMS * 2);
      expect(grader.getOrder()).toEqual([1, 2]);

      await grader.stop();
      answers = [100n, 100n, 100n];
      await jest.advanceTimersByTimeAsync(defaults.l1RpcGraderIntervalMS * 10);
      expect(grader.getOrder()).toEqual([1, 2]);
    });
  });

  describe('schedule', () => {
    /** What a URL answers at a given time in seconds: a block number, a failure, or no answer until the probe times out. */
    type Script = (t: number) => bigint | 'fail' | 'hang';

    /** The chain's head at time `t`, with a block every 12 seconds. */
    const chain = (t: number) => 100n + BigInt(Math.floor(t / 12));
    const ok: Script = chain;
    const lagging =
      (blocks: number): Script =>
      t =>
        chain(t) - BigInt(blocks);
    const failing: Script = () => 'fail';
    const hanging: Script = () => 'hang';
    const stuckAt =
      (height: bigint): Script =>
      () =>
        height;
    /** Answers as `before` until `start`, and as `after` from then on. */
    const from =
      (start: number, after: Script, before: Script = ok): Script =>
      t =>
        t >= start ? after(t) : before(t);
    /** Answers as `script` in the rounds that start at the given times, and as `otherwise` in the rest. */
    const onlyAt =
      (times: number[], script: Script, otherwise: Script = ok): Script =>
      t =>
        times.includes(t) ? script(t) : otherwise(t);

    let scripts: Script[];
    let calls: { index: number; method: 'eth_blockNumber' | 'eth_chainId'; t: number }[];
    let grader: L1RpcGrader | undefined;
    /** The changes in how often the grader probes the backups, as logged, with the time in seconds they were logged. */
    let scheduleLogs: { t: number; probing: unknown; reason?: unknown }[];

    const answer = <T>(
      index: number,
      method: 'eth_blockNumber' | 'eth_chainId',
      signal: AbortSignal,
      toValue: (height: bigint) => T,
    ) => {
      const t = Date.now() / 1000;
      calls.push({ index, method, t });
      const result = scripts[index](t);
      if (result === 'fail') {
        return Promise.reject(new Error('unreachable'));
      }
      if (result === 'hang') {
        return new Promise<T>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      return Promise.resolve(toValue(result));
    };

    /** Starts a grader over as many URLs as there are scripts, at time 0. */
    const startGrader = (config: Partial<L1RpcGraderConfig> = {}, ethereumSlotDuration = 12) => {
      const logger = createLogger('ethereum:l1-rpc-grader');
      jest.spyOn(logger, 'info').mockImplementation((_msg, data) => {
        const { probing, reason } = (data ?? {}) as { probing?: unknown; reason?: unknown };
        if (probing !== undefined) {
          scheduleLogs.push({ t: Date.now() / 1000, probing, ...(reason !== undefined && { reason }) });
        }
      });
      grader = new L1RpcGrader(
        urls.slice(0, scripts.length),
        {
          getBlockNumber: (index, signal) => answer(index, 'eth_blockNumber', signal, height => height),
          getChainId: (index, signal) => answer(index, 'eth_chainId', signal, () => chainIds[index]),
        },
        {
          config: { ...defaults, ...config },
          chainId: CHAIN_ID,
          ethereumSlotDuration,
          onOrderChange: order => orders.push(order),
          logger,
        },
      );
      grader.start();
      return grader;
    };

    /** Runs the grader until `t` seconds, including any round that starts then. */
    const runTo = (t: number) => jest.advanceTimersByTimeAsync(t * 1000 - Date.now());

    /** Times in seconds at which the URL was asked for its block number. */
    const probedAt = (index: number) =>
      calls.filter(call => call.index === index && call.method === 'eth_blockNumber').map(call => call.t);

    /** The URLs asked for their block number at time `t`. */
    const probedIn = (t: number) =>
      calls.filter(call => call.method === 'eth_blockNumber' && call.t === t).map(call => call.index);

    const every = (start: number, end: number, step = 4) =>
      times(Math.floor((end - start) / step) + 1, i => start + i * step);

    /** A offline from 4s, so B serves from 12s, after A's third failure. */
    const offlineA = () => [from(4, failing), ok, ok];

    beforeEach(() => {
      jest.useFakeTimers({ now: 0 });
      calls = [];
      scheduleLogs = [];
      scripts = [ok, ok, ok];
    });

    afterEach(async () => {
      // A round waiting on a hanging probe finishes only once the fake clock reaches the probe timeout.
      const stopped = grader?.stop();
      await jest.advanceTimersByTimeAsync(defaults.l1RpcGraderProbeTimeoutMS);
      await stopped;
      grader = undefined;
      jest.useRealTimers();
    });

    describe('while the first URL is healthy', () => {
      it('checks every URL at start, then the backups every fallback interval', async () => {
        startGrader();
        await runTo(3599);

        expect(probedAt(0)).toEqual(every(0, 3596));
        expect(probedAt(1)).toEqual(every(0, 3480, 120));
        expect(probedAt(2)).toEqual(every(0, 3480, 120));
        expect(calls.filter(call => call.method === 'eth_chainId').map(call => call.index)).toEqual([0, 1, 2]);
        expect(orders).toEqual([]);
      });

      it('checks the backup of two URLs every fallback interval', async () => {
        scripts = [ok, ok];
        startGrader();
        await runTo(599);

        expect(probedAt(0)).toEqual(every(0, 596));
        expect(probedAt(1)).toEqual([0, 120, 240, 360, 480]);
      });

      it('does not suspect a URL within the allowed blocks behind', async () => {
        scripts = [lagging(2), ok, ok];
        startGrader();
        await runTo(124);

        expect(probedAt(1)).toEqual([0, 120]);
        expect(orders).toEqual([]);
      });

      it('finds a URL that keeps up but stays behind at the next fallback check', async () => {
        // A sits at 98 for exactly two slots, which is not a stall, and then moves on three blocks behind the chain.
        scripts = [from(12, lagging(3), lagging(2)), ok, ok];
        startGrader();
        await runTo(116);
        expect(probedAt(1)).toEqual([0]);

        // The next comparison finds it three behind, and three bad samples in a row demote it.
        await runTo(124);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        await runTo(128);
        expect(grader!.getOrder()).toEqual([1, 2]);
        expect(probedAt(1)).toEqual([0, 120, 124, 128]);
      });
    });

    describe('when the first URL fails', () => {
      it('checks every URL in the same round, until three good rounds clear it', async () => {
        scripts = [onlyAt([4], failing), ok, ok];
        startGrader();
        await runTo(260);

        expect(probedIn(4)).toEqual([0, 1, 2]);
        expect(probedAt(1)).toEqual([0, 4, 8, 12, 16, 136, 256]);
        expect(probedAt(2)).toEqual([0, 4, 8, 12, 16, 136, 256]);
        expect(orders).toEqual([]);
      });

      it('counts the failure that widened a round once', async () => {
        scripts = [onlyAt([4, 12, 16], failing), ok, ok];
        startGrader();

        await runTo(12);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        await runTo(16);
        expect(grader!.getOrder()).toEqual([1, 2]);
        await runTo(20);
        expect(probedIn(20)).toEqual([0, 1]);
      });

      it('checks the failed URL and the one serving every round, and the rest every fallback interval', async () => {
        scripts = offlineA();
        startGrader();
        await runTo(400);

        expect(probedAt(0)).toEqual(every(0, 400));
        expect(probedAt(1)).toEqual(every(0, 400));
        expect(probedAt(2)).toEqual([0, 4, 8, 12, 132, 252, 372]);
        expect(orders).toEqual([[1, 2]]);
      });

      it('checks the rest as soon as the first URL times out', async () => {
        scripts = [from(4, hanging), ok, ok];
        startGrader();
        await runTo(140);

        expect(probedIn(4)).toEqual([0]);
        expect(probedIn(5)).toEqual([1, 2]);
        expect(probedAt(2)).toEqual([0, 5, 9, 14, 134]);
        expect(probedAt(1).slice(0, 6)).toEqual([0, 5, 9, 14, 19, 24]);
        expect(orders).toEqual([[1, 2]]);
      });

      it('demotes the first URL and hands over in a single round with a threshold of one', async () => {
        scripts = offlineA();
        startGrader({ l1RpcGraderThreshold: 1, l1RpcGraderWindow: 1 });
        await runTo(4);
        expect(grader!.getOrder()).toEqual([1, 2]);

        await runTo(8);
        expect(probedIn(8)).toEqual([0, 1]);
      });
    });

    describe('when the URL serving after a failover goes bad', () => {
      it('checks the last URL in the same round when it times out', async () => {
        scripts = [from(4, failing), from(40, hanging), ok];
        startGrader();
        await runTo(60);

        expect(probedIn(40)).toEqual([0, 1]);
        expect(probedIn(41)).toEqual([2]);
        expect(probedAt(2)).toEqual([0, 4, 8, 12, 41, 45, 50, 55, 60]);
        expect(probedAt(0).filter(t => t >= 40)).toEqual([40, 45, 50, 55, 60]);
        expect(grader!.getOrder()).toEqual([2]);
      });

      it('checks the last URL when it reports a lower block', async () => {
        scripts = [from(4, failing), onlyAt([40], stuckAt(102n)), ok];
        startGrader();
        await runTo(180);

        expect(probedAt(2)).toEqual([0, 4, 8, 12, 40, 44, 48, 52, 172]);
        expect(probedAt(0).filter(t => t >= 40 && t <= 52)).toEqual([40, 44, 48, 52]);
        expect(orders).toEqual([[1, 2]]);
      });

      it('checks the last URL once it has not moved for two slots, and demotes it once it lags', async () => {
        scripts = [from(4, failing), from(36, stuckAt(103n)), ok];
        startGrader();

        await runTo(56);
        expect(probedAt(2)).toEqual([0, 4, 8, 12]);
        await runTo(76);
        expect(probedAt(2)).toEqual([0, 4, 8, 12, 60, 64, 68, 72, 76]);
        expect(grader!.getOrder()).toEqual([1, 2]);
        await runTo(84);
        expect(grader!.getOrder()).toEqual([2]);
        expect(probedIn(84)).toEqual([0, 1, 2]);
      });

      it('checks the last URL when a recovering URL ahead shows it lags', async () => {
        scripts = [from(48, ok, from(4, failing)), from(48, lagging(3), lagging(2)), ok];
        startGrader();

        await runTo(44);
        expect(probedAt(2)).toEqual([0, 4, 8, 12]);
        await runTo(56);
        expect(probedIn(48)).toEqual([0, 1, 2]);
        expect(grader!.getOrder()).toEqual([0, 2]);
        await runTo(180);
        expect(probedAt(1).filter(t => t > 56)).toEqual([176]);
      });

      it('does not count time on the fallback schedule towards a stall', async () => {
        const plateau: Script = t => (t < 12 ? 100n : t < 24 ? 101n : 102n);
        scripts = [from(40, failing, plateau), stuckAt(100n), plateau];
        startGrader();

        await runTo(60);
        expect(grader!.getOrder()).toEqual([1, 2]);
        expect(probedAt(2)).toEqual([0, 40, 44, 48]);
        // B has reported 100 since it was first checked again at 40, so it is stalled two slots later.
        await runTo(64);
        expect(probedAt(2)).toEqual([0, 40, 44, 48, 64]);
      });
    });

    describe('when several URLs are demoted', () => {
      it('checks every URL each round while the last one serves', async () => {
        scripts = [from(4, failing), from(4, failing), ok];
        startGrader();
        await runTo(400);

        expect(grader!.getOrder()).toEqual([2]);
        for (const index of [0, 1, 2]) {
          expect(probedAt(index)).toEqual(every(0, 400));
        }
      });

      it('checks every URL each round while all are demoted, until one recovers', async () => {
        scripts = [from(4, failing), from(40, ok, from(4, failing)), from(4, failing)];
        startGrader();

        await runTo(44);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        expect(probedAt(2)).toEqual(every(0, 44));
        await runTo(52);
        expect(grader!.getOrder()).toEqual([1]);
        expect(probedIn(52)).toEqual([0, 1]);
        await runTo(172);
        expect(probedAt(2).filter(t => t > 48)).toEqual([168]);
      });

      it('keeps the demoted URLs after the recovered one when asked to', async () => {
        scripts = [from(4, failing), from(40, ok, from(4, failing)), from(4, failing)];
        startGrader({ l1RpcGraderKeepDemoted: true });
        await runTo(52);

        expect(grader!.getOrder()).toEqual([1, 0, 2]);
        expect(probedIn(52)).toEqual([0, 1]);
      });

      it('checks every URL while the last one is the only one recovered', async () => {
        scripts = [from(4, failing), from(4, failing), from(40, ok, from(4, failing))];
        startGrader();
        await runTo(56);

        expect(grader!.getOrder()).toEqual([2]);
        expect(probedIn(52)).toEqual([0, 1, 2]);
        expect(probedIn(56)).toEqual([0, 1, 2]);
      });
    });

    describe('as URLs recover', () => {
      it('narrows the checks as the second and then the first URL recover', async () => {
        scripts = [from(60, ok, from(4, failing)), from(40, ok, from(4, failing)), ok];
        startGrader();

        await runTo(52);
        expect(grader!.getOrder()).toEqual([1, 2]);
        expect(probedIn(52)).toEqual([0, 1]);
        await runTo(72);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        expect(probedIn(72)).toEqual([0]);
        await runTo(172);
        expect(probedAt(2).filter(t => t > 48)).toEqual([168]);
      });

      it('confirms a demoted backup that answers again at a fallback check', async () => {
        scripts = [from(40, ok, from(4, failing)), from(200, ok, from(4, failing)), ok];
        startGrader();

        await runTo(52);
        expect(grader!.getOrder()).toEqual([0, 2]);
        expect(probedIn(52)).toEqual([0]);
        await runTo(172);
        expect(probedIn(172)).toEqual([0]);
        await runTo(420);
        expect(probedAt(1).filter(t => t > 48)).toEqual([168, 288, 292, 296, 416]);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
      });

      it('narrows the checks at once when both URLs recover together', async () => {
        scripts = [from(40, ok, from(4, failing)), from(40, ok, from(4, failing)), ok];
        startGrader();
        await runTo(172);

        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        expect(probedIn(52)).toEqual([0]);
        expect(probedAt(1).filter(t => t > 48)).toEqual([168]);
      });

      it('keeps the fallback deadline when the first URL recovers while another serves', async () => {
        scripts = [from(40, ok, from(4, failing)), ok, ok];
        startGrader();
        await runTo(136);

        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        expect(probedIn(52)).toEqual([0]);
        expect(probedAt(2)).toEqual([0, 4, 8, 12, 132]);
      });

      it('restarts the recovery when the URL lags again', async () => {
        scripts = [from(52, ok, from(48, lagging(3), from(40, ok, from(4, failing)))), ok, ok];
        startGrader();

        await runTo(56);
        expect(grader!.getOrder()).toEqual([1, 2]);
        await runTo(60);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        expect(probedAt(2)).toEqual([0, 4, 8, 12]);
      });

      it('restarts the recovery when the URL times out again', async () => {
        scripts = [from(49, ok, from(48, hanging, from(40, ok, from(4, failing)))), ok, ok];
        startGrader();

        await runTo(60);
        expect(grader!.getOrder()).toEqual([1, 2]);
        await runTo(61);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        expect(probedAt(0).filter(t => t >= 48)).toEqual([48, 53, 57, 61]);
      });
    });

    describe('when the head stops moving', () => {
      it('demotes a frozen first URL once it lags', async () => {
        scripts = [stuckAt(100n), ok, ok];
        startGrader();

        await runTo(20);
        expect(probedAt(1)).toEqual([0]);
        await runTo(40);
        expect(probedAt(1)).toEqual([0, 24, 28, 32, 36, 40]);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        await runTo(44);
        expect(grader!.getOrder()).toEqual([1, 2]);
        await runTo(168);
        expect(probedIn(48)).toEqual([0, 1]);
        expect(probedAt(2).filter(t => t > 44)).toEqual([164]);
      });

      it('returns to the fallback schedule once every URL moves again', async () => {
        const missedSlots: Script = t => (t < 36 ? 100n : 101n + BigInt(Math.floor((t - 36) / 12)));
        scripts = [missedSlots, missedSlots, missedSlots];
        startGrader();
        await runTo(168);

        expect(probedAt(1)).toEqual([0, 24, 28, 32, 36, 40, 44, 164]);
        expect(orders).toEqual([]);
      });

      it('does not suspect a head that moves again within two slots', async () => {
        const missedSlot: Script = t => (t < 24 ? 100n : 101n + BigInt(Math.floor((t - 24) / 12)));
        scripts = [missedSlot, missedSlot, missedSlot];
        startGrader();
        await runTo(124);

        expect(probedAt(1)).toEqual([0, 120]);
      });

      it('uses the configured slot duration', async () => {
        const fastChain: Script = t => 100n + BigInt(Math.floor(t / 5));
        scripts = [stuckAt(100n), fastChain, fastChain];
        startGrader({}, 5);
        await runTo(12);

        expect(probedAt(1)).toEqual([0, 12]);
      });

      it('demotes a URL that alternates between good and lagging answers', async () => {
        scripts = [t => (t % 8 === 0 ? chain(t) : chain(t) - 3n), ok, ok];
        startGrader();

        await runTo(16);
        expect(probedAt(1)).toEqual([0, 4, 8, 12, 16]);
        await runTo(24);
        expect(grader!.getOrder()).toEqual([1, 2]);
        expect(probedIn(24)).toEqual([0, 1]);
      });
    });

    describe('when suspicion clears without a demotion', () => {
      it('restarts the fallback interval from the last full check', async () => {
        scripts = [onlyAt([120], lagging(3)), ok, ok];
        startGrader();
        await runTo(256);

        expect(probedAt(1)).toEqual([0, 120, 124, 128, 132, 252]);
        expect(orders).toEqual([]);
      });
    });

    describe('when a backup after the serving URL goes bad', () => {
      it('confirms its demotion and then checks it only every fallback interval', async () => {
        scripts = [ok, ok, from(100, failing)];
        startGrader();
        await runTo(500);

        expect(probedAt(2)).toEqual([0, 120, 124, 128, 248, 368, 488]);
        expect(probedAt(1)).toEqual([0, 120, 124, 128, 248, 368, 488]);
        expect(orders).toEqual([[0, 1]]);
      });

      it('confirms its recovery', async () => {
        scripts = [ok, ok, from(200, ok, from(100, failing))];
        startGrader();
        await runTo(380);

        expect(probedAt(2)).toEqual([0, 120, 124, 128, 248, 252, 256, 376]);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
      });

      it('stops confirming a recovery that fails again', async () => {
        scripts = [ok, ok, from(200, onlyAt([252], lagging(3)), from(100, failing))];
        startGrader();

        await runTo(368);
        expect(probedAt(2)).toEqual([0, 120, 124, 128, 248, 252]);
        expect(grader!.getOrder()).toEqual([0, 1]);
        await runTo(380);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        expect(probedAt(2)).toEqual([0, 120, 124, 128, 248, 252, 372, 376, 380]);
      });

      it('checks a backup that failed once for a whole window', async () => {
        scripts = [ok, ok, onlyAt([120], failing)];
        startGrader();
        await runTo(260);

        expect(probedAt(2)).toEqual([0, 120, 124, 128, 132, 136, 256]);
        expect(orders).toEqual([]);
      });

      it('does not extend the window for a backup that goes bad during it', async () => {
        scripts = [ok, onlyAt([124, 136], failing), onlyAt([120, 124, 128], failing)];
        startGrader();
        await runTo(136);
        expect(grader!.getOrder()).toEqual([0, 1]);

        // C answers well at 132 and 136, so the next fallback check restores it without another window.
        await runTo(260);
        expect(probedAt(1)).toEqual([0, 120, 124, 128, 132, 136, 256]);
        expect(grader!.getOrder()).toEqual([0, 1, 2]);
      });

      it('cancels the window when the serving URL changes', async () => {
        scripts = [from(132, ok, from(4, failing)), ok, onlyAt([132], failing)];
        startGrader();
        await runTo(264);

        expect(grader!.getOrder()).toEqual([0, 1, 2]);
        expect(probedAt(2)).toEqual([0, 4, 8, 12, 132, 136, 140, 260]);
      });

      it('runs a window that started while the first URL was suspect to its end', async () => {
        scripts = [onlyAt([4], failing), ok, onlyAt([8], failing)];
        startGrader();
        await runTo(148);

        expect(probedAt(1)).toEqual([0, 4, 8, 12, 16, 20, 24, 144]);
      });

      it('opens no window when a single bad sample demotes the backup', async () => {
        scripts = [ok, ok, from(100, failing)];
        startGrader({ l1RpcGraderThreshold: 1, l1RpcGraderWindow: 1 });
        await runTo(124);

        expect(grader!.getOrder()).toEqual([0, 1]);
        expect(probedIn(124)).toEqual([0]);
      });
    });

    describe('with URLs on the wrong chain', () => {
      it('never probes a URL on the wrong chain', async () => {
        chainIds = [1, CHAIN_ID, CHAIN_ID];
        startGrader();
        await runTo(124);

        expect(probedAt(0)).toEqual([]);
        expect(probedIn(4)).toEqual([1]);
        expect(probedAt(2)).toEqual([0, 120]);
      });

      it('does not probe a URL on the wrong chain when every other URL is demoted', async () => {
        chainIds = [CHAIN_ID, CHAIN_ID, 1];
        scripts = [from(4, failing), from(4, failing), ok];
        startGrader();
        await runTo(40);

        expect(probedAt(2)).toEqual([]);
        expect(probedIn(40)).toEqual([0, 1]);
        expect(grader!.getOrder()).toEqual([0, 1]);
      });

      it('probes nothing when every URL is on the wrong chain', async () => {
        chainIds = [1, 1, 5];
        startGrader();
        await runTo(3600);

        expect(probedAt(0).length + probedAt(1).length + probedAt(2).length).toBe(0);
        expect(calls.filter(call => call.method === 'eth_chainId')).toHaveLength(3);
        expect(grader!.getOrder()).toEqual([]);
      });

      it('returns to the sparse schedule when the suspect first URL answers from the wrong chain', async () => {
        chainIds = [1, CHAIN_ID, CHAIN_ID];
        scripts = [onlyAt([0], failing), ok, ok];
        startGrader();
        await runTo(130);

        expect(grader!.getOrder()).toEqual([1, 2]);
        expect(probedAt(2)).toEqual([0, 4, 124]);
      });

      it('finds a backup on the wrong chain once it answers', async () => {
        chainIds = [CHAIN_ID, CHAIN_ID, 1];
        scripts = [ok, ok, from(12, ok, failing)];
        startGrader();
        await runTo(372);

        expect(grader!.getOrder()).toEqual([0, 1]);
        expect(calls.filter(call => call.index === 2).map(call => call.t)).toEqual([0, 4, 8, 128]);
      });
    });

    describe('logs', () => {
      it('logs the return to the fallback interval only once a confirmation window started while suspect ends', async () => {
        scripts = [onlyAt([4], failing), ok, onlyAt([8], failing)];
        startGrader();
        await runTo(148);

        expect(scheduleLogs).toEqual([
          { t: 4, probing: 'every-round', reason: 'suspect' },
          { t: 16, probing: 'every-round', reason: 'confirming' },
          { t: 24, probing: 'fallback-interval' },
        ]);
      });

      it('logs checking every URL while every URL is demoted, and the return once one recovers', async () => {
        scripts = times(3, () => from(40, ok, from(4, failing)));
        startGrader();
        await runTo(60);

        expect(scheduleLogs).toEqual([
          { t: 4, probing: 'every-round', reason: 'suspect' },
          { t: 12, probing: 'every-round', reason: 'all-demoted' },
          { t: 48, probing: 'fallback-interval' },
        ]);
      });

      it('does not log a return to the fallback interval when the last usable URL is on the wrong chain', async () => {
        chainIds = [1, 1];
        scripts = [ok, onlyAt([0], failing)];
        startGrader();
        await runTo(130);

        expect(grader!.getOrder()).toEqual([]);
        expect(scheduleLogs).toEqual([{ t: 0, probing: 'every-round', reason: 'suspect' }]);
      });
    });

    describe('timing and configuration', () => {
      it('checks every URL when started again, keeping what it learnt', async () => {
        scripts = offlineA();
        const grader = startGrader();
        await runTo(28);
        await grader.stop();
        await runTo(130);
        expect(calls.filter(call => call.t > 28)).toEqual([]);

        grader.start();
        await runTo(254);
        expect(probedIn(130)).toEqual([0, 1, 2]);
        expect(probedIn(134)).toEqual([0, 1]);
        expect(probedAt(2).filter(t => t > 28)).toEqual([130, 250]);
        expect(grader.getOrder()).toEqual([1, 2]);
      });

      it('checks the backups at the first round after the fallback interval', async () => {
        startGrader({ l1RpcGraderFallbackIntervalMS: 10_000 });
        await runTo(38);

        expect(probedAt(1)).toEqual([0, 12, 24, 36]);
      });

      it.each([4_000, 1_000])('checks every URL each round with a fallback interval of %ims', async interval => {
        startGrader({ l1RpcGraderFallbackIntervalMS: interval });
        await runTo(40);

        for (const index of [0, 1, 2]) {
          expect(probedAt(index)).toEqual(every(0, 40));
        }
      });

      it.each([0, -1, 1.5, NaN, Infinity])('rejects a fallback interval of %d', interval => {
        expect(() => makeGrader({ l1RpcGraderFallbackIntervalMS: interval })).toThrow(/interval/i);
      });
    });
  });
});
