import { RollupAbi } from '@aztec-foundation/l1-artifacts';

import { asyncMap } from '@aztec-labs/foundation/async-map';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { RelayTestAnswersAbi, RelayTestPortalAbi, RelayTestSweepAbi } from '@aztec-labs/l1-contracts.js';
import { readInRanges } from '@aztec-labs/relay-deployment';
import { RELAY_EXECUTOR_ABI, RELAY_VAULT_ABI, computeWithdrawalId } from '@aztec-labs/relay-lib';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import type { Address, Hex } from 'viem';

import { getRequestOperation } from './requests.js';
import type { LiveRun } from './run.js';
import type { LiveSession } from './session.js';

type EventLocation = { transactionHash: Hex; blockNumber: bigint };

/** An L1 transaction with something about a run. */
export type L1Fact = {
  hash: Hex;
  blockNumber: bigint;
  /** Where it is in its block. */
  index: number;
  /** Time of its block, in seconds. */
  timestamp: bigint;
  from: Address;
  /** What it cost in total, in wei. It can have the work of other requests too. */
  cost: bigint;
};

/** What both chains say about a run. */
export type RunFacts = {
  /** Time of the last L1 block, in seconds. */
  timestamp: bigint;
  /** L1 block that all this is from. */
  l1BlockNumber: bigint;
  /** The last one with a proof on L1. */
  provenCheckpoint: bigint;
  request?: { txHash: TxHash; blockNumber: number; timestamp: bigint; fee: bigint };
  checkpoint?: { number: number; blockNumber: bigint; timestamp: bigint };
  /** The first proof of the checkpoint. */
  proof?: L1Fact & { proverId: Address };
  /** When the vault learned of the proof. */
  observation?: L1Fact & { observedAt: number };
  /** There can never be more than one. */
  executions: (L1Fact & { submitter: Address; payee: Address; gasPayment: bigint; reimbursableGas: number })[];
  /** What the target logged, no matter who called it. */
  targetCalls: (L1Fact & { caller?: Address; /** Tokens that the recipient got. */ amount?: bigint })[];
  settlement?: L1Fact & {
    payee: Address;
    gasPayment: bigint;
    netRelayTip: bigint;
    credit: bigint;
    latencyTip?: { prover: Address; netTip: bigint };
    protocolFee: bigint;
  };
  /**
   * The payment of the vault to the prover with the latency tip, which has all that the vault owed it by then. The
   * settlement itself pays the relayer.
   */
  collections: (L1Fact & { beneficiary: Address; amount: bigint })[];
};

/** Reads from both chains all that happened with a run. It never depends on what an operator says. */
export async function readRunFacts(session: LiveSession, run: LiveRun): Promise<RunFacts> {
  const head = await session.client.getBlock({ includeTransactions: false });
  if (head.number < run.fromBlock) {
    throw new Error(`The L1 RPC is behind: it is at block ${head.number}, and the run started at ${run.fromBlock}`);
  }
  const l2Facts = await readL2Facts(session, run);
  const reader = new L1Reader(session, run, head.number);
  const provenCheckpoint = await session.client.readContract({
    address: session.manifest.rollup.toString(),
    abi: RollupAbi,
    functionName: 'getProvenCheckpointNumber',
    blockNumber: head.number,
  });
  return {
    timestamp: head.timestamp,
    l1BlockNumber: head.number,
    provenCheckpoint,
    ...l2Facts,
    ...(l2Facts.checkpoint && (await reader.readProof(BigInt(l2Facts.checkpoint.number)))),
    executions: await reader.readExecutions(),
    targetCalls: await reader.readTargetCalls(),
    ...(await reader.readSettlement()),
  };
}

