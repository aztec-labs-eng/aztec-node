import { maxBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import { uniqueBy } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { toArray } from '@aztec-labs/foundation/iterable';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import type { LoggerBindings } from '@aztec-labs/foundation/log';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import type { AztecAsyncKVStore, AztecAsyncMap } from '@aztec-labs/kv-store';
import { createDurableStore } from '@aztec-labs/node-lib/factories';
import type { NonceSpend } from '@aztec-labs/stdlib/interfaces/server';
import type { DataStoreConfig } from '@aztec-labs/stdlib/kv-store';
import { z } from 'zod';

/** Earlier versions gave it this name. With another one, what they reserved would not count. */
const IN_FLIGHT_STORE_NAME = 'relayer-exposure';
const IN_FLIGHT_STORE_SCHEMA_VERSION = 1;

export const RELEASE_REASONS = ['proven', 'unsigned', 'displaced', 'impossible'] as const;

/**
 * Why a reservation does not count any more:
 * - `proven`: its nonce was used, by its transaction as far as anybody knows, and L1 has a proof of its request.
 * - `unsigned`: nothing was signed.
 * - `displaced`: another transaction used the nonce.
 * - `impossible`: its nonce was used in the same way, and no L2 block can have its request any more.
 */
export type ReleaseReason = (typeof RELEASE_REASONS)[number];

/**
 * What L1 did with the transactions for a request with one nonce, as of the last L1 block that was compared:
 * - `pending`: one can still be mined, if any was signed.
 * - `mined`, `displaced`: one of them, or another transaction, used the nonce. An L1 reorg can undo it until it is final.
 * - `unknown`: a final block used the nonce, and the journal does not know if it was one of them. It also is the state of
 *   the reservations of earlier versions, which could forget it.
 */
export type SpendState =
  | { type: 'pending' }
  | { type: 'mined'; /** In wei. */ cost: bigint; isFinal: boolean }
  | { type: 'displaced'; isFinal: boolean }
  | { type: 'unknown' };

/** A root of the Outbox, by the number of checkpoints of its epoch that it covers. */
export type ProvenRoot = { epoch: number; numCheckpointsInEpoch: number; root: Fr };

/** What the transactions for a request can cost with one nonce of an account, of which one can be mined. */
export type InFlightReservation = {
  readonly id: Fr;
  readonly sender: EthAddress;
  readonly nonce: number;
  /** The most that they can cost, in wei. */
  readonly maxSpend: bigint;
  /** Whether any of them was signed before a block had the request. */
  readonly fromMempool: boolean;
  /** Last time at which an L2 block can include the request, in seconds. */
  readonly lastInclusion: bigint;
  /** When it was first reserved, in milliseconds. */
  readonly reservedAt: number;
  readonly spend: SpendState;
  /** The root that proved the request, if it is known. */
  readonly proof?: ProvenRoot;
  /** Unset while it counts. */
  readonly released?: ReleaseReason;
};

/** What to reserve for a transaction that is about to be signed. */
export type NewReservation = Omit<InFlightReservation, 'spend' | 'proof' | 'released'>;

/** What identifies a reservation. */
type ReservationKey = Pick<InFlightReservation, 'id' | 'sender' | 'nonce'>;

/** A reservation as it was read, and what to put in its place, or undefined to delete it. */
export type ReservationChange = { from: InFlightReservation; to: InFlightReservation | undefined };

/** Whether something could be reserved. If not, it is over the limit, or its nonce was used for good. */
export type ReserveResult = 'reserved' | 'over-limit' | 'nonce-used';

/** What the transactions of the prover with one nonce can cost, of which L1 can mine one. */
export type ProofReservation = NonceSpend & {
  /** When it was first recorded, in milliseconds. */
  readonly reservedAt: number;
};

/** Returns the first nonce of an account that some L1 block does not use. */
export type NonceReader = (sender: EthAddress) => Promise<number>;

/** How much is committed. */
export type InFlightTotals = {
  /** In wei. Can be over the limit, after a reorg or if the operator lowered it. */
  committed: bigint;
  /** When the oldest reservation that counts was made, in milliseconds. Unset if there is none. */
  oldestReservedAt?: number;
};

const SpendStateSchema: ZodFor<SpendState> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pending') }),
  z.object({ type: z.literal('mined'), cost: schemas.BigInt, isFinal: z.boolean() }),
  z.object({ type: z.literal('displaced'), isFinal: z.boolean() }),
  z.object({ type: z.literal('unknown') }),
]);

