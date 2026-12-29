import { mapValues } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import type { LogFn, Logger } from '@aztec-labs/foundation/log';
import { unpackRelayTerms } from '@aztec-labs/relay-lib';
import { parseServerScenario } from '@aztec-labs/relay-testing';
import {
  LIVE_APP_NAMES,
  LIVE_SCENARIO_NAMES,
  type LiveAccountType,
  type LiveAppName,
  type LiveOperators,
  type LiveRun,
  type LiveScenario,
  type LiveSession,
  type LiveSessionOptions,
  type RunFacts,
  type RunReport,
  type WaitingTransaction,
  buildRunReport,
  collectAll,
  createRelayerCollector,
  createRun,
  findOpenRun,
  followRun,
  getAppBalance,
  getRun,
  liveOperatorsSchema,
  openLiveSession,
  openLiveWallet,
  parseOperatorLogs,
  readBalances,
  readRunFacts,
  sendRequest,
  setUpLiveTest,
  withdrawAll,
} from '@aztec-labs/relay-testing/live';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { readFile } from 'fs/promises';
import { formatEther, formatGwei } from 'viem';

import {
  type SignerOptions,
  createNodeClient,
  fetchFromNode,
  getReleaseProtocol,
  getSigningClient,
  readManifestFile,
  withSafeErrors,
} from '../relay/shared.js';
import { parseAmount } from './amount.js';

const DEFAULT_DEADLINE_MINUTES = 6 * 60;

/** Longer than a request takes to get to a checkpoint, so that relayers have time to see it. */
const EXPIRY_DEADLINE_MINUTES = 20;

const COLLECTION_POLLING_INTERVAL_S = 15;

type SessionOptions = SignerOptions & {
  l1RpcUrls: string[];
  nodeUrl: string;
  manifest: string;
  registryAddress?: EthAddress;
  directory: string;
  account: string;
  accountType: LiveAccountType;
  l2SigningKey: string;
  log: LogFn;
  debugLogger: Logger;
};

type SendingOptions = SessionOptions & { mainnet?: boolean; maxEth?: bigint; maxAztec?: bigint };

type SetupOptions = SendingOptions & {
  serverHost: string;
  unlistedHost?: string;
  recipient?: EthAddress;
  recovery?: EthAddress;
  salt: number;
  deposit?: string[];
  round: number;
};

type RunOptions = SendingOptions & {
  scenario: string;
  isNew?: boolean;
  app?: string;
  deadline?: number;
  latencyTip?: bigint;
  relayTip?: bigint;
  amount?: bigint;
  depositDelay?: number;
  serverScenario?: string;
  operators?: string;
  timeout: number;
};

/** Deploys the contracts of the tests, and deposits for their apps. */
export function setUp(options: SetupOptions): Promise<void> {
  const { serverHost, unlistedHost = `unlisted.${serverHost}`, recipient, recovery, salt, round, log } = options;
  return withSafeErrors(async () => {
    const amounts = parseDeposits(options.deposit ?? []);
    const getParams = (l1Account: EthAddress) => ({
      serverHost,
      unlistedHost,
      recipient: recipient ?? l1Account,
      recovery: recovery ?? l1Account,
      salt: new Fr(salt),
    });
    await withSendingSession(options, { getParams }, async session => {
      const { fixtures, journal } = session;
      const { recipient, recovery } = journal.config;
      log(`The test tokens go to ${recipient}, and the AZTEC that the apps withdraw to ${recovery}.`);
      await setUpLiveTest(session, { round, amounts });
      log('The contracts are ready. The apps are:');
      for (const name of LIVE_APP_NAMES) {
        const { address } = fixtures.apps[name].instance;
        log(`${name}: ${address}, with ${formatEther(await getAppBalance(session, address))} AZTEC`);
      }
      const { sweep, answers, portal, resolver } = fixtures.l1;
      for (const [name, { address }] of Object.entries({ sweep, answers, portal, resolver })) {
        log(`${name} on L1: ${address}`);
      }
    });
  });
}

/** Prints the balances of all that takes part in the tests. */
export function printBalances(options: SessionOptions & { operators?: string }): Promise<void> {
  return withSafeErrors(async () => {
    const operators = await readOperators(options.operators);
    await withSession(options, { isReadOnly: true }, async session => {
      for (const name of LIVE_APP_NAMES) {
        const { app, appInVault, ...others } = await readBalances(session, name, operators);
        options.log(`app ${name}: ${formatEther(app)}, and ${formatEther(appInVault)} in the vault`);
        if (name === LIVE_APP_NAMES.at(-1)) {
          for (const [account, balance] of Object.entries(others)) {
            options.log(`${account}: ${formatEther(balance)}`);
          }
        }
      }
    });
  });
}

