import { type RelayRequestFacts, type RelayRequestState, getRelayRequestState } from './state.js';

describe('request state', () => {
  const terms = { deadline: 1000n, latencyTip: 1n, latencyDeadline: 500n };
  const early: RelayRequestFacts = { timestamp: 100n, isExecuted: false };
  const settlement = { credit: 1n, isCreditSent: false, isCreditDelivered: false };

  it.each<[string, Partial<typeof terms>, Partial<RelayRequestFacts>, Partial<RelayRequestState>]>([
    ['is pending at first', {}, {}, { execution: 'pending', latency: 'pending', settlement: 'open' }],
    ['can be executed at its deadline', {}, { timestamp: 1000n }, { execution: 'pending' }],
    ['expires after its deadline', {}, { timestamp: 1001n }, { execution: 'expired', settlement: 'open' }],
    ['stays executed after its deadline', {}, { timestamp: 1001n, isExecuted: true }, { execution: 'executed' }],
    ['can earn the latency tip at its deadline', {}, { timestamp: 500n }, { latency: 'pending' }],
    [
      'loses the latency tip while it can still be executed',
      {},
      { timestamp: 501n },
      { execution: 'pending', latency: 'expired' },
    ],
    [
      'earns the latency tip even if nobody executes it',
      {},
      { timestamp: 1001n, proofObservedAt: 500n },
      { execution: 'expired', latency: 'earned' },
    ],
    ['loses the latency tip if the proof is seen late', {}, { proofObservedAt: 501n }, { latency: 'expired' }],
    ['has no latency tip', { latencyTip: 0n, latencyDeadline: 0n }, { timestamp: 1001n }, { latency: 'none' }],
    ['is only for a proof', { deadline: 0n }, { timestamp: 100n }, { execution: 'none', latency: 'pending' }],
    ['returns nothing', {}, { settlement: { ...settlement, credit: 0n } }, { settlement: 'settled' }],
    ['holds a credit', {}, { settlement }, { settlement: 'credit-pending' }],
    ['sends a credit', {}, { settlement: { ...settlement, isCreditSent: true } }, { settlement: 'credit-sent' }],
    [
      'delivers a credit',
      {},
      { settlement: { ...settlement, isCreditSent: true, isCreditDelivered: true } },
      { settlement: 'credited' },
    ],
  ])('%s', (_name, termsOverrides, facts, expected) => {
    expect(getRelayRequestState({ ...terms, ...termsOverrides }, { ...early, ...facts })).toMatchObject(expected);
  });
});
