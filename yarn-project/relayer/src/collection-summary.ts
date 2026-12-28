import { sumBigint } from '@aztec-labs/foundation/bigint';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { CollectionWaitReason, PendingCollection, WaitingAmount } from '@aztec-labs/stdlib/interfaces/server';

import { aztecToWei } from './call-price.js';
import type { CanonicalL1State } from './l1-state.js';
import type { ReadySettlement } from './settlement-batch.js';
import type { Claim } from './settlement-tracker.js';
import { VAULT_GAS } from './vault-costs.js';

/** What the vault has for an address of the operator, in AZTEC base units. */
export type VaultBalance = { beneficiary: EthAddress; amount: bigint };

/** What the relayer knows on an L1 block about what it is owed. */
export type CollectionFacts = {
  state: Pick<CanonicalL1State, 'block' | 'nextBlock' | 'ethPerFeeAsset'>;
  /** When it was read, in milliseconds. */
  readAt: number;
  claims: Claim[];
  balances: VaultBalance[];
  /** Balances that the vault has on the last final L1 block. Only needed if nothing else is owed. */
  finalBalances?: VaultBalance[];
  /** L2 blocks with won latency tips that the store has no room for, by whether the node had them the last time. */
  deferredBlocks: { available: number; missing: number };
  /** Why something can be missing. */
  problems: string[];
  /** Why no transaction can be sent. */
  obstacle?: 'gas-price-limit' | 'no-funds';
};

/** What decides if something that is owed can be collected now. */
export type CollectionConditions = {
  /** Why a request that is ready cannot be settled now, if so. */
  getSettlementObstacle: (item: ReadySettlement) => CollectionWaitReason | undefined;
  /** The same for a balance. */
  getCollectionObstacle: (beneficiary: EthAddress) => CollectionWaitReason | undefined;
  isOurs: (address: EthAddress) => boolean;
};

export type CollectionSummary = Omit<PendingCollection, 'run'>;

/** What there is if nothing was read. Has no amounts, since zero would be an answer. */
export function makeUnknownCollection(problems: string[]): CollectionSummary {
  return { completion: 'unknown', isComplete: false, problems };
}

/**
 * Computes what the operator is owed, what of that can be collected now, and if nothing is left. Whoever has to say any of
 * that has to take it from here. It works with exact amounts of AZTEC, and only converts their sum to ETH.
 */
export function summarizeCollection(facts: CollectionFacts, conditions: CollectionConditions): CollectionSummary {
  const { state, readAt, claims, balances, finalBalances = [], deferredBlocks, problems, obstacle } = facts;
  const { getSettlementObstacle, getCollectionObstacle, isOurs } = conditions;
  const waiting = new Map<CollectionWaitReason, WaitingAmount>();
  const addWaiting = (reason: CollectionWaitReason, { amount, estimate }: { amount?: bigint; estimate?: bigint }) => {
    const entry = waiting.get(reason) ?? { reason, count: 0, amount: 0n, estimate: 0n, unknownCount: 0 };
    waiting.set(reason, {
      reason,
      count: entry.count + 1,
      amount: entry.amount + (amount ?? 0n),
      estimate: entry.estimate + (estimate ?? 0n),
      unknownCount: entry.unknownCount + (amount === undefined && estimate === undefined ? 1 : 0),
    });
  };

  const addDeferred = (reason: CollectionWaitReason, count: number) => {
    if (count > 0) {
      waiting.set(reason, { reason, count, amount: 0n, estimate: 0n, unknownCount: count });
    }
  };
  addDeferred('deferred', deferredBlocks.available);
  addDeferred('block-missing', deferredBlocks.missing);

  const settleable: ReadySettlement[] = [];
  for (const { ready, waitsFor, estimate } of claims) {
    const reason = ready && (getSettlementObstacle(ready) ?? obstacle);
    if (ready && !reason) {
      settleable.push(ready);
    } else if (ready && reason) {
      addWaiting(reason, { amount: ready.income });
    } else if (waitsFor === 'not-final') {
      addWaiting(waitsFor, { amount: 0n });
    } else {
      addWaiting(waitsFor, { estimate });
    }
  }

  const collectible: VaultBalance[] = [];
  for (const balance of balances.filter(({ amount }) => amount > 0n)) {
    const reason = getCollectionObstacle(balance.beneficiary) ?? obstacle;
    reason ? addWaiting(reason, balance) : collectible.push(balance);
  }
  const isEmpty = waiting.size === 0 && settleable.length === 0 && collectible.length === 0;
  if (isEmpty) {
    // A reorg can undo a collection, whoever sent it, and then the vault owes the balance again.
    finalBalances.filter(({ amount }) => amount > 0n).forEach(() => addWaiting('not-final', { amount: 0n }));
  }

  const isComplete =
    problems.length === 0 && !claims.some(({ waitsFor, ready }) => !ready && waitsFor === 'not-checked');
  const isDone = isEmpty && waiting.size === 0 && facts.finalBalances !== undefined;
  const settlements = sumBigint(settleable.map(({ income }) => income));
  const collections = sumBigint(collectible.map(({ amount }) => amount));
  // The tips of the settlements also have to be collected.
  const collectors = new Set([
    ...collectible.map(({ beneficiary }) => beneficiary.toString()),
    ...settleable.flatMap(({ payments }) =>
      payments.filter(p => p.role === 'prover' && isOurs(p.beneficiary)).map(p => p.beneficiary.toString()),
    ),
  ]);
  const gas = sumBigint(settleable.map(({ gasUsed }) => gasUsed)) + BigInt(collectors.size) * VAULT_GAS.collect.most;
  const amount = settlements + collections;
  return {
    completion: !isComplete ? 'unknown' : isDone ? 'done' : 'pending',
    isComplete,
    problems,
    l1Block: { ...state.block, readAt },
    collectible: {
      balances: { count: collectible.length, amount: collections },
      settlements: { count: settleable.length, amount: settlements },
      amount,
      value: aztecToWei(amount, state.ethPerFeeAsset),
      gasCost: gas * state.nextBlock.baseFee,
    },
    waiting: [...waiting.values()],
    beneficiaries: compactArray(
      balances.map(({ beneficiary: address, amount: balance }) => {
        const own = claims.flatMap(({ ready }) => ready?.payments.filter(p => p.beneficiary.equals(address)) ?? []);
        const settlements = sumBigint(own.map(payment => payment.amount));
        return balance > 0n || settlements > 0n ? { address, balance, settlements } : undefined;
      }),
    ),
  };
}
