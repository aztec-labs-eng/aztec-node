import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';
import type { Buffer } from 'buffer';
import { randomBytes } from 'crypto';
import { rmSync } from 'fs';
import { type FileHandle, mkdir, open, readFile, rename } from 'fs/promises';
import { hostname } from 'os';
import { join } from 'path';
import type { Hex } from 'viem';
import { z } from 'zod';

import { LiveTestError } from './errors.js';
import { LIVE_APP_NAMES, type LiveAppName, type LiveRun, liveRunSchema } from './run.js';

const JOURNAL_VERSION = 1;
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIRECTORY_MODE = 0o700;

/** What a journal is for. It never changes, since the addresses of all the contracts depend on it. */
export type LiveConfig = {
  l1ChainId: number;
  rollup: EthAddress;
  rollupVersion: number;
  ledger: AztecAddress;
  vault: EthAddress;
  /** The account that sends all the L1 transactions, and owns the L1 contracts of the tests. */
  l1Account: EthAddress;
  /** The account that sends all the L2 transactions, and the only one that the apps obey. */
  l2Account: AztecAddress;
  /** The L1 account that gets the test tokens of the sweeps and the exits. */
  recipient: EthAddress;
  /** The L1 account that gets the AZTEC that the apps withdraw. */
  recovery: EthAddress;
  /** Host name of the server of the tests. */
  serverHost: string;
  /** Host name that no relayer has to accept. */
  unlistedHost: string;
  salt: Fr;
};

/** An L1 transaction that was signed. Only one of an operation can ever have an effect. */
export type L1Attempt = {
  hash: Hex;
  nonce: number;
  /** The most that it can cost, in wei. */
  maxCost: bigint;
  /** What it cost, once it is in a block. */
  cost?: bigint;
};

/** An L2 transaction that was proven. */
export type L2Attempt = {
  hash: TxHash;
  /** Last timestamp of a block that can include it. */
  expiresAt: bigint;
  /** Block that it was built on. It cannot be included in a chain without that block. */
  anchorBlockHash: BlockHash;
};

/** Where an operation took effect. */
type Inclusion = {
  hash: Hex;
  blockNumber: bigint;
  /** Whether the block can still leave the chain. */
  isFinal: boolean;
};

/** Something to do once on L1, whatever happens to its transactions. */
export type L1Operation = {
  chain: 'l1';
  to: EthAddress;
  data: Hex;
  /** AZTEC that it takes from the account. */
  aztec: bigint;
  attempts: L1Attempt[];
  included?: Inclusion;
};

/** Something to do once on L2, whatever happens to its transactions. */
export type L2Operation = {
  chain: 'l2';
  /** All that decides what the transaction does. */
  content: string;
  attempts: L2Attempt[];
  included?: Inclusion;
};

type LiveOperation = L1Operation | L2Operation;

/** A withdrawal of an app from the ledger to the recovery account. */
export type LiveWithdrawal = { app: LiveAppName; salt: Fr; amount: bigint };

type JournalState = {
  version: number;
  config: LiveConfig;
  /** Unset until the setup knows that its account is right. */
  apps?: LiveAppAddresses;
  operations: Record<string, LiveOperation>;
  runs: LiveRun[];
  withdrawals: LiveWithdrawal[];
};

const hexSchema = schemas.HexStringWith0x;

const inclusionSchema = z.object({ hash: hexSchema, blockNumber: schemas.BigInt, isFinal: z.boolean() });

const operationSchema = z.discriminatedUnion('chain', [
  z.object({
    chain: z.literal('l1'),
    to: schemas.EthAddress,
    data: hexSchema,
    aztec: schemas.BigInt,
    attempts: z.array(
      z.object({ hash: hexSchema, nonce: z.number(), maxCost: schemas.BigInt, cost: optional(schemas.BigInt) }),
    ),
    included: optional(inclusionSchema),
  }),
  z.object({
    chain: z.literal('l2'),
    content: z.string(),
    attempts: z.array(z.object({ hash: TxHash.schema, expiresAt: schemas.BigInt, anchorBlockHash: BlockHash.schema })),
    included: optional(inclusionSchema),
  }),
]);

/** Where each app is on L2. */
export type LiveAppAddresses = Record<LiveAppName, AztecAddress>;

const configSchema: ZodFor<LiveConfig> = z.object({
  l1ChainId: z.number(),
  rollup: schemas.EthAddress,
  rollupVersion: z.number(),
  ledger: AztecAddress.schema,
  vault: schemas.EthAddress,
  l1Account: schemas.EthAddress,
  l2Account: AztecAddress.schema,
  recipient: schemas.EthAddress,
  recovery: schemas.EthAddress,
  serverHost: z.string(),
  unlistedHost: z.string(),
  salt: schemas.Fr,
});