/** Requests something, or goes on with what was requested before, and follows it until it is settled. */
export function run(options: RunOptions): Promise<void> {
  const { log, isNew, latencyTip, relayTip, amount, depositDelay: depositDelayS, timeout } = options;
  return withSafeErrors(async () => {
    const scenario = parseName(options.scenario, LIVE_SCENARIO_NAMES, 'scenario');
    const app = options.app === undefined ? undefined : parseName(options.app, LIVE_APP_NAMES, 'app');
    const serverScenario = parseServer(options.serverScenario);
    const operators = await readOperators(options.operators);
    const defaultDeadline = scenario === 'expiry' ? EXPIRY_DEADLINE_MINUTES : DEFAULT_DEADLINE_MINUTES;
    const windowS = 60 * (options.deadline ?? defaultDeadline);
    const request = { latencyTip, relayTip, amount, depositDelayS, serverScenario, operators };

    await withSendingSession(options, {}, async session => {
      const open = isNew ? undefined : findOpenRun(session, scenario, app);
      const run = open ?? (await createRun(session, { scenario, app, windowS, ...request }));
      if (open) {
        log(`Going on with run ${run.id}, with the terms that it had. To start another one, use --new.`);
      }
      printTerms(run, log);
      const { txHash, blockNumber } = await sendRequest(session, run);
      log(`L2 transaction ${txHash} has the request, in block ${blockNumber}.`);

      let last = '';
      const facts = await followRun(session, run, timeout * 60, facts => {
        const state = describeState(session, run, facts);
        if (state !== last) {
          log(state);
          last = state;
        }
      });
      const report = await makeReport(session, run, facts);
      printReport(report, log);
      log(`Report: ${await saveReport(session, report)}`);
      if (!facts.settlement) {
        throw new Error(`Run ${run.id} is not settled yet. Run the same command again to go on with it.`);
      }
      assertNoProblems(report);
    });
  });
}

/** Prints the L1 transactions that wait, and what the chains say about one request or about all. */
export function printStatus(options: SessionOptions & { id?: string }): Promise<void> {
  const { id, log } = options;
  return withSafeErrors(() =>
    withSession(options, { isReadOnly: true }, async session => {
      const { l1Account } = session.journal.config;
      for (const waiting of await session.l1.findWaiting()) {
        describeWaiting(waiting, l1Account).forEach(line => log(line));
      }
      for (const run of id === undefined ? session.journal.runs : [getRun(session, id)]) {
        printTerms(run, log);
        printReport(await makeReport(session, run, await readRunFacts(session, run)), log);
      }
    }),
  );
}

/** Tells what a transaction waits for, and what a person can do. */
export function describeWaiting(
  { name, hash, nonce, maxFeePerGas, baseFeePerGas }: WaitingTransaction,
  account: EthAddress,
): string[] {
  const [max, base] = [maxFeePerGas, baseFeePerGas].map(fee => formatGwei(fee));
  const state = `L1 transaction ${hash} for ${name} is in no block. It pays up to ${max} gwei, and the base fee is ${base}.`;
  if (maxFeePerGas >= baseFeePerGas) {
    return [state, 'If it does not get into one, run the command that sent it again, which sends the same bytes.'];
  }
  return [
    state,
    `It is stuck until the base fee falls, and nothing here replaces it. To not wait, send another transaction from ` +
      `${account} with nonce ${nonce}, such as one to itself with no value, whose two fees are at least 10% higher. Its ` +
      `cost does not count for the limits. Once it is final, run the command again, which makes a new one for ${name}.`,
  ];
}

/** Saves the reports of one run or of all, with what the logs of the operators add to them. */
export function saveReports(options: SessionOptions & { id?: string; operatorLogs?: string[] }): Promise<void> {
  const { id, operatorLogs = [], log } = options;
  return withSafeErrors(async () => {
    const events: ReturnType<typeof parseOperatorLogs> = [];
    for (const path of operatorLogs) {
      const found = parseOperatorLogs(await readFile(path, 'utf8'));
      log(`${path} has ${found.length} entries that matter to the reports.`);
      events.push(...found);
    }
    await withSession(options, { isReadOnly: true }, async session => {
      const reports: RunReport[] = [];
      for (const run of id === undefined ? session.journal.runs : [getRun(session, id)]) {
        const report = await makeReport(session, run, await readRunFacts(session, run), events);
        reports.push(report);
        const { execution, bundle } = report.outcome;
        log(`${run.id}: ${execution}, bundle ${bundle}. Report: ${await saveReport(session, report)}`);
      }
      reports.forEach(assertNoProblems);
    });
  });
}

