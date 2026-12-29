import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { asyncPool } from '@aztec-labs/foundation/async-pool';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import {
  MAX_OUTER_GAS_LIMIT,
  type RelayRequestRecord,
  type SettlementItem,
  type UnsignedL1Call,
  buildSettlementItem,
  computeCost,
  computeMaxSettlementGas,
  encodePushCredits,
  encodeSettle,
  findSettledRequest,
  getRecordId,
  getSettlementMessage,
  toOutboxWitness,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { type ClientFailure, type RelayRequestStatus, getRequestStatus } from '@aztec-labs/relay-lib/client';
import type { L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';
import type { Hex } from 'viem';

import { type RelayClientContext, assertDeployment } from './context.js';
import { type CreditRecovery, type RecoverCreditsOptions, recoverCredits } from './credits.js';
import { RelayClientError } from './errors.js';
import {
  GAS_MARGIN_PERCENT,
  describeRevert,
  estimateFees,
  findRevertData,
  requireL1Account,
} from './l1_transactions.js';
import { findRequestById } from './requests.js';

/** How many requests to read at once. */
const READ_CONCURRENCY = 5;

/** What the requests of a transaction can need, so that its limit is one that L1 takes. The calldata is then under 128 kB. */
const MAX_BATCH_GAS = (Number(MAX_OUTER_GAS_LIMIT) * 100) / (100 + Number(GAS_MARGIN_PERCENT));

/** About the most that a push of credits takes, for when there is nothing to push yet to estimate it with. */
const MAX_PUSH_GAS = 300_000n;

/** What happened with a request. AZTEC is in base units. */
export type SettlementResult = { requestId: Fr } & (
  | {
      /** This call settled it. */
      status: 'settled';
      transactionHash: Hex;
      /** What the vault now owes the app for it. */
      credit: bigint;
    }
  | {
      /** It was settled before, or by somebody else meanwhile. */
      status: 'already-settled';
      /** Only known if the RPC has the events. */
      transactionHash?: Hex;
      credit?: bigint;
    }
  | {
      /** It can be settled now. Only in a dry run. */
      status: 'ready';
      /** What the vault would owe the app for it, at least. */
      credit: bigint;
      /** Gas to settle it alone, which is more than what it takes with others. */
      gas: bigint;
    }
  | {
      /**
       * It cannot be settled yet:
       * - `not-included`: its transaction is in the mempool.
       * - `not-proven`: L1 has no proof of its block.
       * - `not-executed`: nobody made its call, and somebody still can.
       * - `latency-tip`: the vault does not know yet whether a proof earned the tip.
       */
      status: 'waiting';
      reason: 'not-included' | 'not-proven' | 'not-executed' | 'latency-tip';
    }
  | {
      /** Its transaction did not make it, so the ledger took nothing for it. */
      status: 'not-issued';
      /** Whether the block of the transaction is proven. If not, another block can still have it with other effects. */
      isProven: boolean;
    }
  | {
      /** Nobody can tell how it is. */
      status: 'unknown';
      reason: ClientFailure;
      /** Can have the URL of an RPC, with its key. */
      cause?: unknown;
    }
  | {
      /**
       * It could not be settled, or the result of its transaction is not known. Trying again pays nothing twice, but costs
       * gas again if that transaction was sent.
       */
      status: 'failed';
      /** Can have the URL of an RPC, with its key. */
      cause: unknown;
    }
);

/** Options to settle requests. */
export type SettleOptions = {
  /** Only simulates each settlement, which needs no account. */
  dryRun?: boolean;
};

/** Options to recover the funds of an app. */
export type RecoverFundsOptions = RecoverCreditsOptions & {
  /** The requests of the app that may not be settled. */
  requests: RelayRequestRecord[];
};

/** What was done to recover the funds of an app, and what is left. Call it again to go on. */
export type FundsRecovery = {
  settlements: SettlementResult[];
  /** What was brought to the balance of the app, and what is not there yet. */
  credits: CreditRecovery;
  /** What a dry run expects of a real one. */
  estimate?: {
    /** What would go to the app, with what is on its way already, in AZTEC base units. */
    recovered: bigint;
    /** Most gas that the L1 transactions would take together. */
    gas: bigint;
    /** What that gas costs at the current price, in wei. */
    cost: bigint;
  };
};

type ReadySettlement = { status: 'ready'; requestId: Fr; item: SettlementItem; credit: bigint; gas: bigint };

/**
 * Settles all the requests that can be, in as few transactions as possible, and tells how each one is. The vault settles
 * each request once, so calling this again never pays anything twice. It can cost gas again if a transaction was sent and
 * its result is not known.
 */
export async function settle(
  context: RelayClientContext,
  records: RelayRequestRecord[],
  { dryRun = false }: SettleOptions = {},
): Promise<SettlementResult[]> {
  const { l1, deployment, senders } = context;
  const unique = new Map(records.map(record => [getRecordId(record).toString(), record]));
  for (const record of unique.values()) {
    assertDeployment(context, record.deployment);
  }
  if (!dryRun) {
    requireL1Account(l1);
  }

  const results = new Map<string, SettlementResult>();
  /** Reads how some requests are, and returns the ones that can be settled. */
  const check = async (ids: Hex[]): Promise<ReadySettlement[]> => {
    const checked = await asyncPool(READ_CONCURRENCY, ids, id => checkSettlement(context, unique.get(id)!));
    return checked.filter((result): result is ReadySettlement => {
      if ('item' in result) {
        return true;
      }
      results.set(result.requestId.toString(), result);
      return false;
    });
  };

  const ready = await check([...unique.keys()]);
  if (dryRun) {
    for (const { status, requestId, credit, gas } of ready) {
      results.set(requestId.toString(), { status, requestId, credit, gas });
    }
  }
  const batches = dryRun ? [] : makeBatches(ready);
  while (batches.length > 0) {
    const batch = batches.shift()!;
    const ids = batch.map(({ requestId }) => requestId.toString());
    try {
      const call = makeVaultCall(context, encodeSettle(batch.map(({ item }) => item)));
      const { transactionHash, logs } = await senders.sendL1(`settle:${ids.join(',')}`, call);
      for (const { requestId } of batch) {
        const { credit } = findSettledRequest(logs, requestId, deployment)!;
        results.set(requestId.toString(), { status: 'settled', requestId, transactionHash, credit });
      }
    } catch (cause) {
      // One request that somebody else settles makes all fail. If none changed, trying again would fail as well.
      const left = await check(ids);
      if (left.length < batch.length) {
        batches.unshift(...makeBatches(left));
        continue;
      }
      for (const { requestId } of batch) {
        results.set(requestId.toString(), { status: 'failed', requestId, cause });
      }
    }
  }
  return [...unique.keys()].map(id => results.get(id)!);
}

/** Settles the requests of an app, and brings to its balance all that the vault owes it or sent it. */
export async function recoverFunds(
  context: RelayClientContext,
  app: AztecAddress,
  { requests, ...options }: RecoverFundsOptions,
): Promise<FundsRecovery> {
  const other = requests.find(({ core }) => !core.app.equals(app));
  if (other) {
    throw new RelayClientError(
      'wrong_app',
      `Request ${getRecordId(other)} is of ${other.core.app}, and not of ${app}.`,
    );
  }
  const settlements = await settle(context, requests, options);
  const credits = await recoverCredits(context, app, options);
  return {
    settlements,
    credits,
    ...(options.dryRun && { estimate: await estimateRecovery(context, app, settlements, credits) }),
  };
}

async function estimateRecovery(
  context: RelayClientContext,
  app: AztecAddress,
  settlements: SettlementResult[],
  { pendingInVault, waiting }: CreditRecovery,
): Promise<NonNullable<FundsRecovery['estimate']>> {
  const { l1 } = context;
  const ready = settlements.flatMap(result => (result.status === 'ready' ? [result] : []));
  const toPush = ready.reduce((total, { credit }) => total + credit, pendingInVault);
  const { to, data } = makeVaultCall(context, encodePushCredits(app));
  const pushGas =
    pendingInVault > 0n ? await l1.estimateGas({ to, data, prepare: false }) : toPush > 0n ? MAX_PUSH_GAS : 0n;
  const gas = ready.reduce((total, { gas }) => total + gas, pushGas);
  const { baseFeePerGas, maxPriorityFeePerGas } = await estimateFees(l1);
  return {
    recovered: waiting.reduce((total, { amount }) => total + amount, toPush),
    gas,
    cost: gas * (baseFeePerGas + maxPriorityFeePerGas),
  };
}

/** Reads how a request is, and simulates its settlement alone if nothing says that it is too early. */
async function checkSettlement(
  context: RelayClientContext,
  record: RelayRequestRecord,
): Promise<ReadySettlement | SettlementResult> {
  const { l1, node } = context;
  const requestId = getRecordId(record);
  let status = await readStatus(context, record);
  let witness: L2ToL1MembershipWitness | undefined;
  try {
    if (status.inclusion.status === 'unknown' && status.inclusion.reason === 'transaction-not-found') {
      // The wallet can have replaced the transaction with another one that pays more.
      const other = await findRequestById(context, record);
      record = other.status === 'found' ? other.record : record;
      status = await readStatus(context, record);
    }
    const early = findReasonNotToSettle(status);
    if (early) {
      return { requestId, ...early };
    }
    const { txHash, messageHash } = getSettlementMessage(record);
    witness = await node.getL2ToL1MembershipWitness(txHash, messageHash);
  } catch (cause) {
    return { requestId, status: 'unknown', reason: 'node-failed', cause };
  }
  if (!witness) {
    return { requestId, status: 'unknown', reason: 'node-behind' };
  }
  const item = buildSettlementItem(record, toOutboxWitness(witness));
  const { to, data } = makeVaultCall(context, encodeSettle([item]));
  let gas: bigint;
  try {
    await l1.call({ to, data });
    gas = await l1.estimateGas({ to, data, prepare: false });
  } catch (err) {
    if (!findRevertData(err)) {
      return { requestId, status: 'unknown', reason: 'l1-failed', cause: err };
    }
    const after = await readStatus(context, record);
    const reason = findReasonNotToSettle(after);
    if (reason) {
      return { requestId, ...reason };
    }
    if (after.latency.status === 'pending') {
      return { requestId, status: 'waiting', reason: 'latency-tip' };
    }
    const cause = new RelayClientError('simulation_failed', `The vault rejects it with ${describeRevert(err)}.`);
    return { requestId, status: 'failed', cause };
  }

  const { execution, latency } = status;
  const { credit } = computeCost(unpackRelayTerms(record.core), {
    gasPayment: execution.status === 'executed' ? execution.gasPayment : undefined,
    // If nobody knows yet, the settlement can give it to the prover.
    isLatencyTipEarned: latency.status === 'earned' || latency.status === 'pending',
  });
  return { requestId, status: 'ready', item, credit, gas };
}

function readStatus(context: RelayClientContext, record: RelayRequestRecord): Promise<RelayRequestStatus> {
  const fromBlock = record.fromBlock ?? BigInt(context.manifest.preparedAtBlock);
  return getRequestStatus(record, context, { fromBlock });
}

type NotReady<T = SettlementResult> = T extends unknown ? Omit<T, 'requestId'> : never;

function findReasonNotToSettle(status: RelayRequestStatus): NotReady | undefined {
  const { inclusion, proof, execution, latency, settlement } = status;
  if (settlement.status === 'settled') {
    const { credit, transactionHash } = settlement;
    return { status: 'already-settled', credit, transactionHash };
  }
  if (inclusion.status === 'pending') {
    return { status: 'waiting', reason: 'not-included' };
  }
  if (inclusion.status === 'not-issued') {
    return { status: 'not-issued', isProven: inclusion.isProven };
  }
  if (proof.status === 'pending') {
    return { status: 'waiting', reason: 'not-proven' };
  }
  for (const part of [inclusion, proof, execution, latency]) {
    if (part.status === 'unknown') {
      return { status: 'unknown', reason: part.reason, cause: part.cause };
    }
  }
  return execution.status === 'pending' ? { status: 'waiting', reason: 'not-executed' } : undefined;
}

/** Splits some settlements so that each transaction fits in the gas that L1 takes. */
function makeBatches(ready: ReadySettlement[]): ReadySettlement[][] {
  const batches: ReadySettlement[][] = [];
  for (const settlement of ready) {
    const last = batches.at(-1);
    if (last && computeBatchGas([...last, settlement]) <= MAX_BATCH_GAS) {
      last.push(settlement);
    } else {
      batches.push([settlement]);
    }
  }
  return batches;
}

function computeBatchGas(batch: ReadySettlement[]): number {
  return computeMaxSettlementGas(
    batch.map(({ item }) => ({ terms: unpackRelayTerms(item.core), pathLength: item.witness.path.length })),
  );
}

function makeVaultCall({ deployment }: RelayClientContext, data: Hex): UnsignedL1Call {
  return { chainId: deployment.l1ChainId, to: deployment.vault.toString(), data, value: 0n };
}
