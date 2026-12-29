import { asyncMap } from '@aztec-labs/foundation/async-map';
import { minBigint } from '@aztec-labs/foundation/bigint';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { RelayWithdrawal } from '@aztec-labs/relay-lib';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { formatEther } from 'viem';

import { finalizeWithdrawal, getAppBalance, recoverCredits } from './actions.js';
import { readRunFacts } from './facts.js';
import { settleUnexecuted } from './follow.js';
import type { LiveWithdrawal } from './journal.js';
import { sendL2 } from './journaled_client.js';
import { poll } from './poll.js';
import { getRequestOperation } from './requests.js';
import { LIVE_APP_NAMES, type LiveRun } from './run.js';
import { type LiveSession, assertSameVersion, getL2Contract } from './session.js';

/** What came back from the apps, and what did not yet. */
export type WithdrawResult = {
  /** Withdrawals that the vault paid to the recovery account, now or before. */
  paid: LiveWithdrawal[];
  /** Runs whose requests still hold AZTEC of their app, which a later call can bring back. */
  open: LiveRun[];
};

type RequestedWithdrawal = LiveWithdrawal & { txHash: TxHash };

/**
 * Brings back all the AZTEC of the apps: settles what nobody executed in time, collects the credits, withdraws the
 * balances, and pays the withdrawals on L1 once their epochs are proven. Call it again to go on after a failure.
 */
export async function withdrawAll(session: LiveSession): Promise<WithdrawResult> {
  const { journal, client, fixtures, polling, log } = session;
  const open: LiveRun[] = [];
  for (const run of journal.runs) {
    if (!(await tryToClose(session, run))) {
      open.push(run);
    }
  }

  const head = await client.getBlockNumber({ cacheTime: 0 });
  // Also what a setup that stopped halfway deposited, before any run.
  const sent = journal.operations.flatMap(([, { chain, included }]) =>
    chain === 'l1' && included ? [included.blockNumber] : [],
  );
  const fromBlock = [...sent, ...journal.runs.map(run => run.fromBlock)].reduce((a, b) => minBigint(a, b), head);
  for (const app of LIVE_APP_NAMES) {
    const address = journal.apps[app];
    await recoverCredits(session, address, fromBlock);
    const amount = await getAppBalance(session, address);
    if (amount > 0n) {
      assertSameVersion(session, `App ${app} still has ${formatEther(amount)} AZTEC at ${address}. `);
      const withdrawal = { app, salt: Fr.random(), amount };
      await journal.addWithdrawal(withdrawal);
      const { methods } = getL2Contract(session, fixtures.apps[app]);
      await sendL2(session, getWithdrawalOperation(withdrawal), methods.withdraw(withdrawal.salt, amount));
    }
  }

  const requested = getRequestedWithdrawals(session);
  log.info(`Waiting for the proofs of ${requested.length} withdrawals`);
  const paid = await asyncMap(requested, async ({ txHash, ...withdrawal }) => {
    const { app, salt, amount } = withdrawal;
    const recipient = journal.config.recovery;
    const l1Withdrawal: RelayWithdrawal = { app: journal.apps[app], salt, amount, recipient };
    await poll(`the proof of the withdrawal of ${app}`, polling, async () =>
      (await finalizeWithdrawal(session, l1Withdrawal, txHash, fromBlock)) ? true : undefined,
    );
    return withdrawal;
  });
  return { paid, open };
}

/** Settles the request of a run if nobody can execute it any more. Returns whether it holds nothing of its app. */
async function tryToClose(session: LiveSession, run: LiveRun): Promise<boolean> {
  let facts = await readRunFacts(session, run);
  if (facts.request && !facts.settlement) {
    await settleUnexecuted(session, run, facts);
    facts = await readRunFacts(session, run);
  }
  // Without a request, this one never got to the chain, and it is sent only if somebody runs it again.
  return facts.settlement !== undefined || !facts.request;
}

/** Returns the withdrawals that L2 has, also the ones that a relayer had to finish. */
function getRequestedWithdrawals({ journal }: LiveSession): RequestedWithdrawal[] {
  const fromRuns = journal.runs.flatMap(run => {
    const { action, app, core } = run;
    const isWithdrawal = action.type === 'withdrawal';
    return isWithdrawal ? [{ name: getRequestOperation(run), app, salt: core.salt, amount: action.amount }] : [];
  });
  const others = journal.withdrawals.map(other => ({ name: getWithdrawalOperation(other), ...other }));
  return [...fromRuns, ...others].flatMap(({ name, ...withdrawal }) => {
    const hash = journal.getL2Operation(name)?.included?.hash;
    return hash ? [{ ...withdrawal, txHash: TxHash.fromString(hash) }] : [];
  });
}

function getWithdrawalOperation({ app, salt }: LiveWithdrawal): string {
  return `withdraw:${app}:${salt}`;
}
