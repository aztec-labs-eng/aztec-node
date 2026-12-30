import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { compact } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import type { LogFn } from '@aztec-labs/foundation/log';
import {
  type CreditRecovery,
  type FundingResult,
  type L2Sender,
  RelayClient,
  type RelayL1Wallet,
  type SettlementResult,
  type UnknownDepositReason,
} from '@aztec-labs/relay-client';
import { findKnownDeployment } from '@aztec-labs/relay-deployment';
import {
  type RelayDeployment,
  type RelayDepositRecord,
  type RelayManifest,
  type RelayRequestDraft,
  type RelayRequestRecord,
  createRelayRequestRecord,
  parseRelayDepositRecord,
  parseRelayRequestDraft,
  serializeRelayDepositRecord,
} from '@aztec-labs/relay-lib';
import type { AppBalance, RelayRequestStatus } from '@aztec-labs/relay-lib/client';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { readFile, readdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { type Hex, formatEther } from 'viem';

import { atomicUpdateFile } from '../../utils/commands.js';
import {
  type SignerOptions,
  createNodeClient,
  getReadingClient,
  getSigningClient,
  readManifestFile,
  withSafeErrors,
} from './shared.js';

/** Exit codes, which scripts use. They are the ones of the commands for withdrawals. */
const EXIT_CODES = { done: 0, failed: 1, waiting: 2, mismatch: 3, unknown: 4 } as const;

type Outcome = keyof typeof EXIT_CODES;

/** What to report of several things that did not end in the same way, from the first of these that there is. */
const OUTCOMES_BY_IMPORTANCE: Outcome[] = ['failed', 'unknown', 'mismatch', 'waiting', 'done'];

type CommandOptions = Partial<SignerOptions> & {
  l1RpcUrls: string[];
  nodeUrl: string;
  manifest?: string;
  vault?: EthAddress;
  fromBlock?: bigint;
  json?: boolean;
  dryRun?: boolean;
  /** Key of the L2 account that delivers credits. */
  secretKey?: string;
  sponsoredFpc?: boolean;
  /** How long to wait, in seconds. */
  timeout?: number;
  log: LogFn;
};

type Session = {
  relay: RelayClient;
  /** Empty without an L2 key. */
  sender: Partial<L2Sender>;
  /** Tells what happens to the person who runs a command, and nothing to scripts that read its JSON. */
  log: LogFn;
};

/** Deposits AZTEC for an app and delivers it, or goes on with a deposit. */
export function fund(
  options: CommandOptions & { app?: AztecAddress; amount?: bigint; resume?: string; depositTx?: Hex; save?: string },
): Promise<void> {
  return withSafeErrors(async () => {
    const { app, amount, resume, depositTx, dryRun, timeout: timeoutS } = options;
    const saved = resume === undefined ? undefined : await parseRelayDepositRecord(await readFile(resume, 'utf8'));
    const isNew = !saved && !depositTx;
    if (isNew && (!app || !amount)) {
      throw new Error('Pass --app and --amount to make a deposit, or --resume or --deposit-tx to go on with one.');
    }
    await withClient(options, { deployment: saved?.deployment, needsL1: isNew }, async ({ relay, sender, log }) => {
      const target = app ?? saved?.app;
      if (target) {
        log(describeTarget(relay, target));
      }
      if (dryRun) {
        const { spendable } = await relay.getAppBalance(app!);
        log(`This would deposit ${formatAmount(amount!)}. The app can spend ${formatAmount(spendable)} now.`);
        report(options, { app, deposit: amount, spendable }, 'done');
        return;
      }
      // The hash finds a deposit that is in a block without a file.
      const path = options.save ?? resume ?? (isNew ? `relay-deposit-${Date.now()}.json` : undefined);
      const save = path === undefined ? undefined : makeDepositStore(path, path === resume, log);
      const settings = compact({ ...sender, save, timeoutS });
      const result = isNew
        ? await relay.fundApp(app!, amount!, settings)
        : await relay.resumeFunding(saved ?? { txHash: depositTx! }, settings);
      const { record, ...shown } = result;
      log(describeFunding(result, path));
      const { app: funded, amount: deposit, txHash: transactionHash } = record;
      report(options, { app: funded, deposit, transactionHash, file: path, ...shown }, getFundingOutcome(result));
    });
  });
}

/** Prints where the AZTEC of an app is. */
export function printAppBalance(options: CommandOptions & { app: AztecAddress; requests?: string }): Promise<void> {
  return withSafeErrors(async () => {
    const { app, fromBlock, requests: directory } = options;
    const saved = directory === undefined ? undefined : await readRequests(await listRequests(directory));
    await withClient(options, { deployment: saved?.[0]?.record.deployment }, async ({ relay, log }) => {
      const { found: requests, missing = [] } = saved ? await findSavedRequests(relay, saved) : {};
      const balance = await relay.getAppBalance(app, compact({ fromBlock, requests }));
      log(describeTarget(relay, app));
      log(describeBalance(balance));
      // The ledger took nothing for a request that no block has.
      const lost = missing.filter(({ reason }) => reason === 'history-unavailable');
      lost.forEach(request => log(describeMissing(request)));
      const isKnown = balance.inTransit && !balance.reserved?.unknown.length && lost.length === 0;
      report(options, { app, ...balance, missing }, isKnown ? 'done' : 'unknown');
    });
  });
}

/** Prints how a request is, or all the ones of an L2 transaction. */
export function printRequestStatus(options: CommandOptions & { request?: string; txHash?: TxHash }): Promise<void> {
  return withSafeErrors(async () => {
    const { request, txHash } = options;
    if (request === undefined && !txHash) {
      throw new Error('Pass the file of a request with --request, or the hash of its L2 transaction with --tx-hash.');
    }
    const saved = request === undefined ? [] : await readRequests([request]);
    await withClient(options, { deployment: saved[0]?.record.deployment }, async ({ relay, log }) => {
      let records: RelayRequestRecord[] = [];
      let isLost = false;
      if (txHash) {
        const result = await relay.findRequestsByTxHash(txHash);
        records = result.status === 'found' ? result.records : [];
        isLost = result.status === 'history-unavailable';
      } else {
        const { found, missing } = await findSavedRequests(relay, saved);
        records = found;
        isLost = missing.some(({ reason }) => reason === 'history-unavailable');
      }
      const statuses = await Promise.all(records.map(record => relay.getRequestStatus(record)));
      statuses.forEach(status => log(describeRequest(status)));
      if (statuses.length === 0) {
        log(
          isLost
            ? 'The transaction is in an L2 block, and the node does not have what it did. Try with another node.'
            : 'L2 has no such request in a block. Its transaction is in the mempool, or was dropped, or made no request.',
        );
      }
      const outcomes = statuses.map(getRequestOutcome);
      report(options, { requests: statuses }, statuses.length === 0 ? 'unknown' : pickOutcome(outcomes));
    });
  });
}

/** Sends to an app what the vault owes it, and delivers what the vault sent it. */
export function recoverCredits(options: CommandOptions & { app: AztecAddress }): Promise<void> {
  return withSafeErrors(() =>
    withClient(options, {}, async ({ relay, sender, log }) => {
      const { app, dryRun, fromBlock, timeout: timeoutS } = options;
      log(describeTarget(relay, app));
      const credits = await relay.recoverCredits(app, compact({ ...sender, dryRun, fromBlock, timeoutS }));
      log(describeCredits(credits, options));
      report(options, { app, credits }, getCreditsOutcome(credits, options));
    }),
  );
}

/** Settles requests from their files. */
export function settle(options: CommandOptions & { request: string[] }): Promise<void> {
  return withSafeErrors(async () => {
    const { request: paths, dryRun } = options;
    const saved = await readRequests(paths);
    await withClient(options, { deployment: saved[0].record.deployment, needsL1: true }, async ({ relay, log }) => {
      const { found, missing } = await findSavedRequests(relay, saved);
      for (const app of new Map(found.map(({ core }) => [core.app.toString(), core.app])).values()) {
        log(describeTarget(relay, app));
      }
      missing.forEach(path => log(describeMissing(path)));
      const settlements = await relay.settle(found, { dryRun });
      settlements.forEach(result => log(describeSettlement(result)));
      const outcomes = settlements.map(getSettlementOutcome);
      report(options, { settlements, missing }, pickOutcome([...outcomes, ...missing.map(getMissingOutcome)]));
    });
  });
}

/** Settles the requests of an app, and brings to its balance all that comes back. */
export function recoverFunds(options: CommandOptions & { app: AztecAddress; requests: string }): Promise<void> {
  return withSafeErrors(async () => {
    const { app, requests: directory, dryRun, fromBlock, timeout: timeoutS } = options;
    const saved = await readRequests(await listRequests(directory));
    const known = { deployment: saved[0]?.record.deployment, needsL1: true };
    await withClient(options, known, async ({ relay, sender, log }) => {
      log(describeTarget(relay, app));
      const { found: requests, missing } = await findSavedRequests(relay, saved);
      missing.forEach(path => log(describeMissing(path)));
      const settings = compact({ ...sender, dryRun, fromBlock, timeoutS });
      const { settlements, credits, estimate } = await relay.recoverFunds(app, { ...settings, requests });
      settlements.forEach(result => log(describeSettlement(result)));
      log(describeCredits(credits, options));
      if (estimate) {
        const { recovered, gas, cost } = estimate;
        log(
          `This would recover ${formatAmount(recovered)}. It would take at most ${gas} gas, now ${formatEther(cost)} ETH.`,
        );
      }
      const outcomes = [
        ...settlements.map(getSettlementOutcome),
        ...missing.map(getMissingOutcome),
        getCreditsOutcome(credits, options),
      ];
      report(options, { app, settlements, credits, estimate, missing }, pickOutcome(outcomes));
    });
  });
}

/**
 * Connects to the deployment that the options name, or to the one of what was saved if this release knows it.
 * @param needsL1 - Whether the command cannot do anything without an L1 account.
 */
async function withClient(
  options: CommandOptions,
  { deployment, needsL1 = false }: { deployment?: RelayDeployment; needsL1?: boolean },
  run: (session: Session) => Promise<void>,
): Promise<void> {
  const { nodeUrl, dryRun, secretKey, sponsoredFpc, log } = options;
  const manifest = await findManifest(options, deployment);
  const l1Client = await getL1Client(options, manifest.l1ChainId, needsL1);
  const node = createNodeClient(nodeUrl);
  const tell: LogFn = options.json ? () => {} : log;
  if (dryRun || !secretKey) {
    await run({ relay: await RelayClient.create({ node, l1Client, manifest }), sender: {}, log: tell });
    return;
  }
  // Only here, since the wallet takes long to load.
  const { withL2Account } = await import('./l2_account.js');
  await withL2Account(node, { secretKey, sponsoredFpc }, async (wallet, from, fee) => {
    const relay = await RelayClient.create({ node, l1Client, manifest, wallet });
    await run({ relay, sender: { from, fee }, log: tell });
  });
}

async function getL1Client(
  { l1RpcUrls, privateKey, mnemonic, mnemonicIndex = 0, dryRun }: CommandOptions,
  l1ChainId: number,
  needsL1: boolean,
): Promise<ViemPublicClient | RelayL1Wallet> {
  return !dryRun && (needsL1 || privateKey || mnemonic)
    ? getSigningClient(l1RpcUrls, l1ChainId, { privateKey, mnemonic, mnemonicIndex })
    : await getReadingClient(l1RpcUrls, l1ChainId);
}

async function findManifest(
  { manifest: path, vault, l1RpcUrls }: CommandOptions,
  deployment: RelayDeployment | undefined,
): Promise<RelayManifest> {
  if (path !== undefined) {
    return await readManifestFile(path);
  }
  const address = vault ?? deployment?.vault;
  if (!address) {
    throw new Error('Pass the deployment that the app uses, with --manifest or --vault. Its balance is not in others.');
  }
  const l1ChainId = deployment?.l1ChainId ?? (await (await getReadingClient(l1RpcUrls)).getChainId());
  const manifest = findKnownDeployment(l1ChainId, address);
  if (!manifest) {
    throw new Error(
      `This release does not know the vault ${address}. Pass the manifest of its deployment with --manifest.`,
    );
  }
  return manifest;
}

type SavedRequest = { path: string; record: RelayRequestDraft & { txHash?: TxHash } };

async function listRequests(directory: string): Promise<string[]> {
  const names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
  return names.map(name => join(directory, name));
}

async function readRequests(paths: string[]): Promise<SavedRequest[]> {
  return await Promise.all(
    paths.map(async path => {
      try {
        return { path, record: parseRelayRequestDraft(await readFile(path, 'utf8')) };
      } catch (err) {
        throw new Error(`${path}: ${describeErrorWithoutUrls(err)}`);
      }
    }),
  );
}

/** A request that was saved without the hash of its transaction, and why L2 does not give it. */
type MissingRequest = { path: string; reason: 'not-found' | 'history-unavailable' };

/** Looks on L2 for the requests that were saved before their transaction had a hash. */
async function findSavedRequests(
  relay: RelayClient,
  saved: SavedRequest[],
): Promise<{ found: RelayRequestRecord[]; missing: MissingRequest[] }> {
  const found: RelayRequestRecord[] = [];
  const missing: MissingRequest[] = [];
  for (const { path, record } of saved) {
    const { txHash, ...draft } = record;
    const result = txHash
      ? ({ status: 'found', record: createRelayRequestRecord(draft.deployment, draft, txHash) } as const)
      : await relay.findRequestById(draft);
    if (result.status === 'found') {
      found.push(result.record);
    } else {
      missing.push({ path, reason: result.status });
    }
  }
  return { found, missing };
}

/** Keeps the record of a deposit in a file, which has to be a new one unless the record comes from it. */
function makeDepositStore(
  path: string,
  isExisting: boolean,
  log: LogFn,
): (record: RelayDepositRecord) => Promise<void> {
  let isCreated = isExisting;
  return async record => {
    const contents = serializeRelayDepositRecord(record);
    if (isCreated) {
      await atomicUpdateFile(path, contents);
    } else {
      // Whoever has it can send the deposit.
      await writeFile(path, contents, { flag: 'wx', mode: 0o600 });
      isCreated = true;
      log(`The deposit is in ${path}. If this stops, go on with --resume ${path}, and not with another deposit.`);
    }
    if (record.txHash) {
      log(`The L1 transaction of the deposit is ${record.txHash}.`);
    }
  };
}

function getFundingOutcome(result: FundingResult): Outcome {
  const outcomes = {
    delivered: 'done',
    deposited: 'waiting',
    pending: 'waiting',
    'not-deposited': 'mismatch',
    unknown: 'unknown',
  } as const;
  return outcomes[result.status];
}

function getSettlementOutcome({ status }: SettlementResult): Outcome {
  switch (status) {
    case 'settled':
    case 'already-settled':
    case 'ready':
      return 'done';
    case 'not-issued':
      return 'mismatch';
    default:
      return status;
  }
}

function getMissingOutcome({ reason }: MissingRequest): Outcome {
  return reason === 'not-found' ? 'waiting' : 'unknown';
}

/** To have something to do is an answer in a dry run, and not what is asked for otherwise. */
function getCreditsOutcome({ waiting, pendingInVault }: CreditRecovery, { dryRun }: CommandOptions): Outcome {
  return dryRun || (waiting.length === 0 && pendingInVault === 0n) ? 'done' : 'waiting';
}

function getRequestOutcome({ inclusion, proof, execution, latency, settlement }: RelayRequestStatus): Outcome {
  if (inclusion.status === 'not-issued') {
    return 'mismatch';
  }
  return [inclusion, proof, execution, latency, settlement].some(({ status }) => status === 'unknown')
    ? 'unknown'
    : 'done';
}

function pickOutcome(outcomes: Outcome[]): Outcome {
  return OUTCOMES_BY_IMPORTANCE.find(outcome => outcomes.includes(outcome)) ?? 'done';
}

function formatAmount(amount: bigint): string {
  return `${formatEther(amount)} AZTEC (${amount} base units)`;
}

function describeTarget({ deployment, manifest }: RelayClient, app: AztecAddress): string {
  const { l1ChainId, rollupVersion, vault, ledger } = deployment;
  return (
    `App ${app}, in release ${manifest.release} of the relay contracts for rollup version ${rollupVersion} on L1 chain ` +
    `${l1ChainId}, with vault ${vault} and ledger ${ledger}.`
  );
}

const UNKNOWN_DEPOSIT_REASONS: Record<UnknownDepositReason, string> = {
  'nonce-not-confirmed': 'the L1 RPC never showed the transaction that the wallet sent',
  'history-unavailable': 'the L1 RPC does not have the blocks that would tell, and another one can',
  contradictory: 'its transaction is not the one that was saved, or the vault did not count it',
};

function describeFunding(result: FundingResult, path: string | undefined): string {
  const { record } = result;
  const again = path ? `--resume ${path}` : `--deposit-tx ${record.txHash}`;
  switch (result.status) {
    case 'delivered':
      return (
        `The app has the deposit of ${formatAmount(record.amount)}. It can spend ${formatAmount(result.balance)}.` +
        (result.isFinal
          ? ''
          : ` The deposit is not in a final L1 block yet, and a reorg could undo it.${path ? ` Keep ${path} until then.` : ''}`)
      );
    case 'deposited':
      return (
        `The vault has the deposit of ${formatAmount(record.amount)}, and the app does not yet. ` +
        (result.reason === 'no-l2-account'
          ? `Run this with ${again} and --secret-key to deliver it, which any L2 account can do.`
          : `L2 does not have its message yet. Run this again with ${again}.`)
      );
    case 'pending':
      return `The transaction of the deposit is in no L1 block yet. Run this again with ${again}.`;
    case 'not-deposited':
      return (
        (result.reason === 'reverted'
          ? `Transaction ${result.transactionHash} reverted, so nothing was deposited.`
          : `The account used the nonce of the deposit for transaction ${result.transactionHash}, so nothing was deposited.`) +
        (result.isFinal
          ? ' This is final, so another deposit is safe.'
          : ' This is not final yet, and a reorg could bring the deposit back. Check again before making another one.')
      );
    case 'unknown':
      return (
        `Nobody can tell whether the deposit was made: ${UNKNOWN_DEPOSIT_REASONS[result.reason]}. ` +
        (result.cause ? `The RPC failed with: ${describeErrorWithoutUrls(result.cause)}. ` : '') +
        `Look for its transaction in the history of the account before making another one, and go on with it with ` +
        `--deposit-tx. Transactions that can be the deposit: ` +
        `${result.candidates.join(', ') || 'none'}.`
      );
  }
}

function describeBalance({ l1Block, spendable, pendingInVault, inTransit, reserved }: AppBalance): string {
  const sent = inTransit?.reduce((total, { amount }) => total + amount, 0n);
  return [
    `It can spend ${formatAmount(spendable)}.`,
    `The vault owes it ${formatAmount(pendingInVault)}, which recover-credits sends.`,
    sent === undefined
      ? 'What is on its way is not known, since the L1 RPC did not give the events of the vault.'
      : `On its way, in ${inTransit!.length} credits: ${formatAmount(sent)}, which recover-credits delivers.`,
    ...(reserved
      ? [
          `Its requests that are not settled hold ${formatAmount(reserved.amount)}.` +
            (reserved.unknown.length > 0
              ? ` Not counting these, which nobody can tell: ${reserved.unknown.join(', ')}.`
              : ''),
        ]
      : []),
    `This is as of L1 block ${l1Block.number}, ${l1Block.hash}.`,
  ].join('\n');
}

function describeRequest(status: RelayRequestStatus): string {
  const { requestId, l1Block, inclusion, proof, execution, latency, settlement } = status;
  const describePart = (part: { status: string; reason?: string }, detail?: string) =>
    [part.status, part.reason && `(${part.reason})`, detail].filter(Boolean).join(' ');
  const executed =
    execution.status === 'executed'
      ? `by ${execution.payee} for ${formatAmount(execution.gasPayment)} of gas` +
        (execution.transactionHash ? `, in L1 transaction ${execution.transactionHash}` : '')
      : undefined;
  const settled =
    settlement.status === 'settled'
      ? [
          settlement.credit !== undefined && `with ${formatAmount(settlement.credit)} for the app`,
          settlement.transactionHash && `in L1 transaction ${settlement.transactionHash}`,
        ]
          .filter(Boolean)
          .join(', ')
      : undefined;
  return [
    `Request ${requestId}`,
    `  on L2: ${describePart(inclusion, inclusion.status === 'included' ? `in block ${inclusion.blockNumber}` : undefined)}`,
    `  proof: ${describePart(proof)}`,
    `  call: ${describePart(execution, executed)}`,
    `  tip for the proof: ${describePart(latency)}`,
    `  settlement: ${describePart(settlement, settled)}`,
    ...(l1Block ? [`  as of L1 block ${l1Block.number}, ${l1Block.hash}`] : []),
  ].join('\n');
}

function describeMissing({ path, reason }: MissingRequest): string {
  return reason === 'not-found'
    ? `${path}: L2 has no such request in a block. Its transaction was never sent, or is not included yet.`
    : `${path}: L2 has the request, and the node does not have its transaction. Try with another node.`;
}

function describeSettlement(result: SettlementResult): string {
  const waits = {
    'not-included': 'its transaction is not in an L2 block yet',
    'not-proven': 'its L2 block is not proven yet',
    'not-executed': 'a relayer can still execute it',
    'latency-tip': 'the vault does not know yet if a proof earned its tip',
  };
  const describe = () => {
    switch (result.status) {
      case 'settled':
        return `settled in ${result.transactionHash}, with ${formatAmount(result.credit)} for the app`;
      case 'already-settled':
        return (
          'was settled before' +
          (result.credit === undefined ? '' : `, with ${formatAmount(result.credit)} for the app`)
        );
      case 'ready':
        return `can be settled, with at least ${formatAmount(result.credit)} for the app`;
      case 'waiting':
        return `cannot be settled yet: ${waits[result.reason]}`;
      case 'not-issued':
        return 'does not exist: its transaction did not make it, and the ledger took nothing';
      case 'unknown':
        return `is unknown (${result.reason})${result.cause ? `: ${describeErrorWithoutUrls(result.cause)}` : ''}`;
      case 'failed':
        return `was not settled: ${describeErrorWithoutUrls(result.cause)}`;
    }
  };
  return `Request ${result.requestId} ${describe()}.`;
}

function describeCredits(
  { pushTransactionHash, pendingInVault, delivered, waiting, balance }: CreditRecovery,
  { secretKey, dryRun }: CommandOptions,
): string {
  const sum = (credits: { amount: bigint }[]) => credits.reduce((total, { amount }) => total + amount, 0n);
  const isUpToL2 = waiting.some(({ status }) => status === 'sent');
  const howToDeliver = isUpToL2
    ? 'L2 does not have some of their messages yet.'
    : secretKey || dryRun
      ? ''
      : 'Pass --secret-key to deliver them, which any L2 account can do.';
  return [
    ...(pushTransactionHash ? [`L1 transaction ${pushTransactionHash} sent what the vault owed the app.`] : []),
    ...(pendingInVault > 0n
      ? [`The vault owes the app ${formatAmount(pendingInVault)}, to send with an L1 account.`]
      : []),
    ...(delivered.length > 0 ? [`Delivered ${formatAmount(sum(delivered))}, in ${delivered.length} credits.`] : []),
    ...(waiting.length > 0
      ? [`On its way: ${formatAmount(sum(waiting))}, in ${waiting.length} credits. ${howToDeliver}`.trim()]
      : []),
    `The app can spend ${formatAmount(balance)}.`,
  ].join('\n');
}

/** Prints the result for scripts, if they asked for it, and sets the exit code. AZTEC is in base units there. */
function report({ log, json }: CommandOptions, result: object, outcome: Outcome): void {
  if (json) {
    log(jsonStringify(hideErrors(result), true));
  }
  process.exitCode = EXIT_CODES[outcome];
}

/** Replaces the errors in a result with text that has no URLs, which can have keys. */
function hideErrors(value: unknown): unknown {
  if (value instanceof Error) {
    return describeErrorWithoutUrls(value);
  }
  if (Array.isArray(value)) {
    return value.map(hideErrors);
  }
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [
        key,
        key === 'cause' && field !== undefined ? describeErrorWithoutUrls(field) : hideErrors(field),
      ]),
    );
  }
  return value;
}