async function readL2Facts({ node, journal }: LiveSession, run: LiveRun): Promise<Partial<RunFacts>> {
  const { attempts = [], included } = journal.getL2Operation(getRequestOperation(run)) ?? {};
  const makeUnknownError = (txHash: string) =>
    new Error(
      `The state of run ${run.id} is unknown, since the L2 node does not have all of transaction ${txHash}, which has its ` +
        `request. It can hold AZTEC of its app. Use a node that has it.`,
    );
  for (const { hash } of attempts) {
    const receipt = await node.getTxReceipt(hash);
    if (!receipt.isMined() || receipt.hasExecutionReverted()) {
      continue;
    }
    const block = await node.getBlockData(receipt.blockNumber);
    if (!block) {
      throw makeUnknownError(hash.toString());
    }
    const request = {
      txHash: hash,
      blockNumber: receipt.blockNumber,
      timestamp: block.header.globalVariables.timestamp,
      fee: receipt.transactionFee,
    };
    const { checkpointNumber } = block;
    const [checkpoint] = await node.getCheckpointsData({ from: checkpointNumber, limit: 1 });
    if (!checkpoint || checkpoint.checkpointNumber !== checkpointNumber) {
      return { request };
    }
    const { blockNumber, timestamp } = checkpoint.l1;
    return { request, checkpoint: { number: checkpointNumber, blockNumber, timestamp } };
  }
  if (included) {
    throw makeUnknownError(included.hash);
  }
  return {};
}

/** Reads the events of a run on L1 up to one block, so that all that it returns is from the same one. */
class L1Reader {
  private readonly client: LiveSession['client'];

  constructor(
    private readonly session: LiveSession,
    private readonly run: LiveRun,
    private readonly lastBlock: bigint,
  ) {
    this.client = session.client;
  }

  /** Finds the first proof of a checkpoint, and when the vault learned of it. */
  public async readProof(checkpoint: bigint): Promise<Pick<RunFacts, 'proof' | 'observation'>> {
    const { manifest, deployment } = this.session;
    const rollup = { address: manifest.rollup.toString(), abi: RollupAbi } as const;
    const proofs = await this.read(range =>
      this.client.getContractEvents({ ...rollup, eventName: 'L2ProofVerified', strict: true, ...range }),
    );
    const vault = { address: deployment.vault.toString(), abi: RELAY_VAULT_ABI } as const;
    const observations = await this.read(range =>
      this.client.getContractEvents({ ...vault, eventName: 'ProofObserved', strict: true, ...range }),
    );
    const proof = proofs.find(({ args }) => args.checkpointNumber >= checkpoint);
    const observation = observations.find(
      ({ args }) => args.firstNewCheckpoint <= checkpoint && checkpoint <= args.lastNewCheckpoint,
    );
    return {
      proof: proof && { ...(await this.toFact(proof)), proverId: proof.args.proverId },
      observation: observation && { ...(await this.toFact(observation)), observedAt: observation.args.observedAt },
    };
  }

  public async readExecutions(): Promise<RunFacts['executions']> {
    const requestId = this.run.requestId.toString();
    const events = await asyncMap(this.session.manifest.executors, ({ address }) =>
      this.read(range =>
        this.client.getContractEvents({
          address: address.toString(),
          abi: RELAY_EXECUTOR_ABI,
          eventName: 'CallExecuted',
          args: { requestId },
          strict: true,
          ...range,
        }),
      ),
    );
    return await asyncMap(events.flat(), async event => {
      const { submitter, payee, gasPayment, reimbursableGas } = event.args;
      return { ...(await this.toFact(event)), submitter, payee, gasPayment, reimbursableGas };
    });
  }