const reservationKeyFields = {
  id: schemas.Fr,
  sender: schemas.EthAddress,
  nonce: z.number().int().nonnegative(),
  fromMempool: z.boolean(),
  lastInclusion: schemas.BigInt,
};

const ReservationSchema: ZodFor<InFlightReservation> = z.object({
  ...reservationKeyFields,
  maxSpend: schemas.BigInt,
  reservedAt: z.number(),
  spend: SpendStateSchema,
  proof: optional(
    z.object({
      epoch: z.number().int().nonnegative(),
      numCheckpointsInEpoch: z.number().int().positive(),
      root: schemas.Fr,
    }),
  ),
  released: optional(z.enum(RELEASE_REASONS)),
});

const ProofReservationSchema: ZodFor<ProofReservation> = z.object({
  sender: schemas.EthAddress,
  nonce: z.number().int().nonnegative(),
  maxSpend: schemas.BigInt,
  reservedAt: z.number(),
});

/** A reservation of an earlier version, whose limit was for what was lost too. */
const LegacyReservationSchema = z
  .object({
    ...reservationKeyFields,
    amount: schemas.BigInt,
    outcome: z.enum(['unknown', 'unsigned', 'included', 'reverted']),
  })
  .transform(({ amount, outcome, ...reservation }): Omit<InFlightReservation, 'reservedAt'> => {
    const isMined = outcome === 'included' || outcome === 'reverted';
    return {
      ...reservation,
      maxSpend: amount,
      spend: isMined
        ? { type: 'mined', cost: amount, isFinal: true }
        : { type: outcome === 'unsigned' ? 'pending' : 'unknown' },
    };
  });

/**
 * Opens the record of what is in flight in the data directory. Throws if there is one that cannot be read, since an
 * empty one would allow to commit the whole limit again.
 */
export function openInFlightLedger(
  config: Omit<DataStoreConfig, 'rollupAddress'>,
  opts: Parameters<typeof InFlightLedger.open>[1],
  bindings?: LoggerBindings,
): Promise<InFlightLedger> {
  return createDurableStore(
    IN_FLIGHT_STORE_NAME,
    IN_FLIGHT_STORE_SCHEMA_VERSION,
    'The record of what the relayer has in flight',
    'the relayer would forget what its transactions can still cost',
    config,
    store => InFlightLedger.open(store, opts),
    bindings,
  );
}

/**
 * Durable record of what the executions of the relayer can cost, or did cost, until their requests are proven, and of what
 * the partial proofs of the node can cost. It is one for all the accounts and deployments of the relayer on an L1 chain,
 * since all of them spend the same ETH.
 *
 * What a proof can cost counts until L1 uses its nonce, whatever used it and whether or not anybody pays for it. Nothing
 * else is recorded about that, so a reorg that takes the nonce back makes it count again.
 *
 * Every change is on disk before it has any effect, and one that fails leaves everything as it was. The ledger does not
 * decide what is released. It keeps what was released until it is told to delete it, since an L1 reorg can bring it back.
 */
export class InFlightLedger {
  private readonly reservations = new Map<string, InFlightReservation>();
  /** What the prover signed, also what L1 already mined, until that is final. */
  private readonly proofs = new Map<string, ProofReservation>();
  /** The first unused nonce of the accounts of those, the last time that it was read. Until then, all of theirs count. */
  private readonly unusedNonces = new Map<string, number>();
  /** What is about to be signed for proofs. Only in memory, since nobody has it before it is recorded. */
  private readonly held = new Set<NonceSpend[]>();
  /** Keeps changes from interleaving, since each depends on the total that the previous one left. */
  private readonly queue = new SerialQueue();