const journalSchema = z.object({
  version: z.literal(JOURNAL_VERSION),
  config: configSchema,
  apps: optional(z.record(z.enum(LIVE_APP_NAMES), AztecAddress.schema)),
  operations: z.record(z.string(), operationSchema),
  runs: z.array(liveRunSchema),
  withdrawals: z.array(z.object({ app: z.enum(LIVE_APP_NAMES), salt: schemas.Fr, amount: schemas.BigInt })),
}) as ZodFor<JournalState>;

/**
 * The record of all that a live test does, in a directory that only one process can use at a time. What sends a
 * transaction saves it here first, so that a process that stops at any point can go on without doing anything twice. It
 * never has keys.
 */
export class LiveJournal {
  private constructor(
    private readonly directory: string,
    private readonly unlock: (() => void) | undefined,
    private state: JournalState,
  ) {}

  /** Opens the journal of a deployment, or makes a new one, which is only on disk after something is saved. */
  public static async create(directory: string, config: LiveConfig): Promise<LiveJournal> {
    await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    return await this.withLock(directory, async unlock => {
      const state = await readState(directory);
      const empty = { version: JOURNAL_VERSION, config, operations: {}, runs: [], withdrawals: [] };
      const journal = new LiveJournal(directory, unlock, state ?? empty);
      const changed = Object.keys(config).filter(key => {
        const name = key as keyof LiveConfig;
        return state && jsonStringify(state.config[name]) !== jsonStringify(config[name]);
      });
      if (changed.length > 0) {
        throw new LiveTestError(
          'journal',
          `The journal in ${directory} is for something else. Use another directory, or the same values as before: ` +
            changed.join(', '),
        );
      }
      return journal;
    });
  }

  /** Opens a journal. */
  public static async open(directory: string): Promise<LiveJournal> {
    return await this.withLock(directory, async unlock => {
      return new LiveJournal(directory, unlock, await readExistingState(directory));
    });
  }

  /** Opens a journal only to read it, also while another process uses it. What would change it fails. */
  public static async openToRead(directory: string): Promise<LiveJournal> {
    return new LiveJournal(directory, undefined, await readExistingState(directory));
  }

  private static async withLock(
    directory: string,
    openJournal: (unlock: () => void) => Promise<LiveJournal>,
  ): Promise<LiveJournal> {
    const unlock = await lock(directory);
    try {
      return await openJournal(unlock);
    } catch (err) {
      unlock();
      throw err;
    }
  }

  /** Saves the journal, so that its directory is only for this deployment and these apps from now on. */
  public async save(apps: LiveAppAddresses): Promise<void> {
    await this.write({ ...this.state, apps: this.state.apps ?? apps });
  }

  /** The apps that the setup deployed. Another version of the tests computes other addresses. */
  public get apps(): LiveAppAddresses {
    if (!this.state.apps) {
      throw new LiveTestError('journal', 'The journal does not have the addresses of the apps.');
    }
    return this.state.apps;
  }

  /** Lets another process use the journal. */
  public close(): void {
    this.unlock?.();
  }

  public get config(): LiveConfig {
    return this.state.config;
  }

  public get runs(): readonly LiveRun[] {
    return this.state.runs;
  }

  /** All that were ever asked for, whether or not L2 has them. */
  public get withdrawals(): readonly LiveWithdrawal[] {
    return this.state.withdrawals;
  }

  public get operations(): readonly [name: string, operation: LiveOperation][] {
    return Object.entries(this.state.operations);
  }

  public getL1Operation(name: string): L1Operation | undefined {
    const operation = this.getOperation(name);
    return operation?.chain === 'l1' ? operation : undefined;
  }

  public getL2Operation(name: string): L2Operation | undefined {
    const operation = this.getOperation(name);
    return operation?.chain === 'l2' ? operation : undefined;
  }

  /** Saves an operation, instead of the one with the same name. */
  public async saveOperation(name: string, operation: LiveOperation): Promise<void> {
    await this.write({ ...this.state, operations: { ...this.state.operations, [name]: operation } });
  }

  /** Saves a run, instead of the one with the same ID. */
  public async saveRun(run: LiveRun): Promise<void> {
    const isNew = !this.state.runs.some(({ id }) => id === run.id);
    const runs = isNew ? [...this.state.runs, run] : this.state.runs.map(other => (other.id === run.id ? run : other));
    await this.write({ ...this.state, runs });
  }

