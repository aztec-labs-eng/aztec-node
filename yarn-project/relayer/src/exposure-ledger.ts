import { maxBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { toArray } from '@aztec-labs/foundation/iterable';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import type { LoggerBindings } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { type ZodFor, schemas } from '@aztec-labs/foundation/schemas';
import type { AztecAsyncKVStore, AztecAsyncMap } from '@aztec-labs/kv-store';
import { createDurableStore } from '@aztec-labs/node-lib/factories';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import { z } from 'zod';

const EXPOSURE_STORE_NAME = 'relayer-exposure';
const EXPOSURE_STORE_SCHEMA_VERSION = 1;

const RESERVATION_OUTCOMES = ['unknown', 'unsigned', 'included', 'reverted'] as const;

/**
 * What became of the transactions of a reservation:
 * - `unknown`: they may have been signed, and nothing says yet what happened to them.
 * - `unsigned`: nothing was signed.
 * - `included`, `reverted`: one of them was mined, for good.
 */
export type ReservationOutcome = (typeof RESERVATION_OUTCOMES)[number];

/** What a final L1 block says about the transactions for a request with one nonce. `displaced` if none was mined. */
export type FinalOutcome = { type: 'displaced' } | { type: 'included' | 'reverted'; /** In wei. */ cost: bigint };

/** What the transactions for a request can cost with one nonce of an account, of which one can be mined. */
export type ExposureReservation = {
  readonly id: Fr;
  readonly sender: EthAddress;
  readonly nonce: number;
  /** The most that they can cost, in wei, or what the one that was mined did cost once that is final. */
  readonly amount: bigint;
  /** Whether any of them was signed before a block had the request. */
  readonly fromMempool: boolean;
  /** Last time at which an L2 block can include the request, in seconds. */
  readonly lastInclusion: bigint;
  readonly outcome: ReservationOutcome;
  /** Whether nobody will pay for it. Counts until the operator forgives it. */
  readonly isLost: boolean;
};

/** What to reserve for a transaction that is about to be signed. */
export type NewReservation = Omit<ExposureReservation, 'outcome' | 'isLost'>;

/** Whether something could be reserved. If not, it is over the limit, or its nonce can never be used again. */
export type ReserveResult = 'reserved' | 'over-limit' | 'nonce-used';

/** How much of the limit is in use, in wei. */
export type ExposureTotals = {
  /** Reserved or spent for executions that may still be paid. */
  open: bigint;
  /** Spent, or maybe spent, on executions that nobody will pay for. */
  lost: bigint;
  /** What can still be reserved. */
  free: bigint;
};

export type ExposureLedgerOptions = {
  /** Most that can be reserved and lost, in wei. */
  maxExposureWei: bigint;
  /** Forgives what is lost when the ledger opens, unless the same value did so before. */
  refillId?: string;
};

const ReservationSchema: ZodFor<ExposureReservation> = z.object({
  id: schemas.Fr,
  sender: schemas.EthAddress,
  nonce: z.number().int().nonnegative(),
  amount: schemas.BigInt,
  fromMempool: z.boolean(),
  lastInclusion: schemas.BigInt,
  outcome: z.enum(RESERVATION_OUTCOMES),
  isLost: z.boolean(),
});

/**
 * Opens the database of the exposure in the data directory. Throws if there is one that cannot be read, since an empty
 * one would allow to lose the whole limit again.
 */
export function openExposureDatabase(
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  bindings?: LoggerBindings,
): Promise<AztecAsyncKVStore> {
  return createDurableStore(
    EXPOSURE_STORE_NAME,
    EXPOSURE_STORE_SCHEMA_VERSION,
    'The record of what the relayer can lose',
    config,
    bindings,
  );
}

/**
 * Durable record of what the relayer may have spent on executions that nobody may pay for, and of what it lost for
 * good. It is one for all the accounts and deployments of the relayer on an L1 chain, since all of them spend the same
 * ETH.
 *
 * Every change is on disk before it has any effect, and one that fails leaves everything as it was. The ledger does not
 * decide what is paid or lost, but it never gives anything back without being told.
 */
export class ExposureLedger {
  private readonly reservations = new Map<string, ExposureReservation>();
  /** Highest nonce of each account that is used for good. */
  private readonly usedNonces = new Map<string, number>();
  /** Keeps changes from interleaving, since each depends on the total that the previous one left. */
  private readonly queue = new SerialQueue();

  private constructor(
    private readonly store: AztecAsyncKVStore,
    private readonly map: AztecAsyncMap<string, string>, // key: account, nonce and request ID, value: JSON
    private readonly usedNonceMap: AztecAsyncMap<string, number>, // key: account
    private readonly maxExposureWei: bigint,
  ) {
    this.queue.start();
  }

  /**
   * Reads what is reserved and lost, and applies the refill that the operator asked for if it was not applied before.
   * @throws If the record is of another L1 chain, where the same nonces are for other transactions.
   */
  public static async open(
    store: AztecAsyncKVStore,
    { maxExposureWei, refillId, l1ChainId }: ExposureLedgerOptions & { l1ChainId: number },
  ): Promise<{ ledger: ExposureLedger; /** In wei. */ forgiven: bigint }> {
    await bindToChain(store, l1ChainId);
    const [reservations, usedNonces] = [
      store.openMap<string, string>('reservations'),
      store.openMap<string, number>('usedNonces'),
    ];
    const ledger = new ExposureLedger(store, reservations, usedNonces, maxExposureWei);
    for (const [sender, nonce] of await toArray(usedNonces.entriesAsync())) {
      ledger.usedNonces.set(sender, nonce);
    }
    for (const [key, value] of await toArray(ledger.map.entriesAsync())) {
      ledger.reservations.set(key, jsonParseWithSchema(value, ReservationSchema));
    }
    return { ledger, forgiven: refillId === undefined ? 0n : await ledger.refill(refillId) };
  }

  /** Waits for the changes in progress and closes the database. */
  public async close(): Promise<void> {
    await this.queue.end();
    await this.store.close();
  }

  public getTotals(): ExposureTotals {
    const all = [...this.reservations.values()];
    const used = computeTotal(all);
    const lost = computeTotal(all.filter(({ isLost }) => isLost));
    return { open: used - lost, lost, free: maxBigint(0n, this.maxExposureWei - used) };
  }

  /** Returns the reservations that are not lost. */
  public getOpen(): ExposureReservation[] {
    return [...this.reservations.values()].filter(({ isLost }) => !isLost);
  }

  /** Returns everything that is reserved or lost for a request. */
  public getAll(id: Fr): ExposureReservation[] {
    return [...this.reservations.values()].filter(reservation => reservation.id.equals(id));
  }

  /** Returns whether a transaction with a nonce was mined for good, so that no other can be. */
  public isNonceUsed({ sender, nonce }: Pick<ExposureReservation, 'sender' | 'nonce'>): boolean {
    return nonce <= (this.usedNonces.get(sender.toString()) ?? -1);
  }

  /**
   * Reserves the cost of a transaction. If there is a reservation for the same request, account and nonce, it goes up
   * to the highest of both. Changes nothing if it cannot. What is already lost cannot be reserved either.
   */
  public reserve(added: NewReservation): Promise<ReserveResult> {
    return this.queue.put(async () => {
      const result = this.checkReserve(added);
      if (result === 'reserved') {
        await this.save([this.combine(added)]);
      }
      return result;
    });
  }

  /** Returns what `reserve` would do now. */
  public checkReserve(added: NewReservation): ReserveResult {
    if (this.isNonceUsed(added)) {
      return 'nonce-used';
    }
    const next = this.combine(added);
    const others = [...this.reservations].filter(([key]) => key !== getKey(added)).map(([, value]) => value);
    const total = computeTotal([...others, next]);
    // What does not add anything fits, even if the operator lowered the limit.
    const fits = total <= this.maxExposureWei || total === computeTotal([...this.reservations.values()]);
    return fits && !next.isLost ? 'reserved' : 'over-limit';
  }

  /** Raises what is reserved for the same request, account and nonce, if anything is. The limit does not stop this. */
  public raise(added: NewReservation): Promise<Exclude<ReserveResult, 'over-limit'>> {
    return this.queue.put(async () => {
      if (this.isNonceUsed(added)) {
        return 'nonce-used';
      }
      const current = this.reservations.get(getKey(added));
      if (current && !current.isLost) {
        await this.save([this.combine(added)]);
      }
      return 'reserved';
    });
  }

  /**
   * Records what became of some nonces with transactions for a request, which can no longer change. From then on only
   * what was spent counts: it is lost if the transaction reverted, and the reservation ends if none was mined. Those of
   * other requests end too if one was mined, since no other transaction with that nonce can be.
   * @param id - Undefined if the transactions are not for a request, such as those to the vault.
   * @returns The reservations that ended or were lost with this.
   */
  public recordFinal(
    id: Fr | undefined,
    nonces: (Pick<ExposureReservation, 'sender' | 'nonce'> & { outcome: FinalOutcome })[],
  ): Promise<(ExposureReservation & { final: 'displaced' | 'reverted' })[]> {
    return this.queue.put(async () => {
      const saved: ExposureReservation[] = [];
      const ended: (ExposureReservation & { final: 'displaced' | 'reverted' })[] = [];
      for (const { sender, nonce, outcome } of nonces) {
        if (outcome.type !== 'displaced') {
          const others = this.getOpen().filter(
            other => other.sender.equals(sender) && other.nonce === nonce && !(id && other.id.equals(id)),
          );
          ended.push(...others.map(other => ({ ...other, final: 'displaced' as const })));
        }
        const current = id && this.reservations.get(getKey({ id, sender, nonce }));
        if (!current || current.isLost || current.outcome === 'included') {
          continue;
        }
        if (outcome.type === 'displaced') {
          ended.push({ ...current, final: outcome.type });
          continue;
        }
        const isLost = outcome.type === 'reverted';
        const next = { ...current, amount: outcome.cost, outcome: outcome.type, isLost };
        saved.push(next);
        if (outcome.type === 'reverted') {
          ended.push({ ...next, final: outcome.type });
        }
      }
      const used = nonces.filter(nonce => !this.isNonceUsed(nonce));
      if (saved.length > 0 || ended.length > 0 || used.length > 0) {
        await this.change({ saved, deleted: ended.filter(({ final }) => final === 'displaced').map(getKey), used });
      }
      return ended;
    });
  }

  /** Records that a final L1 block uses a nonce of an account, whatever for. */
  public recordNonceUsed(used: Pick<ExposureReservation, 'sender' | 'nonce'>): Promise<void> {
    return this.queue.put(() => (this.isNonceUsed(used) ? Promise.resolve() : this.change({ used: [used] })));
  }

  /** Records that nothing was signed for a reservation. */
  public recordUnsigned(reservation: ExposureReservation): Promise<void> {
    return this.queue.put(async () => {
      const current = this.reservations.get(getKey(reservation));
      if (current?.outcome === 'unknown' && !current.isLost) {
        await this.save([{ ...current, outcome: 'unsigned' }]);
      }
    });
  }

  /** Frees what was reserved. Only for what was paid in a final L1 block, or for what was never signed. */
  public release(reservations: ExposureReservation[]): Promise<void> {
    return this.queue.put(() => this.change({ deleted: reservations.map(getKey) }));
  }

  /**
   * Marks what will not be paid. It still counts.
   * @returns Those that it marked, without the ones that ended or changed since they were read.
   */
  public lose(reservations: ExposureReservation[]): Promise<ExposureReservation[]> {
    return this.queue.put(async () => {
      const lost = reservations
        .filter(reservation => {
          const current = this.reservations.get(getKey(reservation));
          return current && !current.isLost && current.outcome === reservation.outcome;
        })
        .map(reservation => ({ ...reservation, isLost: true }));
      await this.save(lost);
      return lost;
    });
  }

  private refill(refillId: string): Promise<bigint> {
    const refills = this.store.openMap<string, boolean>('refills');
    return this.queue.put(async () => {
      if (await refills.hasAsync(refillId)) {
        return 0n;
      }
      const { lost } = this.getTotals();
      const keys = [...this.reservations].filter(([, { isLost }]) => isLost).map(([key]) => key);
      await this.change({ deleted: keys, also: () => refills.set(refillId, true) });
      return lost;
    });
  }

  /** Adds a transaction to the reservation that it shares, if there is one. */
  private combine(added: NewReservation): ExposureReservation {
    const current = this.reservations.get(getKey(added));
    return {
      ...added,
      amount: maxBigint(added.amount, current?.amount ?? 0n),
      fromMempool: added.fromMempool || (current?.fromMempool ?? false),
      outcome: 'unknown',
      isLost: current?.isLost ?? false,
    };
  }

  private save(saved: ExposureReservation[]): Promise<void> {
    return this.change({ saved });
  }

  /** Makes some changes, all of them together or none. */
  private async change({
    saved = [],
    deleted = [],
    used = [],
    also,
  }: {
    saved?: ExposureReservation[];
    /** Keys of the reservations to delete. */
    deleted?: string[];
    /** Nonces that are used for good. */
    used?: Pick<ExposureReservation, 'sender' | 'nonce'>[];
    /** Another change to save with these. */
    also?: () => Promise<unknown>;
  }): Promise<void> {
    const usedNonces = new Map<string, number>();
    for (const { sender, nonce } of used) {
      const key = sender.toString();
      usedNonces.set(key, Math.max(nonce, usedNonces.get(key) ?? this.usedNonces.get(key) ?? 0));
    }
    await this.store.transactionAsync(async () => {
      for (const reservation of saved) {
        await this.map.set(getKey(reservation), jsonStringify(reservation));
      }
      for (const key of deleted) {
        await this.map.delete(key);
      }
      for (const [sender, nonce] of usedNonces) {
        await this.usedNonceMap.set(sender, nonce);
      }
      await also?.();
    });
    for (const reservation of saved) {
      this.reservations.set(getKey(reservation), reservation);
    }
    for (const key of deleted) {
      this.reservations.delete(key);
    }
    for (const [sender, nonce] of usedNonces) {
      this.usedNonces.set(sender, nonce);
    }
  }
}

/** Ties a new record to an L1 chain, and checks the one of an existing record. */
async function bindToChain(store: AztecAsyncKVStore, l1ChainId: number): Promise<void> {
  const chain = store.openSingleton<number>('l1ChainId');
  const recorded = await store.transactionAsync(async () => {
    const current = await chain.getAsync();
    if (current === undefined) {
      await chain.set(l1ChainId);
    }
    return current ?? l1ChainId;
  });
  if (recorded !== l1ChainId) {
    throw new Error(
      `The record of what the relayer can lose is of L1 chain ${recorded}, and the node uses L1 chain ${l1ChainId}. ` +
        'Use another DATA_DIRECTORY for each L1 chain. Do not delete the record, since it has what was spent.',
    );
  }
}

function getKey({ id, sender, nonce }: Pick<ExposureReservation, 'id' | 'sender' | 'nonce'>): string {
  return `${sender}:${nonce}:${id}`;
}

/**
 * Adds up reservations. Those with the same account and nonce count once, since only one transaction can be mined. If
 * one is lost and nobody knows if its nonce was used, it counts by itself, so that nothing else uses what was lost.
 */
function computeTotal(reservations: ExposureReservation[]): bigint {
  const groups = Map.groupBy(reservations, reservation => {
    const { sender, nonce, isLost, outcome } = reservation;
    return isLost && outcome === 'unknown' ? getKey(reservation) : `${sender}:${nonce}`;
  });
  return sumBigint([...groups.values()].map(group => maxBigint(...group.map(({ amount }) => amount))));
}