  private constructor(
    private readonly store: AztecAsyncKVStore,
    private readonly map: AztecAsyncMap<string, string>, // key: account, nonce and request ID, value: JSON
    private readonly proofMap: AztecAsyncMap<string, string>, // key: account and nonce, value: JSON
    private readonly limit: bigint | undefined,
  ) {
    this.queue.start();
  }

  /**
   * Reads what is reserved. Takes over the reservations of earlier versions, also what they counted as lost.
   * @param opts.limit - Most that can be committed at once, in wei. Unset if there is no limit.
   * @param opts.now - In milliseconds.
   * @throws If the record is of another L1 chain, where the same nonces are for other transactions.
   */
  public static async open(
    store: AztecAsyncKVStore,
    { limit, l1ChainId, now }: { limit?: bigint; l1ChainId: number; now: number },
  ): Promise<InFlightLedger> {
    const chain = store.openSingleton<number>('l1ChainId');
    const recorded = await chain.getAsync();
    if (recorded !== undefined && recorded !== l1ChainId) {
      throw new Error(
        `The record of what the relayer has in flight is of L1 chain ${recorded}, and the node uses L1 chain ` +
          `${l1ChainId}. Use another DATA_DIRECTORY for each L1 chain. Do not delete the record, since it has what was spent.`,
      );
    }
    const [map, proofMap] = [store.openMap<string, string>('reservations'), store.openMap<string, string>('proofs')];
    const ledger = new InFlightLedger(store, map, proofMap, limit);
    for (const [key, value] of await toArray(proofMap.entriesAsync())) {
      ledger.proofs.set(key, jsonParseWithSchema(value, ProofReservationSchema));
    }
    const migrated: InFlightReservation[] = [];
    for (const [key, value] of await toArray(ledger.map.entriesAsync())) {
      if ('spend' in JSON.parse(value)) {
        ledger.reservations.set(key, jsonParseWithSchema(value, ReservationSchema));
      } else {
        migrated.push({ ...LegacyReservationSchema.parse(JSON.parse(value)), reservedAt: now });
      }
    }
    // Only now that everything could be read, since a record that cannot be opened must not change.
    await store.transactionAsync(async () => {
      await chain.set(l1ChainId);
      await ledger.change(migrated, []);
    });
    return ledger;
  }

  /** Waits for the changes in progress and closes the database. */
  public async close(): Promise<void> {
    await this.queue.end();
    await this.store.close();
  }

  /** @param opts.countsReleased - Whether to count the reservations that were released too. */
  public getTotals({ countsReleased = false } = {}): InFlightTotals {
    const counted = this.getAll().filter(item => countsReleased || isCounted(item));
    const times = [...counted, ...this.getOpenProofs()].map(({ reservedAt }) => reservedAt);
    return {
      committed: computeCommitted(counted, this.getProofSpend()),
      oldestReservedAt: times.length > 0 ? Math.min(...times) : undefined,
    };
  }

  /** Returns all the reservations, also those that were released and that a reorg could bring back. */
  public getAll(): InFlightReservation[] {
    return [...this.reservations.values()];
  }

  public get(key: ReservationKey): InFlightReservation | undefined {
    return this.reservations.get(getKey(key));
  }

  /**
   * Reserves the cost of a transaction. If there is a reservation for the same request, account and nonce, it goes up
   * to the highest of both. Changes nothing if it cannot.
   */
  public reserve(added: NewReservation): Promise<ReserveResult> {
    return this.queue.put(async () => {
      const result = this.checkReserve(added);
      if (result === 'reserved') {
        await this.change([this.combine(added)], []);
      }
      return result;
    });
  }

