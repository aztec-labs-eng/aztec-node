import type { L1Attempt } from '@aztec-labs/ethereum/l1-attempts';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import type { Hex } from 'viem';

import { ExecutionFollower, type ExecutionFollowerDeps } from './execution-follower.js';
import type { ExecutionOutcome } from './metrics.js';

describe('ExecutionFollower', () => {
  const id = Fr.random();
  const hash: Hex = `0x${'ab'.repeat(32)}`;
  let attempts: L1Attempt[];
  let outcomes: ExecutionOutcome[];

  beforeEach(() => {
    outcomes = [];
    const state = { type: 'mined', irreversible: true, status: 'success', blockNumber: 5n, blockHash: hash, cost: 1n };
    attempts = [{ hash, sender: EthAddress.random(), nonce: 0, state } as Partial<L1Attempt> as L1Attempt];
  });

  const makeFollower = (overrides: Partial<ExecutionFollowerDeps>) =>
    new ExecutionFollower({
      pool: {
        attempts: {
          getAttempts: () => attempts,
          forget: hashes => {
            attempts = attempts.filter(({ hash }) => !hashes.includes(hash));
            return Promise.resolve();
          },
        },
        getFreeAccounts: () => [],
        getHeadNumber: () => 100n,
      },
      reservations: {
        tryReserve: () => ({ end: () => Promise.resolve() }),
        getAttemptsById: () => new Map(attempts.length > 0 ? [[id.toString(), attempts]] : []),
      },
      tracker: {
        requests: {
          get: () => Promise.resolve(undefined),
          getExecutable: () => Promise.resolve(undefined),
          closeExecution: () => Promise.resolve(),
        },
      },
      getL1State: () => Promise.reject(new Error('Not needed')),
      inFlight: { recordOutcomes: () => Promise.resolve() },
      metrics: { recordOutcome: outcome => void outcomes.push(outcome) },
      dateProvider: new ManualDateProvider(),
      log: createLogger('relayer:test:execution-follower'),
      pollIntervalMs: 3_600_000,
      ...overrides,
    });

  it('reports an execution whose request cannot be read to measure it', async () => {
    const requests = {
      get: () => Promise.resolve(undefined),
      getExecutable: () => Promise.reject(new Error('Invalid payload')),
      closeExecution: () => Promise.resolve(),
    };
    const latency = { start: () => {}, stop: () => Promise.resolve(), add: () => {} };
    const follower = makeFollower({ tracker: { requests }, latency });
    await follower.start();
    await follower.sync();
    expect(outcomes).toEqual(['included']);
    expect(attempts).toEqual([]);
    expect(follower.getHealth()).toMatchObject({ isWorking: true });
    await follower.stop();
  });

  it('forgets a transaction only once what became of it is saved', async () => {
    let isFull = true;
    const saved: Hex[] = [];
    const inFlight = {
      recordOutcomes: (_: Fr, final: L1Attempt[]) => {
        if (isFull) {
          return Promise.reject(new Error('disk full'));
        }
        saved.push(...final.map(({ hash }) => hash));
        return Promise.resolve();
      },
    };
    const follower = makeFollower({ inFlight });
    await follower.start();
    await follower.sync();
    expect(attempts).toHaveLength(1);
    isFull = false;
    await follower.sync();
    expect(saved).toEqual([hash]);
    expect(attempts).toEqual([]);
    expect(outcomes).toEqual(['included']);
    await follower.stop();
  });
});