  public async addWithdrawal(withdrawal: LiveWithdrawal): Promise<void> {
    await this.write({ ...this.state, withdrawals: [...this.state.withdrawals, withdrawal] });
  }

  /** Saves the bytes of a transaction. */
  public async saveTransaction(hash: string, bytes: Buffer): Promise<void> {
    await mkdir(join(this.directory, 'transactions'), { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    await writeAtomically(this.getTransactionPath(hash), bytes);
  }

  public readTransaction(hash: string): Promise<Buffer> {
    return readFile(this.getTransactionPath(hash));
  }

  /** Saves the report of a run, and returns the path of its file. */
  public async saveReport(name: string, json: string): Promise<string> {
    const directory = join(this.directory, 'reports');
    await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    const path = join(directory, `${name}.json`);
    await writeAtomically(path, json);
    return path;
  }

  private getOperation(name: string): LiveOperation | undefined {
    return Object.hasOwn(this.state.operations, name) ? this.state.operations[name] : undefined;
  }

  private getTransactionPath(hash: string): string {
    return join(this.directory, 'transactions', hash);
  }

  private async write(state: JournalState): Promise<void> {
    if (!this.unlock) {
      throw new LiveTestError('journal', 'The journal was opened only to read it, so nothing can be sent.');
    }
    await writeAtomically(getJournalPath(this.directory), jsonStringify(state, true));
    this.state = state;
  }
}

function getJournalPath(directory: string): string {
  return join(directory, 'journal.json');
}

async function readExistingState(directory: string): Promise<JournalState> {
  const state = await readState(directory);
  if (!state) {
    throw new LiveTestError('journal', `There is no journal in ${directory}. Run the setup first.`);
  }
  return state;
}

async function readState(directory: string): Promise<JournalState | undefined> {
  const path = getJournalPath(directory);
  let json: string;
  try {
    json = await readFile(path, 'utf8');
  } catch (err) {
    if (isErrorWithCode(err, 'ENOENT')) {
      return undefined;
    }
    throw err;
  }
  try {
    return jsonParseWithSchema(json, journalSchema);
  } catch (err) {
    throw new LiveTestError('journal', `Cannot read ${path}, so nothing was sent. Do not delete it.`, { cause: err });
  }
}

/** For a person to tell if the process still runs. */
type LockOwner = { pid: number; host: string; startedAt: string };

const lockOwnerSchema: ZodFor<LockOwner> = z.object({ pid: z.number(), host: z.string(), startedAt: z.string() });

/** Takes the lock of a directory. It never takes the one of another process, which can be in another container. */
async function lock(directory: string): Promise<() => void> {
  const path = join(directory, 'lock');
  let file: FileHandle;
  try {
    file = await open(path, 'wx', PRIVATE_FILE_MODE);
  } catch (err) {
    if (isErrorWithCode(err, 'EEXIST')) {
      const { data: owner } = lockOwnerSchema.safeParse(
        await readFile(path, 'utf8')
          .then(JSON.parse)
          .catch(() => null),
      );
      const who = owner
        ? `It is process ${owner.pid} on host ${owner.host}, since ${owner.startedAt}`
        : 'The lock does not say which';
      throw new LiveTestError(
        'journal',
        `Another process uses the journal, or was killed while it did. ${who}. If it does not run any more, delete ${path}.`,
      );
    }
    if (isErrorWithCode(err, 'ENOENT')) {
      throw new LiveTestError('journal', `There is no journal in ${directory}. Run the setup first.`);
    }
    throw err;
  }
  try {
    const owner: LockOwner = { pid: process.pid, host: hostname(), startedAt: new Date().toISOString() };
    await file.writeFile(jsonStringify(owner));
  } catch (err) {
    rmSync(path, { force: true });
    throw err;
  } finally {
    await file.close();
  }
  let isLocked = true;
  const unlock = () => {
    // After the first time, the lock can be the one of another process.
    if (!isLocked) {
      return;
    }
    isLocked = false;
    process.off('exit', unlock);
    rmSync(path, { force: true });
  };
  process.once('exit', unlock);
  return unlock;
}

/** Replaces a file so that it always has either all the old contents or all the new ones, also after a power cut. */
async function writeAtomically(path: string, contents: string | Buffer): Promise<void> {
  // Several processes can save the same report.
  const temporaryPath = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  const file = await open(temporaryPath, 'w', PRIVATE_FILE_MODE);
  try {
    await file.writeFile(contents);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporaryPath, path);
  // The new name also has to be on disk.
  const directory = await open(join(path, '..'), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function isErrorWithCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === code;
}
