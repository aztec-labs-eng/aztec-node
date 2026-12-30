import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { buildProofRequest } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';

import type { LiveJournal } from './journal.js';
import type { LiveRun } from './run.js';
import type { LiveSession } from './session.js';

const sent: string[] = [];
const included = new Set<string>();
const runs: LiveRun[] = [];
let writing = false;
let stopAt: string | undefined;
const journal = mock<LiveJournal>({ runs });
journal.getL2Operation.mockImplementation(id =>
  included.has(id)
    ? {
        chain: 'l2',
        attempts: [],
        content: id,
        included: { hash: '0x01', blockNumber: 1n, isFinal: false },
      }
    : undefined,
);
const session = mock<LiveSession>({ journal });

jest.unstable_mockModule('./requests.js', () => ({
  depositForSweep: jest.fn(),
  getRequestOperation: (run: LiveRun) => run.id,
  createRun: (_: LiveSession, options: unknown, member: LiveRun) => {
    runs.push(member);
    return member;
  },
  sendRequest: async (_: LiveSession, run: LiveRun) => {
    expect(writing).toBe(false);
    writing = true;
    await Promise.resolve();
    writing = false;
    if (run.id === stopAt) {
      throw new Error('interrupted');
    }
    included.add(run.id);
    sent.push(run.id);
    return { txHash: run.id, blockNumber: 1 };
  },
}));

let reads = 0;
let peakReads = 0;
jest.unstable_mockModule('./facts.js', () => ({
  readRunFacts: async () => {
    reads++;
    peakReads = Math.max(peakReads, reads);
    await Promise.resolve();
    reads--;
    return { timestamp: 150n, executions: [], settlement: { payee: '0x0', latencyTip: {} } };
  },
}));
const { followRuns } = await import('./follow.js');
const { planWave, submitWave } = await import('./wave.js');

const options = {
  name: 'first',
  cases: ['vanilla', 'http', 'sweep'],
  operators: {},
  sendUntil: '2099-01-01T00:00:00Z',
};
const log = () => {};

describe('live waves', () => {
  beforeEach(() => {
    runs.length = sent.length = 0;
    included.clear();
    stopAt = undefined;
  });

  it('resumes the same saved requests after an interruption, without resubmitting included members', async () => {
    const plan = planWave(options);
    stopAt = 'wave.first.2';
    await expect(submitWave(session, plan, log)).rejects.toThrow('interrupted');
    expect(runs).toHaveLength(2);
    expect(sent).toEqual(['wave.first.1']);
    const changed = planWave({ ...options, cases: ['vanilla', 'resolver', 'sweep'] });
    await expect(submitWave(session, changed, log)).rejects.toThrow('Wave changed');
    stopAt = undefined;
    await submitWave(session, plan, log);
    expect(await submitWave(session, plan, log)).toEqual(runs);
    expect(runs).toHaveLength(3);
    expect(sent).toEqual(plan.members.map(member => member.id));
  });

  it('polls members together and saves each result serially', async () => {
    const makeRun = (id: number) => {
      const app = AztecAddress.fromBigIntUnsafe(1n);
      const deployment = { l1ChainId: 31337, rollupVersion: 5, ledger: app, vault: EthAddress.fromNumber(2) };
      const { core } = buildProofRequest(
        { deployment, app, salt: new Fr(id), anchorTimestamp: 100n },
        { latencyTip: 5n, latencyDeadline: 200n },
      );
      return { id: String(id), core, action: { type: 'proof' } } as LiveRun;
    };
    const order: string[] = [];
    await followRuns(
      { polling: { timeoutS: 2, pollingIntervalS: 0.01 } } as LiveSession,
      [makeRun(1), makeRun(2)],
      2,
      run => order.push('read ' + run.id),
      async run => {
        order.push('start ' + run.id);
        await Promise.resolve();
        order.push('saved ' + run.id);
      },
    );
    expect(peakReads).toBe(2);
    expect(order).toEqual(['read 1', 'read 2', 'start 1', 'saved 1', 'start 2', 'saved 2']);
  });

  it('drains only included members after the cutoff', async () => {
    const plan = planWave({ ...options, sendUntil: '2000-01-01T00:00:00Z' });
    const first = { id: plan.members[0].id, parameters: plan.members[0].parameters } as LiveRun;
    runs.push(first);
    included.add(first.id);
    expect(await submitWave(session, plan, log)).toEqual([first]);
    expect(sent).toEqual([]);
    expect(runs).toEqual([first]);
  });

  it('requires explicit shared proofs and keeps the control cases independent', () => {
    const tipped = { ...options, cases: ['split', 'combined'], latencyTip: 5n };
    expect(() => planWave(tipped)).toThrow('--shared-proof');
    expect(planWave({ ...tipped, sharedProof: true }).members.map(m => m.options.latencyTip)).toEqual([5n, 5n]);
    const twice = planWave({ ...tipped, cases: ['combined', 'combined'], sharedProof: true });
    expect(twice.members[0].id).not.toEqual(twice.members[1].id);
    for (const control of ['unlisted-tip', 'exit']) {
      expect(() => planWave({ ...tipped, cases: ['proof', control], sharedProof: true })).toThrow();
    }
  });

  it('checks every case and cutoff before any sends', () => {
    for (const cases of [[], ['http', 'http'], ['vanilla', 'constructor'], ['sweep', 'http'], ['proof']]) {
      expect(() => planWave({ ...options, cases })).toThrow();
    }
    expect(() => planWave({ ...options, name: '../bad' })).toThrow();
    expect(() => planWave({ ...options, sendUntil: '2099-01-01' })).toThrow();
  });
});