  /** Finds the calls that did what the run asks for, whether or not they came from the executor. */
  public async readTargetCalls(): Promise<RunFacts['targetCalls']> {
    const { fixtures, deployment, journal } = this.session;
    const { action, core } = this.run;
    const { sweep, portal, answers } = fixtures.l1;
    switch (action.type) {
      case 'sweep': {
        const target = { address: sweep.address.toString(), abi: RelayTestSweepAbi, eventName: 'Swept' } as const;
        const args = { runId: action.runId.toString() };
        return await this.toCalls(
          await this.read(range => this.client.getContractEvents({ ...target, args, strict: true, ...range })),
        );
      }
      case 'exit': {
        const target = { address: portal.address.toString(), abi: RelayTestPortalAbi, eventName: 'Exited' } as const;
        const args = { exitId: core.salt.toString() };
        return await this.toCalls(
          await this.read(range => this.client.getContractEvents({ ...target, args, strict: true, ...range })),
        );
      }
      case 'server':
      case 'resolver': {
        const target = {
          address: answers.address.toString(),
          abi: RelayTestAnswersAbi,
          eventName: 'Answered',
        } as const;
        const args = { question: action.question.toString() };
        return await this.toCalls(
          await this.read(range => this.client.getContractEvents({ ...target, args, strict: true, ...range })),
        );
      }
      case 'withdrawal': {
        const withdrawal = {
          app: core.app,
          salt: core.salt,
          amount: action.amount,
          recipient: journal.config.recovery,
        };
        const args = { withdrawalId: computeWithdrawalId(withdrawal, deployment).toString() };
        const target = {
          address: deployment.vault.toString(),
          abi: RELAY_VAULT_ABI,
          eventName: 'WithdrawalFinalized',
        } as const;
        const events = await this.read(range => this.client.getContractEvents({ ...target, args, ...range }));
        return await asyncMap(events, event => this.toFact(event));
      }
      case 'proof':
        return [];
    }
  }

  /** Reads how the vault split what the app paid, and when the prover collected its part. */
  public async readSettlement(): Promise<Pick<RunFacts, 'settlement' | 'collections'>> {
    const vault = { address: this.session.deployment.vault.toString(), abi: RELAY_VAULT_ABI, strict: true } as const;
    const args = { requestId: this.run.requestId.toString() };
    const [settled] = await this.read(range =>
      this.client.getContractEvents({ ...vault, eventName: 'RequestSettled', args, ...range }),
    );
    if (!settled) {
      return { settlement: undefined, collections: [] };
    }
    // The vault logs these in the same transaction.
    const block = { fromBlock: settled.blockNumber, toBlock: settled.blockNumber };
    const [tip] = await this.client.getContractEvents({ ...vault, eventName: 'LatencyTipAccrued', args, ...block });
    const fees = await this.client.getContractEvents({ ...vault, eventName: 'ProtocolFeeAccrued', args, ...block });

    const { payee, gasPayment, netRelayTip, sponsorCredit: credit } = settled.args;
    const readCollected = (prover: Address) =>
      this.read(range =>
        this.client.getContractEvents({ ...vault, eventName: 'Collected', args: { beneficiary: prover }, ...range }),
      );
    const collected = tip ? await readCollected(tip.args.prover) : [];
    const isAfter = ({ blockNumber, logIndex }: (typeof collected)[number]) =>
      blockNumber === settled.blockNumber ? logIndex > settled.logIndex : blockNumber > settled.blockNumber;
    return {
      settlement: {
        ...(await this.toFact(settled)),
        payee,
        gasPayment,
        netRelayTip,
        credit,
        latencyTip: tip && { prover: tip.args.prover, netTip: tip.args.netTip },
        protocolFee: sumBigint(fees.map(({ args }) => args.amount)),
      },
      // The first one leaves nothing of this request, so the later ones are for others.
      collections: await asyncMap(collected.filter(isAfter).slice(0, 1), async event => ({
        ...(await this.toFact(event)),
        ...event.args,
      })),
    };
  }

  private read<T>(getEvents: (range: { fromBlock: bigint; toBlock: bigint }) => Promise<T[]>): Promise<T[]> {
    return readInRanges(this.run.fromBlock, this.lastBlock, getEvents);
  }

  private toCalls(
    events: (EventLocation & { args: { caller?: Address; amount?: bigint } })[],
  ): Promise<RunFacts['targetCalls']> {
    return asyncMap(events, async event => ({
      ...(await this.toFact(event)),
      caller: event.args.caller,
      amount: event.args.amount,
    }));
  }

  private async toFact({ transactionHash: hash, blockNumber }: EventLocation): Promise<L1Fact> {
    const {
      transactionIndex: index,
      from,
      gasUsed,
      effectiveGasPrice,
    } = await this.client.getTransactionReceipt({ hash });
    const { timestamp } = await this.client.getBlock({ blockNumber, includeTransactions: false });
    return { hash, blockNumber, index, timestamp, from, cost: gasUsed * effectiveGasPrice };
  }
}
