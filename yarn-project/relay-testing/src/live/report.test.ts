import { sumBigint } from '@aztec-labs/foundation/bigint';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonParseWithSchema, jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { computeMaxCost, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';
import type { Address, Hex } from 'viem';
import { zeroAddress } from 'viem';

import { type ExitParams, buildExitRequest } from '../requests.js';
import type { L1Fact, RunFacts } from './facts.js';
import { describeRun } from './follow.js';
import { parseOperatorLogs } from './operator_logs.js';
import { buildRunReport, runReportSchema } from './report.js';
import type { LiveRun } from './run.js';

const hash = (n: number): Hex => new Fr(n).toString();
const address = (n: number): EthAddress => EthAddress.fromNumber(n);

const EXECUTOR = address(0xe);
const OURS = { accounts: [address(0xa1)], payee: address(0xa2), proverId: address(0xa3) };
const COMPETITOR = address(0xbad).toString();

const DEADLINE = 5000n;
const PROOF_BLOCK = 120n;

describe('report of a run', () => {
  const deployment = {
    l1ChainId: 31337,
    rollupVersion: 5,
    ledger: AztecAddress.fromBigIntUnsafe(1n),
    vault: address(2),
  };
  const manifest = { ...deployment, rollup: address(3), executors: [{ address: EXECUTOR, authorityId: 1 }] };
  const exit: ExitParams = { portal: address(4), bridge: AztecAddress.fromBigIntUnsafe(5n), amount: 10n };
  const context = {
    deployment,
    app: AztecAddress.fromBigIntUnsafe(6n),
    salt: new Fr(7),
    anchorTimestamp: 1000n,
  };
  const request = buildExitRequest(context, exit, {
    maxAztecPerGas: 100n,
    maxPriorityAztecPerGas: 100n,
    relayTip: 1000n,
    deadline: DEADLINE,
    latencyTip: 500n,
    latencyDeadline: DEADLINE,
  });
  const run: LiveRun = {
    id: '1-exit',
    scenario: 'exit',
    app: 'split',
    createdAt: 1_100_000,
    fromBlock: 100n,
    gasPrice: 3n,
    action: { type: 'exit', amount: 10n },
    core: request.core,
    payloadFields: request.payloadFields,
    requestId: request.id,
    operators: { ours: OURS },
    balancesBefore: { app: 1_000_000_000n, recipientTokens: 5n },
    parameters: '{}',
  };
  const reserved = computeMaxCost(unpackRelayTerms(request.core)).total;

  const makeFact = (n: number, blockNumber: bigint, index: number, from: Address = OURS.accounts[0].toString()) => ({
    hash: hash(n),
    blockNumber,
    index,
    timestamp: blockNumber * 12n,
    from,
    cost: BigInt(n),
  });

  const waiting: RunFacts = {
    timestamp: 1300n,
    l1BlockNumber: 110n,
    provenCheckpoint: 3n,
    request: { txHash: TxHash.fromBigInt(1n), blockNumber: 7, timestamp: 1110n, fee: 1n },
    checkpoint: { number: 4, blockNumber: 101n, timestamp: 1212n },
    executions: [],
    targetCalls: [],
    collections: [],
  };
  const proof = { ...makeFact(20, PROOF_BLOCK, 3), proverId: OURS.proverId.toString() };
  const makeExecution = (fact: L1Fact) => ({
    ...fact,
    submitter: fact.from,
    payee: OURS.payee.toString(),
    gasPayment: 900n,
    reimbursableGas: 9,
  });
  const executed: RunFacts = {
    ...waiting,
    timestamp: 1500n,
    l1BlockNumber: 125n,
    proof,
    observation: { ...proof, observedAt: 1440 },
    executions: [makeExecution(makeFact(21, PROOF_BLOCK, 4))],
    targetCalls: [{ ...makeFact(21, PROOF_BLOCK, 4), caller: EXECUTOR.toString(), amount: 10n }],
  };
  const settled: RunFacts = {
    ...executed,
    settlement: {
      ...makeFact(22, 122n, 0),
      payee: OURS.payee.toString(),
      gasPayment: 900n,
      netRelayTip: 900n,
      latencyTip: { prover: OURS.proverId.toString(), netTip: 450n },
      protocolFee: 150n,
      credit: reserved - 2400n,
    },
  };
  const balances = { app: 1_000_000_000n - reserved, recipientTokens: 15n };

  const build = (facts: RunFacts, logs = '') =>
    buildRunReport({ manifest, run, facts, balances, events: parseOperatorLogs(logs) });

  /** Logs of an operator that offers its proof and the exit for a block. */
  const makeLogs = (targetBlockNumber: bigint, proofHash = proof.hash, exitHash?: Hex, status = 'accepted') =>
    [
      { time: 1_250_000, msg: 'Created EpochSession 1', uuid: '1', fromCheckpoint: 1, toCheckpoint: 9 },
      { time: 1_260_000, msg: 'Signed an exit for relay request', id: run.requestId, bundleId: 'b', hash: exitHash },
      { time: 1_270_000, msg: 'Offered the proof of epoch 3 to flashbots: accepted', id: 'b', hash: proofHash },
    ]
      .map(entry => jsonStringify({ ...entry, targetBlockNumber, status }))
      .join('\nNot JSON\n');

  it('has each step of a request that was executed and paid for', () => {
    const collections = [{ ...makeFact(30, 130n, 0), beneficiary: OURS.proverId.toString(), amount: 1n }];
    expect(build(settled).outcome).toMatchObject({ isSettled: true, isCollected: false });
    const report = build({ ...settled, collections }, makeLogs(PROOF_BLOCK));
    expect(report.problems).toEqual([]);
    expect(report.outcome).toEqual({
      execution: 'executed',
      executedBy: 'ours',
      latencyTip: 'earned',
      provenBy: 'ours',
      bundle: 'in-order',
      isSettled: true,
      isCollected: true,
    });
    expect(report.times).toEqual({
      submitted: 1100,
      included: 1110,
      checkpointed: 1212,
      proofStarted: 1250,
      proven: 1440,
      observed: 1440,
      executed: 1440,
      settled: 1464,
      collected: 1560,
    });
    const { reserved: taken, ...split } = report.aztec;
    expect(sumBigint(Object.values(split))).toBe(taken);
    expect(report.balances.app.change).toBe(-reserved);
    expect(jsonParseWithSchema(jsonStringify(report), runReportSchema)).toEqual(report);
  });

  it('tells a request that waits from one that expired and one that is not on L2', () => {
    expect(build(waiting).outcome).toMatchObject({ execution: 'waiting', latencyTip: 'pending', isSettled: false });
    expect(build({ ...waiting, timestamp: DEADLINE + 1n }).outcome.execution).toBe('expired');
    const missing = { ...waiting, request: undefined, checkpoint: undefined };
    expect(build(missing).outcome.execution).toBe('not-requested');
  });

  it('does not blame the relayer for what somebody else did first', () => {
    const facts = {
      ...executed,
      executions: [],
      targetCalls: [{ ...makeFact(40, 121n, 0), caller: COMPETITOR, amount: 10n }],
    };
    const report = build(facts);
    expect(report.outcome.execution).toBe('done-by-somebody-else');
    expect(report.outcome.executedBy).toBeUndefined();
    expect(report.problems).toEqual([]);
  });

  it('names another prover or relayer that is paid, which is right', () => {
    const facts: RunFacts = {
      ...settled,
      proof: { ...proof, proverId: COMPETITOR },
      executions: [{ ...makeExecution(makeFact(21, PROOF_BLOCK, 4, COMPETITOR)), payee: COMPETITOR }],
      settlement: { ...settled.settlement!, payee: COMPETITOR, latencyTip: { prover: COMPETITOR, netTip: 450n } },
    };
    const report = build(facts);
    expect(report.outcome).toMatchObject({ executedBy: 'somebody else', provenBy: 'somebody else' });
    expect(report.problems).toEqual([]);
  });

  it('says how far a run is', () => {
    expect(describeRun(run, { ...waiting, request: undefined })).toBe('L2 does not have the request');
    expect(describeRun(run, { ...waiting, checkpoint: undefined })).toContain('in no checkpoint');
    expect(describeRun(run, waiting)).toContain('included in checkpoint 4, L1 has proven 3, call: pending');
    expect(describeRun(run, settled)).toContain('call: executed, tip for the proof: earned, settled');
  });

  it('has a problem if an operator executes for an account that is not its payee', () => {
    // The vault pays whoever the execution says, so nothing on L1 notices.
    const other = address(0xdead).toString();
    const executions = settled.executions.map(execution => ({ ...execution, payee: other }));
    const facts = { ...settled, executions, settlement: { ...settled.settlement!, payee: other } };
    expect(build(facts).problems).toEqual([expect.stringContaining('not for its payee')]);
  });

  it.each<[string, Partial<RunFacts>]>([
    ['executed 2 times', { executions: [...settled.executions, ...settled.executions] }],
    ['the target did nothing', { targetCalls: [] }],
    ['The vault gave', { settlement: { ...settled.settlement!, credit: 0n } }],
    ['who does not have the first proof', { proof: { ...proof, proverId: COMPETITOR } }],
    ['first proof was not found', { proof: undefined }],
    ['which was for', { settlement: { ...settled.settlement!, payee: COMPETITOR } }],
    ['for the execution', { settlement: { ...settled.settlement!, payee: zeroAddress } }],
  ])('has a problem if it is %s', (problem, facts) => {
    expect(build({ ...settled, ...facts }).problems).toEqual([expect.stringContaining(problem)]);
  });

  it('takes what the recipient got from the call, and not from a balance that others change', () => {
    const getProblems = (amount: bigint, recipientTokens: bigint) => {
      const facts = { ...settled, targetCalls: [{ ...settled.targetCalls[0], amount }] };
      return buildRunReport({ manifest, run, facts, balances: { ...balances, recipientTokens } }).problems;
    };
    expect(getProblems(9n, 1000n)).toEqual([expect.stringContaining('The recipient got 9')]);
    expect(getProblems(10n, 0n)).toEqual([]);
  });

  it('has no change for a balance that was not read', () => {
    const report = buildRunReport({ manifest, run, facts: settled, balances: { app: balances.app } });
    expect(Object.keys(report.balances)).toEqual(['app']);
  });

  const laterExecution = { executions: [makeExecution(makeFact(21, PROOF_BLOCK + 1n, 0))] };
  const earlierInBlock = { executions: [makeExecution(makeFact(21, PROOF_BLOCK, 2))] };
  it.each<[string, Partial<RunFacts>, string]>([
    // Nothing in the chain tells who made a block, so without logs it is not known if it was planned.
    ['unknown', {}, ''],
    ['none', laterExecution, ''],
    ['none', earlierInBlock, ''],
    ['in-order', {}, makeLogs(PROOF_BLOCK, proof.hash, hash(21))],
    ['exit-dropped', laterExecution, makeLogs(PROOF_BLOCK)],
    ['exit-dropped', earlierInBlock, makeLogs(PROOF_BLOCK)],
    ['exit-dropped', {}, makeLogs(PROOF_BLOCK, proof.hash, hash(99))],
    ['fallback', {}, makeLogs(PROOF_BLOCK - 1n)],
    [
      'fallback',
      {},
      `${makeLogs(119n, hash(98))}\n${jsonStringify({ time: 1, msg: 'Published epoch proof', transactionHash: proof.hash })}`,
    ],
    ['competitor-won', {}, makeLogs(PROOF_BLOCK, hash(98))],
    ['missed', { ...waiting, proof: undefined }, makeLogs(110n)],
    ['waiting', { ...waiting, proof: undefined }, makeLogs(111n)],
    ['waiting', { ...waiting, proof: undefined }, makeLogs(111n, proof.hash, undefined, 'unknown')],
    ['fallback', {}, makeLogs(PROOF_BLOCK, proof.hash, hash(21), 'refused')],
    ['missed', { ...waiting, proof: undefined }, makeLogs(111n, proof.hash, undefined, 'refused')],
  ])('says %s about the bundle (%#)', (outcome, facts, logs) => {
    expect(build({ ...executed, ...facts }, logs).outcome.bundle).toBe(outcome);
  });

  it('reads the logs that Google Cloud exports, and nothing else from them', () => {
    const jsonPayload = {
      message: 'Published epoch proof to L1 rollup contract',
      transactionHash: hash(1),
      url: 'https://user:secret@rpc.test',
    };
    const entries = [
      { timestamp: '2026-01-02T00:00:00Z', jsonPayload },
      { timestamp: '2026-01-01T00:00:00Z', jsonPayload: { ...jsonPayload, transactionHash: hash(2) } },
      { timestamp: '2026-01-01T00:00:00Z', textPayload: 'something' },
      { jsonPayload },
      null,
    ];
    expect(parseOperatorLogs(JSON.stringify(entries))).toEqual([
      { type: 'proof-published', hash: hash(2), time: Date.parse('2026-01-01T00:00:00Z') },
      { type: 'proof-published', hash: hash(1), time: Date.parse('2026-01-02T00:00:00Z') },
    ]);
  });
});
