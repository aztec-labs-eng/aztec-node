import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { type ContractFunctionInteraction, NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { TxHash } from '@aztec-labs/aztec.js/tx';
import { describeErrorWithoutUrls } from '@aztec-labs/ethereum/utils';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import {
  type BuiltRelayRequest,
  type ExecutionTerms,
  type OfferOptions,
  type QuoteOptions,
  type RelayBudget,
  RelayBudgetError,
  type RelayCosts,
  type RelayManifest,
  type RelayPriorityFeeOptions,
  type RelayQuote,
  type RelayRequestContext,
  type RelayRequestDraft,
  type RelayRequestRecord,
  type TargetCall,
  buildVanillaRequest as buildVanilla,
  computeRequestCosts,
  computeReservation,
  createRelayRequestRecord,
  findExceededLimits,
  getRecordId,
  quoteExecution as quoteWithMarket,
  relayTermsToNoir,
  suggestOffer,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import {
  type RelayMarketSnapshot,
  type RelayRequestStatus,
  type SearchResult,
  findRequestById as findById,
  findRequestsByTxHash as findByTxHash,
  getRequestStatus,
  readRelayMarket,
  readSpendableBalance,
} from '@aztec-labs/relay-lib/client';
import { formatEther } from 'viem';

import { type L2Sender, type RelayClientContext, requireL2 } from './context.js';
import { RelayClientError } from './errors.js';
import { getStartBlock } from './funding.js';

/** How old the L2 block that a request was built on can be when it is sent. The prices that it offers are of that time. */
export const MAX_REQUEST_AGE_S = 600n;

/** What an app decides about a request. The terms that it does not give come from the prices on L1. */
export type RequestOptions = Omit<OfferOptions, 'maxTotalGasLimit'> & {
  /** How long the request can be executed, in seconds. It includes the time to get to L2 and, usually, the proof. */
  validForS: number;
  /** The most that the ledger can take from the balance of the app, in AZTEC base units. A higher cost is an error. */
  maxCost: bigint;
  /**
   * The limits that the contract of the app has for the terms. A suggestion or a choice above them is a
   * {@link RelayBudgetError}, which says by how much. The offer is never lowered for them.
   */
  limits?: RelayBudget['limits'];
  /** A tip for whoever proves the transaction in time. */
  latency?: { tip: bigint; validForS: number };
  /** Tells apart equal requests of the app. By default, a random one. */
  salt?: Fr;
  /** Overrides how execution priority fees are estimated from recent L1 fee history for this request. */
  priorityFee?: RelayPriorityFeeOptions;
};

/** Options of a request for a call. */
export type VanillaRequestOptions = RequestOptions & {
  /** Gas that the target needs. */
  targetGas: number;
};

/** A request that is ready to be sent, with what it costs. It can also be saved as a draft. */
export type QuotedRequest = BuiltRelayRequest &
  RelayRequestDraft & {
    /** What the function of the app takes, so that it makes this same request. */
    salt: Fr;
    noirTerms: ReturnType<typeof relayTermsToNoir>;
    /** What it can cost, and what it is likely to cost with the prices that it was built with. */
    costs: RelayCosts;
    market: RelayMarketSnapshot;
    /** Time of the L2 block that it was built on, in seconds. */
    anchorTimestamp: bigint;
  };

/** Options to send a request. */
export type SendRequestOptions = L2Sender & {
  /**
   * Saves the draft of the request before its transaction is proven, and then its record, with the hash. Nothing is sent
   * if the first one fails. The client always waits for it before the next step. **Without it, a failure can leave a
   * request that nobody can settle.**
   */
  save?: (record: RelayRequestDraft & { txHash?: RelayRequestRecord['txHash'] }) => Promise<void>;
  /** Finds the ID of the request in what the function returns. Not needed if it returns just the ID. */
  getRequestId?: (result: any) => Fr | bigint;
};

/** How a request ended, or why this stopped waiting. */
export type ExecutionResult = {
  /**
   * - `executed`: somebody executed the call.
   * - `expired`: nobody did in time, and nobody can any more. The app gets the funds back once it is settled.
   * - `not-issued`: its transaction is in a block without the request, so the ledger took nothing.
   * - `no-execution`: its transaction is in a block, and there is nothing to wait for, since it only rewards a fast proof.
   *   `status.latency` tells whether somebody earned the reward.
   * - `timed-out`: none of these yet.
   */
  outcome: 'executed' | 'expired' | 'not-issued' | 'no-execution' | 'timed-out';
  status: RelayRequestStatus;
  /** The record, with another hash if the wallet replaced the transaction. */
  record: RelayRequestRecord;
};

/** Options to wait for the execution of a request. */
export type WaitForExecutionOptions = {
  timeoutS: number;
  /** Gets the status each time that it is read. */
  onProgress?: (status: RelayRequestStatus) => void;
};

/** What a call would offer and cost, without building its request. */
export type ExecutionQuoteOptions = QuoteOptions & Pick<RequestOptions, 'validForS' | 'priorityFee'>;

/**
 * Tells what a request for a call would offer and cost with the current prices, before there is a request. It needs no
 * wallet, no L1 account and no balance.
 */
export async function quoteExecution(
  context: RelayClientContext,
  { validForS, priorityFee, ...options }: ExecutionQuoteOptions,
): Promise<RelayQuote<RelayMarketSnapshot>> {
  const deadline = (await readAnchorTimestamp(context)) + BigInt(validForS);
  const market = await readRelayMarket(context.deployment, context, deadline, {
    priorityFee: mergePriorityFeeOptions(context.priorityFee, priorityFee),
    log: context.log,
  });
  return quoteWithMarket(market, options);
}

/**
 * Builds a request with any of the builders, with the current prices, and computes its costs.
 * @param build - Builds the request with the given context and terms, to which it adds the gas. It is called twice.
 * @param targetGas - Gas that the target is expected to use, for the expected cost.
 */
export async function buildRequest(
  context: RelayClientContext,
  app: AztecAddress,
  { validForS, maxCost, limits, latency, salt = Fr.random(), priorityFee, ...offer }: RequestOptions,
  build: (
    context: RelayRequestContext,
    terms: Omit<ExecutionTerms, 'targetGas' | 'maxTotalGasLimit' | 'executionAuthorityId'>,
  ) => BuiltRelayRequest,
  targetGas?: number,
): Promise<QuotedRequest> {
  const { l1, deployment } = context;
  const anchorTimestamp = await readAnchorTimestamp(context);
  const deadline = anchorTimestamp + BigInt(validForS);
  const market = await readRelayMarket(deployment, context, deadline, {
    priorityFee: mergePriorityFeeOptions(context.priorityFee, priorityFee),
    log: context.log,
  });
  const latencyTerms = latency && {
    latencyTip: latency.tip,
    latencyDeadline: anchorTimestamp + BigInt(latency.validForS),
  };
  const buildWith = (maxTotalGasLimit?: number) =>
    build(
      { deployment, app, salt, anchorTimestamp },
      { ...suggestOffer(market, { ...offer, maxTotalGasLimit }), deadline, ...latencyTerms },
    );
  // Only the builder knows how much gas the request needs, which the tip depends on if the price caps are low.
  const { maxTotalGasLimit } = buildWith().terms;
  const request = buildWith(maxTotalGasLimit);
  const costs = computeRequestCosts(request, market, targetGas);
  const exceeded = findExceededLimits(request.terms, { maxCost, limits });
  if (exceeded.length > 0) {
    throw new RelayBudgetError(exceeded);
  }
  return {
    ...request,
    deployment,
    fromBlock: await getStartBlock(l1),
    salt,
    noirTerms: relayTermsToNoir(request.terms),
    costs,
    market,
    anchorTimestamp,
  };
}

/** Builds a request for a call whose arguments are all known, with the current prices. */
export async function buildVanillaRequest(
  context: RelayClientContext,
  app: AztecAddress,
  call: TargetCall,
  { targetGas, ...options }: VanillaRequestOptions,
): Promise<QuotedRequest> {
  return await buildRequest(
    context,
    app,
    options,
    (requestContext, terms) => buildVanilla(requestContext, call, { ...terms, targetGas }),
    targetGas,
  );
}

/**
 * Sends the transaction of the app that makes a request, without waiting for its inclusion. It checks first that it would
 * make exactly this request, and that the app can pay for it. If L2 has the request already, it sends nothing.
 *
 * The ledger never issues the same request twice, so sending one again after a failure never pays for the call twice. If
 * the first transaction was on its way, the second one can still cost its fee. A new request is not the same, even for the
 * same call.
 */
export async function sendRequest(
  context: RelayClientContext,
  request: RelayRequestDraft & { anchorTimestamp?: bigint },
  interaction: ContractFunctionInteraction,
  { from, fee, save, getRequestId = result => result }: SendRequestOptions,
): Promise<RelayRequestRecord> {
  requireL2(context, from);
  const { deployment, core, payloadFields, fromBlock } = request;
  const draft: RelayRequestDraft = { deployment, core, payloadFields, fromBlock };
  const issued = await findRequestById(context, draft);
  if (issued.status === 'found') {
    await save?.(issued.record);
    return issued.record;
  }
  if (issued.status === 'history-unavailable') {
    throw new RelayClientError(
      'history_unavailable',
      'L2 has the request already, and the node does not have its transaction. Look for it with another node.',
    );
  }
  await assertIsCurrent(context, request);
  await assertCanPay(context, draft);

  const id = getRecordId(draft);
  let found: unknown;
  try {
    found = getRequestId((await interaction.simulate({ from, fee })).result);
  } catch (err) {
    throw new RelayClientError(
      'simulation_failed',
      `The transaction does not work in a simulation: ${describeErrorWithoutUrls(err)}`,
    );
  }
  if ((typeof found !== 'bigint' && !(found instanceof Fr)) || !new Fr(found).equals(id)) {
    throw new RelayClientError(
      'request_mismatch',
      `The function returns ${found}, and the ID of the request is ${id}. Give it the same call, salt and terms. If it ` +
        `returns something else, pass getRequestId.`,
    );
  }
  await save?.(draft);
  // The simulation, and whoever saves the draft, can take long.
  await assertIsCurrent(context, request);
  const { txHash } = await interaction.send({ from, fee, wait: NO_WAIT });
  const record = createRelayRequestRecord(deployment, draft, txHash);
  await save?.(record);
  return record;
}

/**
 * Finds the record of a request from its ID or its draft, whatever transaction made it. From a draft, the record keeps its
 * payload. A request that is not in a block can still be on its way.
 */
export async function findRequestById(
  { node, deployment, manifest }: RelayClientContext,
  request: Fr | RelayRequestDraft,
): Promise<SearchResult<{ record: RelayRequestRecord }>> {
  if (request instanceof Fr) {
    const found = await findById(request, deployment, node, 'latest');
    return found.status === 'found' ? { ...found, record: addStartBlock(found.record, manifest) } : found;
  }
  const found = await findById(getRecordId(request), request.deployment, node, 'latest');
  return found.status === 'found'
    ? { ...found, record: createRelayRequestRecord(request.deployment, request, found.record.txHash) }
    : found;
}

/** Finds the records of all the requests of an L2 transaction. */
export async function findRequestsByTxHash(
  { node, deployment, manifest }: RelayClientContext,
  txHash: TxHash,
): Promise<SearchResult<{ records: RelayRequestRecord[] }>> {
  const found = await findByTxHash(txHash, deployment, node);
  return found.status === 'found'
    ? { ...found, records: found.records.map(record => addStartBlock(record, manifest)) }
    : found;
}

/** Has the events of a request looked up from the deployment, since L2 does not tell when it was made on L1. */
function addStartBlock(record: RelayRequestRecord, { preparedAtBlock }: RelayManifest): RelayRequestRecord {
  return { ...record, fromBlock: BigInt(preparedAtBlock) };
}

/** Waits until somebody executes a request, or until nobody can. */
export async function waitForExecution(
  context: RelayClientContext,
  record: RelayRequestRecord,
  { timeoutS, onProgress }: WaitForExecutionOptions,
): Promise<ExecutionResult> {
  const timer = new Timer();
  while (true) {
    const status = await getRequestStatus(record, context);
    onProgress?.(status);
    const { inclusion } = status;
    const outcome = getOutcome(status);
    if (outcome || timer.s() >= timeoutS) {
      return { outcome: outcome ?? 'timed-out', status, record };
    }
    if (inclusion.status === 'unknown' && inclusion.reason === 'transaction-not-found') {
      // The wallet can replace the transaction with another one that pays more.
      const other = await findRequestById(context, record);
      record = other.status === 'found' ? other.record : record;
    }
    await sleep(context.pollingIntervalMs);
  }
}

function getOutcome({ execution, inclusion }: RelayRequestStatus): ExecutionResult['outcome'] | undefined {
  if (execution.status === 'executed') {
    return 'executed';
  }
  if (inclusion.status === 'not-issued') {
    return 'not-issued';
  }
  if (execution.status === 'none') {
    return inclusion.status === 'included' ? 'no-execution' : undefined;
  }
  return execution.status === 'expired' ? 'expired' : undefined;
}

/** Returns the time of the L2 block that the wallet builds on. */
async function readAnchorTimestamp({ node, chainTip }: RelayClientContext): Promise<bigint> {
  const anchor = await node.getBlockData(chainTip);
  if (!anchor) {
    throw new Error(`The node has no ${chainTip} block`);
  }
  return anchor.header.globalVariables.timestamp;
}

/** Fails if the prices of a request are old for the L2 block that its transaction would build on, or a deadline passed. */
async function assertIsCurrent(
  context: RelayClientContext,
  { core, anchorTimestamp }: RelayRequestDraft & { anchorTimestamp?: bigint },
): Promise<void> {
  const now = await readAnchorTimestamp(context);
  if (anchorTimestamp !== undefined && now > anchorTimestamp + MAX_REQUEST_AGE_S) {
    throw new RelayClientError(
      'stale_request',
      `The request was built ${now - anchorTimestamp}s before the last L2 block. Build it again with the current prices.`,
    );
  }
  const { deadline, latencyDeadline } = unpackRelayTerms(core);
  if ([deadline, latencyDeadline].some(time => time > 0n && time <= now)) {
    throw new RelayClientError('stale_request', 'A deadline of the request passed. Build another one.');
  }
}

/** Fails if the balance of the app of a request does not cover it. */
async function assertCanPay(
  { node, chainTip }: RelayClientContext,
  { core, deployment }: RelayRequestDraft,
): Promise<void> {
  const needed = computeReservation(unpackRelayTerms(core));
  const balance = await readSpendableBalance(core.app, deployment, node, chainTip);
  if (balance < needed) {
    throw new RelayClientError(
      'insufficient_balance',
      `App ${core.app} has ${formatEther(balance)} AZTEC in the ledger, and the request takes ${formatEther(needed)}.`,
    );
  }
}

function mergePriorityFeeOptions(
  base: RelayClientContext['priorityFee'],
  override?: RelayPriorityFeeOptions,
): RelayPriorityFeeOptions {
  return {
    percentile: override?.percentile ?? base.percentile,
    blockCount: override?.blockCount ?? base.blockCount,
  };
}
