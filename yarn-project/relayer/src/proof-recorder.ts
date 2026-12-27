import { maxBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import type { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { DateProvider } from '@aztec-labs/foundation/timer';
import { RELAY_VAULT_ABI, unpackRelayTerms } from '@aztec-labs/relay-lib';
import { type Log, encodeFunctionData, isAddressEqual, parseEventLogs } from 'viem';

import { computeNetTip } from './call-assembler.js';
import { aztecToWei } from './call-price.js';
import type { CanonicalL1State } from './l1-state.js';
import { type RelayRequest, isExecutedByRelayer, isIncluded } from './request.js';
import { VAULT_GAS } from './vault-costs.js';
import type { VaultSender } from './vault-sender.js';
import { getProofRecordTask } from './work-keys.js';

/** How long to leave out a tip that a proof would not earn now. An L1 reorg can change that. */
const RECHECK_MS = 10 * 60_000;

/** A latency tip that a proof can still earn, if the vault sees it in time. */
type OpenTip = {
  readonly checkpoint: CheckpointNumber;
  readonly amount: bigint;
  /** In seconds. */
  readonly deadline: bigint;
  /** Whether the relayer executes the same request, or did, and then settles it for that anyway. */
  readonly isExecuted: boolean;
  checkAtMs: number;
};

export type ProofRecorderDeps = {
  sender: Pick<VaultSender, 'openSlot' | 'simulate' | 'send'>;
  vault: EthAddress;
  proverIds: EthAddress[];
  /** Most to pay per gas, in wei. */
  maxGasPrice: bigint;
  /** IDs of the executors in the vault that the operator uses. */
  executionAuthorityIds: number[];
  dateProvider: DateProvider;
};

/**
 * Tells the vault that a checkpoint is proven, when a latency tip of the operator depends on it. The vault only learns of
 * a proof when someone does this or settles a request of the same epoch, and pays the tip if that was before its deadline.
 */
export class ProofRecorder {
  private readonly tips = new Map<string, OpenTip>();

  constructor(private readonly deps: ProofRecorderDeps) {}

  public reset(): void {
    this.tips.clear();
  }

  /** Has to be called with each request in the store, and with undefined once one is removed. */
  public track(id: Fr, request: RelayRequest | undefined): void {
    const { latencyTip: amount, latencyDeadline: deadline } = request
      ? unpackRelayTerms(request.core)
      : { latencyTip: 0n, latencyDeadline: 0n };
    const isOpen = amount > 0n && deadline * 1000n >= BigInt(this.deps.dateProvider.now());
    if (request && isIncluded(request) && isOpen && this.canSettle(request)) {
      this.tips.set(id.toString(), {
        checkpoint: request.inclusion.checkpointNumber,
        amount,
        deadline,
        isExecuted: isExecutedByRelayer(request),
        checkAtMs: 0,
      });
    } else {
      this.tips.delete(id.toString());
    }
  }

  /**
   * Records the last proof if that earns more than it costs, once the tips are settled.
   * @returns Whether to try again on the same L1 block, because no account was free.
   */
  public async run(state: CanonicalL1State, signal: AbortSignal): Promise<boolean> {
    const { sender, vault, maxGasPrice, dateProvider } = this.deps;
    const { baseFee } = state.nextBlock;
    const tips = await this.findWonTips(state);
    if ((await this.computeIncome(tips, state, baseFee)) <= VAULT_GAS.record.least * baseFee) {
      return false;
    }

    const { checkpoint, rootCount } = await state.getProvenTip();
    // Nobody can record the proof once a later epoch is proven, so it cannot wait for the executions.
    const opened = await sender.openSlot(getProofRecordTask(checkpoint), state, { maxGasPrice, priority: 'urgent' });
    if (typeof opened === 'string') {
      return opened === 'busy';
    }
    using slot = opened;
    // The vault takes the count as a hint that saves gas, and ignores it if it is wrong.
    const data = encodeFunctionData({
      abi: RELAY_VAULT_ABI,
      functionName: 'recordProvenCheckpoint',
      args: [rootCount],
    });
    const call = await sender.simulate(slot, data);
    if (!call) {
      // That says nothing about the tips, and they may not last until a later check.
      return false;
    }
    const isEarnedBy = (logs: Log[]) => {
      const events = parseEventLogs({
        abi: RELAY_VAULT_ABI,
        eventName: 'ProofObserved',
        logs: logs.filter(log => isAddressEqual(log.address, vault.toString())),
      });
      return ({ checkpoint }: OpenTip) =>
        events.some(({ args }) => args.firstNewCheckpoint <= checkpoint && checkpoint <= args.lastNewCheckpoint);
    };
    const earned = tips.filter(isEarnedBy(call.logs));
    // Someone recorded the others, or nobody can any more.
    tips.filter(tip => !earned.includes(tip)).forEach(tip => (tip.checkAtMs = dateProvider.now() + RECHECK_MS));
    if (earned.length === 0) {
      return false;
    }
    if ((await this.computeIncome(earned, state, slot.gasPrice)) <= call.cost) {
      return false;
    }
    return !(await sender.send(slot, call, signal));
  }

  /** Returns what some tips are worth once they are settled, in wei. */
  private async computeIncome(tips: OpenTip[], state: CanonicalL1State, gasPrice: bigint): Promise<bigint> {
    const settlementCost = VAULT_GAS.settle.marginal * gasPrice;
    const incomes = await Promise.all(
      tips.map(async ({ amount, deadline, isExecuted }) => {
        const income = aztecToWei(await computeNetTip(amount, deadline, state), state.ethPerFeeAsset);
        return isExecuted ? income : maxBigint(income - settlementCost, 0n);
      }),
    );
    return sumBigint(incomes);
  }

  /**
   * Whether an executor cannot keep the tip of a request from being paid. The vault asks the one that the request names if
   * it executed it, and one that the operator does not know could make every settlement fail.
   */
  private canSettle({ core }: RelayRequest): boolean {
    const { executionAuthorityId } = unpackRelayTerms(core);
    return core.payloadHash.isZero() || this.deps.executionAuthorityIds.includes(executionAuthorityId);
  }

  /** Returns the tips that a prover of the operator won if the vault sees its proof in the next L1 block. */
  private async findWonTips(state: CanonicalL1State): Promise<OpenTip[]> {
    const { proverIds, dateProvider } = this.deps;
    const now = dateProvider.now();
    for (const [key, { deadline }] of this.tips) {
      if (deadline < state.nextBlock.timestamp) {
        this.tips.delete(key);
      }
    }
    const due = [...this.tips.values()].filter(({ checkAtMs }) => checkAtMs <= now);
    due.sort((a, b) => a.checkpoint - b.checkpoint);
    const won: OpenTip[] = [];
    for (const tip of due) {
      const prover = await state.getFirstProver(tip.checkpoint);
      if (!prover) {
        break;
      }
      if (proverIds.some(id => id.equals(prover))) {
        won.push(tip);
      } else {
        tip.checkAtMs = now + RECHECK_MS;
      }
    }
    return won;
  }
}