  /**
   * Counts some transactions that are about to be signed as if they were in flight, until what this returns is disposed.
   * They can be the ones of executions or proofs that are then recorded, which do not count twice.
   * @param opts.countsReleased - Whether to count the reservations that were released too, since a reorg can have brought
   *   them back.
   * @returns Undefined if they do not fit together.
   */
  public hold(spends: NonceSpend[], { countsReleased = false } = {}): Promise<Disposable | undefined> {
    return this.queue.put(() => {
      const counted = this.getAll().filter(item => countsReleased || isCounted(item));
      const others = this.getProofSpend();
      const next = computeCommitted(counted, [...others, ...spends]);
      if (!this.isWithinLimit(next, computeCommitted(counted, others))) {
        return undefined;
      }
      // Not the array of the caller, which can be the same for two of these.
      const held = [...spends];
      this.held.add(held);
      return { [Symbol.dispose]: () => void this.held.delete(held) };
    });
  }

  /** Records what the prover signed, whatever the limit is. For a nonce that has something, the highest of both stays. */
  public recordProofs(added: ProofReservation[]): Promise<void> {
    return this.queue.put(async () => {
      const changed = new Map<string, ProofReservation>();
      for (const item of added) {
        const key = getNonceKey(item);
        const current = changed.get(key) ?? this.proofs.get(key);
        if (!current || current.maxSpend < item.maxSpend) {
          changed.set(key, { ...item, reservedAt: current?.reservedAt ?? item.reservedAt });
        }
      }
      if (changed.size === 0) {
        return;
      }
      await this.store.transactionAsync(async () => {
        for (const [key, item] of changed) {
          await this.proofMap.set(key, jsonStringify(item));
        }
      });
      changed.forEach((item, key) => this.proofs.set(key, item));
    });
  }

  /** Reads which nonces of the prover L1 has used, whose proofs do not count, and which not, whose proofs do. */
  public syncProofs(readNonce: NonceReader): Promise<void> {
    return this.queue.put(async () => {
      const nonces = await readNonces([...this.proofs.values()], readNonce);
      nonces.forEach((nonce, sender) => this.unusedNonces.set(sender, nonce));
    });
  }

  /** Deletes the proofs that do not count and whose nonces a final L1 block has used, so that no reorg brings them back. */
  public forgetFinalProofs(readFinalNonce: NonceReader): Promise<void> {
    return this.queue.put(async () => {
      const used = [...this.proofs.values()].filter(item => !this.isOpenProof(item));
      const nonces = await readNonces(used, readFinalNonce);
      const keys = used.filter(({ sender, nonce }) => nonce < nonces.get(sender.toString())!).map(getNonceKey);
      if (keys.length === 0) {
        return;
      }
      await this.store.transactionAsync(async () => {
        for (const key of keys) {
          await this.proofMap.delete(key);
        }
      });
      keys.forEach(key => this.proofs.delete(key));
    });
  }

  /** Returns what `reserve` would do now. */
  public checkReserve(added: NewReservation): ReserveResult {
    const { spend } = this.get(added) ?? {};
    if (spend && 'isFinal' in spend && spend.isFinal) {
      return 'nonce-used';
    }
    if (this.limit === undefined) {
      return 'reserved';
    }
    const spends = this.getProofSpend();
    const all = this.getAll().filter(isCounted);
    const others = all.filter(other => getKey(other) !== getKey(added));
    const next = computeCommitted([...others, this.combine(added)], spends);
    return this.isWithinLimit(next, computeCommitted(all, spends)) ? 'reserved' : 'over-limit';
  }

  /** Whether the total can go from one amount to another. What does not add anything fits, even over the limit. */
  private isWithinLimit(next: bigint, current: bigint): boolean {
    return this.limit === undefined || next <= this.limit || next <= current;
  }

  /** Returns what the proofs can cost, with what is about to be signed. */
  private getProofSpend(): NonceSpend[] {
    return [...this.getOpenProofs(), ...[...this.held].flat()];
  }

