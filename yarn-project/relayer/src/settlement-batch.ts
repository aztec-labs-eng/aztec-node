import { sumBigint } from '@aztec-labs/foundation/bigint';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type SettlementItem, decodeSettlementLogs, encodeSettle } from '@aztec-labs/relay-lib';
import type { Hex } from 'viem';

import { aztecToWei } from './call-price.js';
import { type SettlementPayment, getSettlementPayments } from './settlement.js';
import { computeLeastBatchShare } from './vault-costs.js';
import type { SimulatedVaultCall } from './vault-sender.js';

/** Its calldata stays well below the size at which the mempool rejects a transaction. */
const MAX_BATCH_ITEMS = 50;
/** The gas limit of a transaction has to stay below what a block accepts from one, with room to spare. */
const MAX_BATCH_GAS = 10_000_000n;

/** A request that the vault settles in a transaction, with what that pays to the operator. */
export type ReadySettlement = SettlementItem & {
  readonly payments: SettlementPayment[];
  /** What the operator gets, in AZTEC base units. */
  readonly income: bigint;
  /** Gas of a transaction that settles nothing else. */
  readonly gasUsed: bigint;
  /** Time of the L2 block of the request, in seconds. */
  readonly createdAt: bigint;
};

/** A transaction that settles some requests and pays the operator for each one. */
export type SettlementBatch = {
  items: ReadySettlement[];
  /** Other operators' execution payees from the final batch simulation. */
  payees: EthAddress[];
  income: bigint;
  call: SimulatedVaultCall;
};

/** Returns the requests that may be worth their share of a batch. The simulation of the batch has the last word. */
export function getWorthwhile(items: ReadySettlement[], gasPrice: bigint, ethPerFeeAsset: bigint): ReadySettlement[] {
  return items.filter(
    ({ income, gasUsed }) => aztecToWei(income, ethPerFeeAsset) > gasPrice * computeLeastBatchShare(gasUsed),
  );
}

/** Chooses the requests that pay the most for their gas, up to what fits in a transaction. */
export function selectBatch(items: ReadySettlement[], maxItems = MAX_BATCH_ITEMS): ReadySettlement[] {
  const selected: ReadySettlement[] = [];
  let gas = 0n;
  for (const item of [...items].sort((a, b) => compare(b.income * a.gasUsed, a.income * b.gasUsed))) {
    if (selected.length < maxItems && gas + item.gasUsed <= MAX_BATCH_GAS) {
      selected.push(item);
      gas += item.gasUsed;
    }
  }
  return selected;
}

/**
 * Finds a batch that works and in which every request pays the operator, also for its share of the cost if that is needed.
 * If the vault rejects them together, leaves out as few as possible.
 * @param onRefused - Called with each request that the vault does not settle even alone, or that pays nothing in a batch.
 */
export async function buildSettlementBatch(
  selected: ReadySettlement[],
  {
    simulate,
    ethPerFeeAsset,
    vault,
    isOurs,
    canPay = () => true,
    hasToPayGas = true,
    onRefused,
  }: {
    /** Runs a transaction to the vault in the next L1 block. Returns undefined if it reverts. */
    simulate: (data: Hex) => Promise<SimulatedVaultCall | undefined>;
    ethPerFeeAsset: bigint;
    vault: EthAddress;
    isOurs: (address: EthAddress) => boolean;
    /** Whether the batch can pay someone who is not of the operator. Asked about what its last simulation pays. */
    canPay?: (payee: EthAddress) => boolean;
    /** Whether to leave out the requests that pay less than the gas that they take. */
    hasToPayGas?: boolean;
    onRefused: (item: ReadySettlement) => void;
  },
): Promise<SettlementBatch | undefined> {
  /** Adds to a batch as many as it can of some requests, looking by halves for those that make it fail. */
  type SimulatedBatch = Pick<SettlementBatch, 'items' | 'call'>;
  const add = async (
    batch: SimulatedBatch | undefined,
    added: ReadySettlement[],
  ): Promise<SimulatedBatch | undefined> => {
    const items = [...(batch?.items ?? []), ...added];
    const call = await simulate(encodeSettle(items));
    if (call) {
      return { items, call };
    }
    if (added.length > 1) {
      const middle = added.length >> 1;
      return add(await add(batch, added.slice(0, middle)), added.slice(middle));
    }
    if (!batch) {
      onRefused(added[0]);
    }
    return batch;
  };

  let items = [...selected].sort((a, b) => compare(getPayee(a), getPayee(b)));
  while (items.length > 0) {
    const batch = await add(undefined, items);
    if (!batch) {
      return undefined;
    }
    const { cost } = batch.call;
    const totalGas = sumBigint(batch.items.map(({ gasUsed }) => gasUsed));
    const settlements = decodeSettlementLogs(batch.call.logs, { vault });
    const payees: EthAddress[] = [];
    let income = 0n;
    items = [];
    for (const item of batch.items) {
      const payments = getSettlementPayments(settlements, item.id);
      const received = sumIncome(payments, isOurs);
      if (received === 0n) {
        onRefused(item);
        continue;
      }
      const payee = findOtherPayee(payments, isOurs);
      const isWorthIt = !hasToPayGas || aztecToWei(item.income, ethPerFeeAsset) * totalGas > cost * item.gasUsed;
      if (isWorthIt && (!payee || canPay(payee))) {
        items.push(item);
        income += received;
        if (payee) {
          payees.push(payee);
        }
      }
    }
    if (items.length === batch.items.length) {
      return { ...batch, payees, income };
    }
  }
  return undefined;
}

/** Sums what some payments give to the operator. */
export function sumIncome(payments: SettlementPayment[], isOurs: (address: EthAddress) => boolean): bigint {
  return sumBigint(payments.filter(({ beneficiary }) => isOurs(beneficiary)).map(({ amount }) => amount));
}

/**
 * Returns who gets the payment of an execution, if it is not the operator. Then all that the operator gets is a latency
 * tip. The tips of other provers do not count, since a settlement does not send them.
 */
export function findOtherPayee(
  payments: SettlementPayment[],
  isOurs: (address: EthAddress) => boolean,
): EthAddress | undefined {
  return payments.find(({ role, beneficiary }) => role === 'payee' && !isOurs(beneficiary))?.beneficiary;
}

/** The vault pays once to an address for all its requests in a row. */
function getPayee({ payments }: ReadySettlement): string {
  return payments.find(({ role }) => role === 'payee')?.beneficiary.toString() ?? '';
}

function compare<T extends bigint | string>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
