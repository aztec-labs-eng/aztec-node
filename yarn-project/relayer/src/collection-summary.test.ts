import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type CollectionConditions,
  type CollectionFacts,
  makeUnknownCollection,
  summarizeCollection,
} from './collection-summary.js';
import type { ReadySettlement } from './settlement-batch.js';
import type { Claim } from './settlement-tracker.js';
import { makeRelayCore } from './test/requests.js';

const AZTEC = 10n ** 18n;

describe('collection summary', () => {
  const [payee, prover] = [EthAddress.fromNumber(1), EthAddress.fromNumber(2)];

  let facts: CollectionFacts;
  let conditions: CollectionConditions;

  beforeEach(() => {
    const zero = [payee, prover].map(beneficiary => ({ beneficiary, amount: 0n }));
    facts = {
      state: {
        block: { number: 10n, hash: '0x0a', timestamp: 1000n },
        nextBlock: { number: 11n, timestamp: 1012n, baseFee: 5n },
        ethPerFeeAsset: 10n ** 12n,
      } as CollectionFacts['state'],
      readAt: 1_000_000,
      claims: [],
      balances: zero,
      finalBalances: zero,
      deferredBlocks: { available: 0, missing: 0 },
      problems: [],
    };
    conditions = {
      getSettlementObstacle: () => undefined,
      getCollectionObstacle: () => undefined,
      isOurs: address => address.equals(payee) || address.equals(prover),
    };
  });

  const makeReady = (income: bigint): Claim => {
    const id = Fr.random();
    const ready: ReadySettlement = {
      id,
      core: makeRelayCore(undefined, {}),
      witness: { epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex: 0n, path: [] },
      payments: [{ role: 'payee', beneficiary: payee, amount: income }],
      income,
      gasUsed: 100_000n,
      createdAt: 0n,
    };
    return { id, ready, waitsFor: 'not-final' };
  };

  const summarize = () => summarizeCollection(facts, conditions);

  it('is done if nothing is owed on the last block nor on the last final one', () => {
    expect(summarize()).toMatchObject({
      completion: 'done',
      isComplete: true,
      collectible: { amount: 0n },
      waiting: [],
    });
  });

  it('is not done while a collection is not final', () => {
    facts.finalBalances = [{ beneficiary: payee, amount: 1n }];
    expect(summarize()).toMatchObject({ completion: 'pending', waiting: [{ reason: 'not-final', count: 1 }] });
  });

  it('is not done if it does not know the final balances', () => {
    facts.finalBalances = undefined;
    expect(summarize().completion).toEqual('pending');
  });

  it('is not done because of an amount that is worth nothing in ETH', () => {
    facts.state = { ...facts.state, ethPerFeeAsset: 10n ** 9n };
    facts.balances = [{ beneficiary: payee, amount: 1n }];
    expect(summarize()).toMatchObject({
      completion: 'pending',
      collectible: { balances: { count: 1, amount: 1n }, amount: 1n, value: 0n },
    });
  });

  it('does not know if it is done when it could not read something, or did not look at a request yet', () => {
    facts.problems = ['L1 is down'];
    expect(summarize()).toMatchObject({ completion: 'unknown', isComplete: false });
    facts.problems = [];
    facts.claims = [{ id: Fr.random(), waitsFor: 'not-checked' }];
    expect(summarize()).toMatchObject({ completion: 'unknown', isComplete: false, waiting: [{ unknownCount: 1 }] });
  });

  it('gives no amounts if nothing was read', () => {
    const unknown = makeUnknownCollection(['L1 is down']);
    expect(unknown.completion).toEqual('unknown');
    expect(unknown.collectible).toBeUndefined();
    expect(unknown.waiting).toBeUndefined();
  });

  it('has each amount in one group', () => {
    const [free, held] = [makeReady(2n * AZTEC), makeReady(3n * AZTEC)];
    facts.claims = [free, held];
    facts.balances = [
      { beneficiary: payee, amount: 5n * AZTEC },
      { beneficiary: prover, amount: 7n * AZTEC },
    ];
    conditions.getSettlementObstacle = item => (item === held.ready ? 'screening' : undefined);
    conditions.getCollectionObstacle = address => (address.equals(prover) ? 'transaction-pending' : undefined);
    const { collectible, waiting } = summarize();
    expect(collectible).toMatchObject({
      balances: { count: 1, amount: 5n * AZTEC },
      settlements: { count: 1, amount: 2n * AZTEC },
      amount: 7n * AZTEC,
    });
    expect(waiting).toEqual([
      { reason: 'screening', count: 1, amount: 3n * AZTEC, estimate: 0n, unknownCount: 0 },
      { reason: 'transaction-pending', count: 1, amount: 7n * AZTEC, estimate: 0n, unknownCount: 0 },
    ]);
  });

  it('keeps what others may pay apart from what is known, and counts what nothing is known about', () => {
    facts.claims = [
      { id: Fr.random(), waitsFor: 'tip-undecided', estimate: AZTEC },
      { waitsFor: 'tip-undecided' },
      { id: Fr.random(), waitsFor: 'tip-undecided', estimate: 2n * AZTEC },
    ];
    expect(summarize()).toMatchObject({
      completion: 'pending',
      collectible: { amount: 0n },
      waiting: [{ reason: 'tip-undecided', count: 3, amount: 0n, estimate: 3n * AZTEC, unknownCount: 1 }],
    });
  });

  it('is not done while there are blocks of tips to read again, about which it knows nothing', () => {
    facts.deferredBlocks = { available: 2, missing: 1 };
    expect(summarize()).toMatchObject({
      completion: 'pending',
      collectible: { amount: 0n },
      waiting: [
        { reason: 'deferred', count: 2, amount: 0n, estimate: 0n, unknownCount: 2 },
        { reason: 'block-missing', count: 1, amount: 0n, estimate: 0n, unknownCount: 1 },
      ],
    });
  });

  it('has nothing to collect now while no transaction can be sent', () => {
    facts.claims = [makeReady(AZTEC)];
    facts.balances = [{ beneficiary: payee, amount: AZTEC }];
    facts.obstacle = 'no-funds';
    expect(summarize()).toMatchObject({
      collectible: { amount: 0n },
      waiting: [{ reason: 'no-funds', count: 2, amount: 2n * AZTEC }],
    });
  });
});