  /** Returns what the prover signed and L1 can still mine. */
  private getOpenProofs(): ProofReservation[] {
    return [...this.proofs.values()].filter(item => this.isOpenProof(item));
  }

  private isOpenProof({ sender, nonce }: ProofReservation): boolean {
    return nonce >= (this.unusedNonces.get(sender.toString()) ?? 0);
  }

  /** Adds reservations for transactions that were signed without one, whatever the limit is. */
  public adopt(reservations: NewReservation[]): Promise<void> {
    return this.queue.put(() =>
      this.change(
        reservations.filter(added => !this.get(added)).map(added => this.combine(added)),
        [],
      ),
    );
  }

  /**
   * Replaces or deletes reservations, all of them together or none.
   * @returns The changes that it made, without those of reservations that changed since they were read.
   */
  public update(changes: ReservationChange[]): Promise<ReservationChange[]> {
    return this.queue.put(async () => {
      const valid = changes.filter(({ from }) => this.get(from) === from);
      const saved = valid.flatMap(({ to }) => (to ? [to] : []));
      const deleted = valid.filter(({ to }) => !to).map(({ from }) => getKey(from));
      await this.change(saved, deleted);
      return valid;
    });
  }

  /** Adds a transaction to the reservation that it shares, if there is one. */
  private combine(added: NewReservation): InFlightReservation {
    const current = this.get(added);
    return {
      ...added,
      maxSpend: maxBigint(added.maxSpend, current?.maxSpend ?? 0n),
      fromMempool: added.fromMempool || (current?.fromMempool ?? false),
      reservedAt: current?.reservedAt ?? added.reservedAt,
      spend: { type: 'pending' },
      proof: current?.proof,
    };
  }

  private async change(saved: InFlightReservation[], deleted: string[]): Promise<void> {
    if (saved.length === 0 && deleted.length === 0) {
      return;
    }
    await this.store.transactionAsync(async () => {
      for (const reservation of saved) {
        await this.map.set(getKey(reservation), jsonStringify(reservation));
      }
      for (const key of deleted) {
        await this.map.delete(key);
      }
    });
    saved.forEach(reservation => this.reservations.set(getKey(reservation), reservation));
    deleted.forEach(key => this.reservations.delete(key));
  }
}

function getKey({ id, sender, nonce }: ReservationKey): string {
  return `${sender}:${nonce}:${id}`;
}

function getNonceKey({ sender, nonce }: Pick<NonceSpend, 'sender' | 'nonce'>): string {
  return `${sender}:${nonce}`;
}

/** Reads the first unused nonce of each account of some transactions. Rejects if one cannot be read. */
async function readNonces(items: Pick<NonceSpend, 'sender'>[], read: NonceReader): Promise<Map<string, number>> {
  const senders = uniqueBy(
    items.map(({ sender }) => sender),
    String,
  );
  return new Map(
    await Promise.all(senders.map(async (sender): Promise<[string, number]> => [`${sender}`, await read(sender)])),
  );
}

export function isCounted({ released }: InFlightReservation): boolean {
  return released === undefined;
}

/** Returns what a reservation counts, in wei: the most that it can cost, or what it did cost once that is known. */
export function getAmount({ spend, maxSpend }: InFlightReservation): bigint {
  return spend.type === 'mined' ? spend.cost : maxSpend;
}

/**
 * Adds up reservations and what proofs can cost. Those with the same account and nonce count once, at the highest, since
 * only one transaction can be mined.
 */
function computeCommitted(reservations: InFlightReservation[], spends: NonceSpend[]): bigint {
  const all = [
    ...reservations.map(item => ({ sender: item.sender, nonce: item.nonce, amount: getAmount(item) })),
    ...spends.map(({ sender, nonce, maxSpend: amount }) => ({ sender, nonce, amount })),
  ];
  const groups = Map.groupBy(all, getNonceKey);
  return sumBigint([...groups.values()].map(group => maxBigint(...group.map(({ amount }) => amount))));
}
