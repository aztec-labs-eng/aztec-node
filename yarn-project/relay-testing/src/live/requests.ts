import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { RelayTestSweepAbi } from '@aztec-labs/l1-contracts.js';
import {
  type BuiltRelayRequest,
  type RelayRequestContext,
  buildProofRequest,
  computeReservation,
  convertToWei,
  estimateTipCosts,
  getRecordId,
  relayTermsToNoir,
  subtractTipFee,
  suggestOffer,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { findRequestsByTxHash, readRelayMarket } from '@aztec-labs/relay-lib/client';
import type { MinedTxReceipt } from '@aztec-labs/stdlib/tx';
import { encodeFunctionData, formatEther } from 'viem';

import {
  type TestTerms,
  buildExitRequest,
  buildResolverAnswerRequest,
  buildServerAnswerRequest,
  buildSweepRequest,
  buildWithdrawalRequest,
} from '../requests.js';
import { type ServerScenario, encodeServerScenario } from '../scenarios.js';
import { approve, getAppBalance } from './actions.js';
import { readBalances } from './balances.js';
import { LiveTestError } from './errors.js';
import { sendL2 } from './journaled_client.js';
import {
  LIVE_APPS,
  LIVE_SCENARIOS,
  type LiveAction,
  type LiveAppName,
  type LiveOperators,
  type LiveRun,
  type LiveScenario,
} from './run.js';
import { type LiveSession, assertSameVersion, getL2Contract } from './session.js';

/** Test tokens of a sweep or an exit. */
const DEFAULT_TOKENS = 10n ** 18n;

/** What a run can choose. */
export type LiveRunOptions = {
  scenario: LiveScenario;
  app?: LiveAppName;
  /** How long the request can be executed, from the last L2 block. */
  windowS: number;
  /** AZTEC for a proof that comes in time. */
  latencyTip?: bigint;
  /** AZTEC for the relayer, besides the gas. */
  relayTip?: bigint;
  maxAztecPerGas?: bigint;
  /** Test tokens, or AZTEC in a withdrawal. */
  amount?: bigint;
  /** In the `sweep` scenario, how long to wait for the deposit once the request is in a checkpoint. */
  depositDelayS?: number;
  serverScenario?: ServerScenario;
  /** Who is expected to execute and to prove, by name. */
  operators?: LiveOperators;
};

/**
 * Decides everything about a run, and saves it before anything is sent. Its request never changes after this: other terms
 * need another run.
 */
export async function createRun(
  session: LiveSession,
  options: LiveRunOptions,
  wave?: { id: string; parameters: string },
): Promise<LiveRun> {
  if (
    wave &&
    (!/^wave\.[a-z0-9-]{1,48}\.[1-8]$/.test(wave.id) || session.journal.runs.some(run => run.id === wave.id))
  ) {
    throw new LiveTestError('refused', 'Invalid or existing wave member.');
  }
  assertSameVersion(session);
  const { client, node, journal, fixtures, deployment } = session;
  const { scenario, app = LIVE_SCENARIOS[scenario], operators = {}, latencyTip = 0n } = options;
  const action = chooseAction(options, app);
  if (scenario === 'proof' && latencyTip === 0n) {
    throw new LiveTestError('refused', 'A request for only a proof needs a tip for it.');
  }
  const anchor = await node.getBlockData('checkpointed');
  if (!anchor) {
    throw new LiveTestError('not_included', 'The L2 chain has no checkpoints yet.');
  }
  const context: RelayRequestContext = {
    deployment,
    app: fixtures.apps[app].instance.address,
    salt: Fr.random(),
    anchorTimestamp: anchor.header.globalVariables.timestamp,
  };
  const deadline = context.anchorTimestamp + BigInt(options.windowS);
  const market = await readRelayMarket(deployment, { l1: client, node }, deadline, {
    log: session.log,
  });
  const gasPrice = market.baseFee + market.priorityFee;
  const built =
    action.type === 'proof'
      ? buildProofRequest(context, { latencyTip, latencyDeadline: deadline })
      : buildPricedRequest(session, context, action, app, market, deadline, options);
  const { id: requestId, core, payloadFields, terms: finalTerms } = built;

  if (action.type !== 'proof') {
    const tipCosts = estimateTipCosts(market, finalTerms, finalTerms.maxTotalGasLimit);
    const neededWei = tipCosts.settlement + tipCosts.gasShortfall;
    const netTipAztec = subtractTipFee(finalTerms.relayTip, market.tipFeeBps);
    const netTipWei = convertToWei(netTipAztec, market);
    if (netTipWei < neededWei) {
      session.log.warn(
        'The relay request offer is below estimated execution and settlement costs at current L1 prices',
        {
          scenario,
          app,
          relayTip: finalTerms.relayTip,
          maxAztecPerGas: finalTerms.maxAztecPerGas,
          maxPriorityAztecPerGas: finalTerms.maxPriorityAztecPerGas,
          netTipWei,
          neededWei,
          settlementWei: tipCosts.settlement,
          gasShortfallWei: tipCosts.gasShortfall,
        },
      );
    }
  }

  const needed = computeReservation(finalTerms) + (action.type === 'withdrawal' ? action.amount : 0n);
  const available = await getAppBalance(session, context.app);
  if (available < needed) {
    throw new LiveTestError(
      'refused',
      `App ${app} has ${formatEther(available)} AZTEC, and this can take ${formatEther(needed)}. Deposit more for it.`,
    );
  }
  const run: LiveRun = {
    id: wave?.id ?? `${journal.runs.length + 1}-${scenario}`,
    scenario,
    app,
    createdAt: Date.now(),
    fromBlock: market.l1Block.number,
    gasPrice,
    action,
    core,
    payloadFields,
    requestId,
    operators,
    balancesBefore: await readBalances(session, app, operators),
    parameters: wave?.parameters ?? describeOptions(options),
  };
  await journal.saveRun(run);
  return run;
}

/** Returns a run by its ID, or by the one of its request. */
export function getRun({ journal }: Pick<LiveSession, 'journal'>, id: string): LiveRun {
  const run = journal.runs.find(({ id: runId, requestId }) => [runId, requestId.toString()].includes(id.toLowerCase()));
  if (!run) {
    throw new LiveTestError('refused', `The journal has no run or request ${id}.`);
  }
  return run;
}

/** Returns the last run of a scenario with an app, to go on with it. Fails if it asked for something else. */
export function findLastRun({ journal }: Pick<LiveSession, 'journal'>, options: LiveRunOptions): LiveRun | undefined {
  const { scenario, app = LIVE_SCENARIOS[scenario] } = options;
  const run = journal.runs.findLast(run => !run.id.startsWith('wave.') && run.scenario === scenario && run.app === app);
  if (run && run.parameters !== describeOptions(options)) {
    throw new LiveTestError(
      'refused',
      `Run ${run.id} had other options: ${run.parameters}. Use the same to go on with it, or start a new one.`,
    );
  }
  return run;
}

function describeOptions({ scenario, app = LIVE_SCENARIOS[scenario], operators = {}, ...others }: LiveRunOptions) {
  const { windowS, latencyTip, relayTip, maxAztecPerGas, amount, depositDelayS, serverScenario } = others;
  const request = { windowS, latencyTip, relayTip, maxAztecPerGas, amount, depositDelayS, serverScenario };
  return jsonStringify({ scenario, app, ...request, operators });
}

/** Sends the L2 transaction with the request of a run, unless a checkpoint has it already. */
export async function sendRequest(session: LiveSession, run: LiveRun, cutoff?: number): Promise<MinedTxReceipt> {
  assertSameVersion(session);
  const { node, deployment, l2, journal } = session;
  const name = getRequestOperation(run);
  if (run.action.type === 'sweep' && run.action.deposit === 'first') {
    await depositForSweep(session, run);
  }
  const { deadline, latencyDeadline } = unpackRelayTerms(run.core);
  const tip = await node.getBlockData('checkpointed');
  const isLate = tip && tip.header.globalVariables.timestamp >= (deadline || latencyDeadline);
  if (isLate && !journal.getL2Operation(name)?.included) {
    await l2.recover();
    if (!journal.getL2Operation(name)?.included) {
      throw new LiveTestError(
        'refused',
        `Run ${run.id} is over: its deadline passed before L2 had its request. Start a new one.`,
      );
    }
  }

  const receipt = await sendL2(session, name, makeInteraction(session, run), cutoff);
  const issued = await findRequestsByTxHash(receipt.txHash, deployment, node);
  if (issued.status !== 'found' || !issued.records.some(record => getRecordId(record).equals(run.requestId))) {
    throw new Error(`L2 transaction ${receipt.txHash} does not have request ${run.requestId}`);
  }
  return receipt;
}

/** Returns the name in the journal of the L2 transaction with the request of a run. */
export function getRequestOperation({ id }: Pick<LiveRun, 'id'>): string {
  return `request:${id}`;
}

/** Deposits the tokens that a sweep takes. */
export async function depositForSweep(session: LiveSession, { id, action }: LiveRun): Promise<void> {
  if (action.type !== 'sweep') {
    return;
  }
  const { token, sweep } = session.fixtures.l1;
  const { runId, amount } = action;
  const name = `sweep:${id}`;
  await approve(session, name, token.address, sweep.address, amount);
  const args = [runId.toString(), amount] as const;
  await session.l1.send(name, {
    to: sweep.address,
    data: encodeFunctionData({ abi: RelayTestSweepAbi, functionName: 'deposit', args }),
  });
}

function chooseAction(options: LiveRunOptions, app: LiveAppName): LiveAction {
  const { scenario, amount = DEFAULT_TOKENS, depositDelayS = 0, serverScenario = 'ok' } = options;
  if (scenario === 'proof') {
    return { type: 'proof' };
  }
  if (scenario === 'withdrawal') {
    return { type: 'withdrawal', amount };
  }
  const kind = LIVE_APPS[app];
  const needed = LIVE_APPS[LIVE_SCENARIOS[scenario]];
  if (scenario !== 'expiry' && kind !== needed) {
    throw new LiveTestError(
      'refused',
      `Scenario ${scenario} needs an app like ${LIVE_SCENARIOS[scenario]}, not ${app}.`,
    );
  }
  switch (kind) {
    case 'sweep': {
      // Only the list of apps stops the unlisted one, and the others wait for a deposit that never comes.
      const isNeverFunded = scenario === 'expiry' && app !== 'unlisted';
      const deposit = scenario === 'sweep' ? { delayS: depositDelayS } : isNeverFunded ? undefined : 'first';
      return { type: kind, runId: Fr.random(), amount, deposit };
    }
    case 'exit':
      return { type: kind, amount };
    default:
      return { type: kind, question: Fr.random(), serverScenario };
  }
}

function buildPricedRequest(
  session: LiveSession,
  context: RelayRequestContext,
  action: Exclude<LiveAction, { type: 'proof' }>,
  app: LiveAppName,
  market: Awaited<ReturnType<typeof readRelayMarket>>,
  deadline: bigint,
  { latencyTip = 0n, maxAztecPerGas, relayTip }: LiveRunOptions,
): BuiltRelayRequest {
  const buildWith = (maxTotalGasLimit?: number) => {
    const offer = suggestOffer(market, { maxAztecPerGas, relayTip, maxTotalGasLimit });
    const terms: TestTerms = {
      ...offer,
      deadline,
      latencyTip,
      latencyDeadline: latencyTip > 0n ? deadline : 0n,
    };
    return buildRequest(session, context, action, app, terms);
  };
  const { maxTotalGasLimit } = buildWith().terms;
  return buildWith(maxTotalGasLimit);
}

function buildRequest(
  { fixtures, journal }: LiveSession,
  context: RelayRequestContext,
  action: Exclude<LiveAction, { type: 'proof' }>,
  app: LiveAppName,
  terms: TestTerms,
): BuiltRelayRequest {
  const { l1, l2, unlistedResolver } = fixtures;
  const { serverHost, recovery } = journal.config;
  switch (action.type) {
    case 'sweep':
      return buildSweepRequest(
        context,
        { sweep: l1.sweep.address, runId: action.runId, minimum: action.amount },
        terms,
      );
    case 'server':
    case 'resolver': {
      const question = { answers: l1.answers.address, question: action.question, scenario: action.serverScenario };
      const { address: resolver } = app === 'unlisted-host' ? unlistedResolver : l1.resolver;
      return action.type === 'server'
        ? buildServerAnswerRequest(context, { ...question, serverHost }, terms)
        : buildResolverAnswerRequest(context, { ...question, resolver }, terms);
    }
    case 'exit': {
      const { amount } = action;
      return buildExitRequest(
        context,
        { portal: l1.portal.address, bridge: l2.bridge.instance.address, amount },
        terms,
      );
    }
    case 'withdrawal':
      return buildWithdrawalRequest(context, { recovery, amount: action.amount }, terms);
  }
}

function makeInteraction(session: LiveSession, { app, action, core }: LiveRun): ContractFunctionInteraction {
  const { methods } = getL2Contract(session, session.fixtures.apps[app]);
  const relayTerms = unpackRelayTerms(core);
  const terms = relayTermsToNoir(relayTerms);
  const { salt } = core;
  switch (action.type) {
    case 'sweep':
      return methods.request_sweep(terms, salt, action.runId, action.amount);
    case 'server':
      return methods.request_answer_from_server(
        terms,
        salt,
        action.question,
        encodeServerScenario(action.serverScenario),
      );
    case 'resolver':
      return methods.request_answer_from_resolver(
        terms,
        salt,
        action.question,
        encodeServerScenario(action.serverScenario),
      );
    case 'exit':
      return methods.exit(terms, salt, action.amount);
    case 'proof':
      return methods.request_fast_proof(salt, relayTerms.latencyTip, relayTerms.latencyDeadline);
    case 'withdrawal':
      return methods.withdraw_and_request_relay(terms, salt, action.amount);
  }
}