/** Brings the AZTEC of the apps back to L1. */
export function withdraw(options: SendingOptions & { timeout: number }): Promise<void> {
  const { log, timeout } = options;
  return withSafeErrors(() =>
    withSendingSession(options, { timeoutS: timeout * 60 }, async session => {
      const { recovery } = session.journal.config;
      const { paid, open } = await withdrawAll(session);
      for (const { app, amount } of paid) {
        log(`${app}: ${formatEther(amount)} AZTEC went to ${recovery}.`);
      }
      if (open.length > 0) {
        const runs = open.map(({ id }) => id).join(', ');
        throw new Error(`These runs still hold AZTEC of their apps: ${runs}. Run this again once they are over.`);
      }
      log('The apps have nothing left.');
    }),
  );
}

/** Makes a relayer collect all that it is owed before its operator stops it. */
export function collect(options: {
  adminUrl: string;
  adminApiKey?: string;
  timeout: number;
  log: LogFn;
}): Promise<void> {
  const { adminUrl, adminApiKey, timeout, log } = options;
  return withSafeErrors(async () => {
    const collector = createRelayerCollector(adminUrl, fetchFromNode, adminApiKey);
    const polling = { timeoutS: timeout * 60, pollingIntervalS: COLLECTION_POLLING_INTERVAL_S };
    let last = '';
    await collectAll(collector, polling, ({ completion, collectible, waiting = [], problems }) => {
      const state = [
        `Completion: ${completion}. It can collect ${formatEther(collectible?.amount ?? 0n)} AZTEC now`,
        ...waiting.map(({ reason, count, amount }) => `${count} wait (${reason}), ${formatEther(amount)} AZTEC`),
        ...problems,
      ].join('. ');
      if (state !== last) {
        log(state);
        last = state;
      }
    });
    log('The relayer has nothing left to collect.');
  });
}

type SessionParams = Pick<LiveSessionOptions, 'isReadOnly' | 'timeoutS'> & {
  /** What a setup chooses, from the L1 account of the tests. */
  getParams?: (l1Account: EthAddress) => LiveSessionOptions['setup'];
};

/** Opens a session that can send transactions, and says at the end what all of them cost. */
async function withSendingSession(
  options: SendingOptions,
  params: SessionParams,
  use: (session: LiveSession) => Promise<void>,
): Promise<void> {
  await withSession(options, params, async session => {
    try {
      await use(session);
    } finally {
      const { eth, aztec } = session.l1.getSpent();
      options.log(
        `With all that ${options.directory} has, at most ${formatEther(eth)} ETH was spent on L1, and ` +
          `${formatEther(aztec)} AZTEC was deposited.`,
      );
    }
  });
}

async function withSession(
  options: SendingOptions,
  { getParams, ...params }: SessionParams,
  use: (session: LiveSession) => Promise<void>,
): Promise<void> {
  const { l1RpcUrls, nodeUrl, l2SigningKey, accountType, directory, debugLogger, log } = options;
  const account = parseL2Address(options.account);
  const manifest = await readManifestFile(options.manifest);
  const { l1ChainId, rollup, rollupVersion, vault, ledger } = manifest;
  const client = getSigningClient(l1RpcUrls, l1ChainId, options);
  log(
    `Deployment with vault ${vault} and ledger ${ledger}, of rollup ${rollup} (version ${rollupVersion}) on ` +
      `${client.chain.name} (L1 chain ${l1ChainId}). Accounts: ${client.account.address} on L1, and ${account} on L2.`,
  );
  const session = await openLiveSession({
    ...params,
    client,
    node: createNodeClient(nodeUrl),
    manifest,
    directory,
    openWallet: node => openLiveWallet(node, l2SigningKey, accountType, debugLogger.createChild('wallet')),
    account,
    setup: getParams?.(EthAddress.fromString(client.account.address)),
    isMainnetAllowed: options.mainnet,
    maxEth: options.maxEth,
    maxAztec: options.maxAztec,
    registry: options.registryAddress,
    protocol: getReleaseProtocol(),
    log: debugLogger,
  });
  try {
    await use(session);
  } finally {
    await session.close();
  }
}

async function makeReport(
  session: LiveSession,
  run: LiveRun,
  facts: RunFacts,
  events: ReturnType<typeof parseOperatorLogs> = [],
): Promise<RunReport> {
  const balances = await readBalances(session, run.app, run.operators);
  return buildRunReport({ manifest: session.manifest, run, facts, balances, events });
}

function saveReport({ journal }: LiveSession, report: RunReport): Promise<string> {
  return journal.saveReport(report.run.id, jsonStringify(report, true));
}

