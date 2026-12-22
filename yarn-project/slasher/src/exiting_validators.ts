import type { EpochCache } from '@aztec-labs/epoch-cache';
import {
  AttesterStatus,
  type RollupContract,
  type SlasherContract,
  type SlashingProposerContract,
} from '@aztec-labs/ethereum/contracts';
import { maxBigint, minBigint, sumBigint } from '@aztec-labs/foundation/bigint';
import { times } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { getSlotAtTimestamp } from '@aztec-labs/stdlib/epoch-helpers';
import { getEpochsForRound, getRoundForSlot } from '@aztec-labs/stdlib/slashing';
import type { Hex } from 'viem';

import type { SlashRoundMonitorSettings } from './slash_round_monitor.js';

/** Slashing parameters of the L1 contracts that determine which pending slashes eject a validator. */
export type ExitingValidatorsSettings = SlashRoundMonitorSettings & {
  slashingOffsetInRounds: number;
  slashingLifetimeInRounds: number;
  slashingQuorumSize: number;
  /** A slash that leaves a validator with less stake than this ejects it from the validator set. */
  localEjectionThreshold: bigint;
};

/** The L1 state behind a decision to skip an inactivity vote. */
export type ExitingValidator = {
  validator: EthAddress;
  status: AttesterStatus;
  effectiveBalance: bigint;
  /** Sum of the slashes pending execution. Only looked up for validators that are still active. */
  pendingPenalties?: bigint;
};

/**
 * Identifies validators that have left the active set or whose pending penalties would trigger ejection.
 *
 * The pending slashes are those of closed rounds before `currentRound` that can still be executed, reached quorum, and
 * are not vetoed. They are assumed to execute, even if slashing is paused, since a pause can be lifted early. All state
 * that can change is read from L1 at the same block, so a slash is never counted both as pending and in the stake.
 *
 * After a rotation we intentionally ignore penalties that the previous slasher can still execute.
 * @param currentRound - The round being voted on, which may not have started yet at the latest L1 block
 * @param signal - Once aborted, no further L1 requests are sent
 */
export async function getExitingValidators(
  validators: EthAddress[],
  currentRound: bigint,
  deps: {
    rollup: RollupContract;
    slashingProposer: SlashingProposerContract;
    slasher: SlasherContract;
    epochCache: Pick<EpochCache, 'getFinalizedCommittee'>;
  },
  settings: ExitingValidatorsSettings,
  signal: AbortSignal,
): Promise<{ exitingValidators: ExitingValidator[]; l1BlockNumber: bigint; l1BlockHash: Hex }> {
  signal.throwIfAborted();
  const { rollup, slashingProposer, slasher, epochCache } = deps;
  const {
    hash: l1BlockHash,
    number: l1BlockNumber,
    timestamp,
  } = await rollup.client.getBlock({ blockTag: 'latest', includeTransactions: false });

  // Voting opens at the offset round, so no earlier round has slashes
  const oldestRound = maxBigint(
    BigInt(settings.slashingOffsetInRounds),
    currentRound - BigInt(settings.slashingLifetimeInRounds),
  );
  // Votes are cast for an upcoming slot, so the round before the current one may still be open at this block
  const openRound = minBigint(currentRound, getRoundForSlot(getSlotAtTimestamp(timestamp, settings), settings).round);
  const rounds = times(Number(maxBigint(0n, openRound - oldestRound)), i => oldestRound + BigInt(i));

  signal.throwIfAborted();
  const [views, roundInfos] = await Promise.all([
    rollup.getAttesterViews(validators, l1BlockHash),
    slashingProposer.getRounds(rounds, l1BlockHash),
  ]);
  signal.throwIfAborted();

  const isActive = (i: number) => views[i].status === AttesterStatus.VALIDATING;
  const activeValidators = validators.filter((_, i) => isActive(i));

  // The round count only rules out impossible quorums. The tally checks each committee position separately.
  const pendingRounds = rounds.filter(
    (_, i) => !roundInfos[i].isExecuted && roundInfos[i].voteCount >= settings.slashingQuorumSize,
  );
  const payloads =
    activeValidators.length > 0
      ? await slashingProposer.getPayloadsTargeting(activeValidators, pendingRounds, l1BlockHash, {
          committees: getFinalizedSlashTargetCommittees(pendingRounds, epochCache, settings),
          signal,
        })
      : [];
  signal.throwIfAborted();
  const vetoed = await slasher.arePayloadsVetoed(
    payloads.map(p => p.address),
    l1BlockHash,
  );
  const pendingSlashes = payloads.filter((_, i) => !vetoed[i]).flatMap(p => p.actions);

  const exitingValidators = validators
    .map((validator, i): ExitingValidator => {
      const { status, effectiveBalance } = views[i];
      const penalties = pendingSlashes.filter(s => s.validator.equals(validator)).map(s => s.slashAmount);
      return {
        validator,
        status,
        effectiveBalance,
        pendingPenalties: isActive(i) ? sumBigint(penalties) : undefined,
      };
    })
    .filter(
      ({ effectiveBalance, pendingPenalties }) =>
        pendingPenalties === undefined || effectiveBalance - pendingPenalties < settings.localEjectionThreshold,
    );
  return { exitingValidators, l1BlockNumber, l1BlockHash };
}

/**
 * L1 tallies votes by seat, so use the cache only when every target epoch has a finalized committee in L1 order.
 */
function getFinalizedSlashTargetCommittees(
  rounds: bigint[],
  epochCache: Pick<EpochCache, 'getFinalizedCommittee'>,
  settings: ExitingValidatorsSettings,
): Map<bigint, EthAddress[][]> {
  const result = new Map<bigint, EthAddress[][]>();
  for (const round of rounds) {
    const epochs = getEpochsForRound(round - BigInt(settings.slashingOffsetInRounds), settings);
    const committees = epochs.map(epoch => epochCache.getFinalizedCommittee(epoch));
    if (committees.every(committee => committee !== undefined)) {
      result.set(round, committees);
    }
  }
  return result;
}