/** Fails if something happened that never should, whoever did it. */
function assertNoProblems({ run, problems }: RunReport): void {
  if (problems.length > 0) {
    throw new Error(`Something is wrong with run ${run.id}. ${problems.join('. ')}.`);
  }
}

function printTerms({ id, app, core, requestId, createdAt }: LiveRun, log: LogFn): void {
  const { deadline, maxTotalGasLimit, maxAztecPerGas, relayTip, latencyTip, latencyDeadline } = unpackRelayTerms(core);
  log(`Run ${id} of app ${app} (${core.app}), from ${new Date(createdAt).toISOString()}`);
  log(`Request ${requestId}, until ${formatTime(deadline || latencyDeadline)}`);
  log(
    `It offers ${formatEther(relayTip)} AZTEC to its relayer and ${formatEther(latencyTip)} to its prover, and pays for ` +
      `up to ${maxTotalGasLimit} gas at ${formatEther(maxAztecPerGas)} AZTEC each.`,
  );
}

function describeState({ manifest }: LiveSession, run: LiveRun, facts: RunFacts): string {
  const { outcome, times } = buildRunReport({ manifest, run, facts, balances: run.balancesBefore });
  const { checkpointed, proven, settled } = times;
  const steps = Object.entries({ checkpointed, proven, settled }).flatMap(([name, time]) => (time ? [name] : []));
  return `L1 block ${facts.l1BlockNumber}: ${[...steps, `call: ${outcome.execution}`].join(', ')}`;
}

function printReport({ outcome, times, transactions, eth, aztec, balances, problems }: RunReport, log: LogFn): void {
  const { execution, executedBy, latencyTip, provenBy, bundle, isSettled, isCollected } = outcome;
  log(`Call: ${execution}${executedBy ? `, by ${executedBy}` : ''}`);
  log(`Tip for the proof: ${latencyTip}${provenBy ? `, and the first proof is from ${provenBy}` : ''}`);
  log(`Bundle: ${bundle}. Settled: ${isSettled}. All collected: ${isCollected}`);
  for (const [name, time] of Object.entries(times)) {
    if (time !== undefined) {
      log(`${name} at ${formatTime(time)}`);
    }
  }
  const { executions, collections, ...others } = transactions;
  const hashes = { ...others, executions: executions.join(' '), collections: collections.join(' ') };
  printAll(hashes, 'transaction', log);
  printAll(formatAmounts(eth), 'in ETH', log);
  printAll(formatAmounts(aztec), 'in AZTEC', log);
  printAll(
    mapValues(balances, ({ change }) => (change === 0n ? undefined : formatEther(change))),
    'change',
    log,
  );
  problems.forEach(problem => log(`WRONG: ${problem}`));
}

function printAll(values: Record<string, string | undefined>, label: string, log: LogFn): void {
  for (const [name, value] of Object.entries(values)) {
    if (value) {
      log(`${name} (${label}): ${value}`);
    }
  }
}

function formatAmounts(amounts: Record<string, bigint | undefined>): Record<string, string | undefined> {
  return mapValues(amounts, amount => (amount === undefined ? undefined : formatEther(amount)));
}

function formatTime(seconds: number | bigint): string {
  return new Date(Number(seconds) * 1000).toISOString();
}

async function readOperators(path: string | undefined): Promise<LiveOperators> {
  if (path === undefined) {
    return {};
  }
  const json = await readFile(path, 'utf8');
  try {
    return jsonParseWithSchema(json, liveOperatorsSchema);
  } catch {
    throw new Error(`${path} does not have the operators in the format that the help of the command says.`);
  }
}

function parseDeposits(deposits: string[]): Partial<Record<LiveAppName, bigint>> {
  const entries = deposits.map(deposit => {
    const [app, amount = ''] = deposit.split('=');
    return [parseName(app, LIVE_APP_NAMES, 'app'), parseAmount(amount)] as const;
  });
  const amounts = Object.fromEntries(entries);
  if (Object.keys(amounts).length < entries.length) {
    throw new Error('An app can have only one deposit in each round.');
  }
  return amounts;
}

function parseServer(name: string | undefined) {
  const scenario = name === undefined ? undefined : parseServerScenario(name);
  if (name !== undefined && !scenario) {
    throw new Error(`The server has no scenario ${name}.`);
  }
  return scenario;
}

function parseName<T extends LiveAppName | LiveScenario>(name: string, names: readonly T[], kind: string): T {
  const found = names.find(other => other === name);
  if (!found) {
    throw new Error(`There is no ${kind} ${name}. It can be ${names.join(', ')}.`);
  }
  return found;
}

function parseL2Address(address: string): AztecAddress {
  try {
    return AztecAddress.fromStringUnsafe(address);
  } catch {
    throw new Error('The address of the L2 account is not valid.');
  }
}
