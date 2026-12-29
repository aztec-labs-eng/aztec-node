import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { sleep } from '@aztec-labs/foundation/sleep';
import { Timer } from '@aztec-labs/foundation/timer';
import { RELAY_VAULT_ABI, type SentCredit, encodePushCredits } from '@aztec-labs/relay-lib';
import { type AppCredit, getCreditStatus, readAppCredits, readSpendableBalance } from '@aztec-labs/relay-lib/client';
import type { Hex } from 'viem';

import { type L2Sender, type RelayClientContext, requireL2 } from './context.js';

/** How long to wait for something, by default, before returning how it is. */
export const DEFAULT_TIMEOUT_S = 600;

/** Options to recover the credits of an app. */
export type RecoverCreditsOptions = Partial<L2Sender> & {
  /** An L1 block from before the first credit that can be missing. By default, the one of the deployment. */
  fromBlock?: bigint;
  /** Only reads what there is to do. */
  dryRun?: boolean;
  /** How long to wait for all the credits. */
  timeoutS?: number;
};

/** What was done to bring the credits of an app to its balance, and what is left. Call it again to go on. */
export type CreditRecovery = {
  /** The L1 transaction that sent what was in the vault, if there was something. */
  pushTransactionHash?: Hex;
  /** What is still in the vault, in AZTEC base units. */
  pendingInVault: bigint;
  /** Credits that are in the balance now and were not before, whoever delivered them. */
  delivered: AppCredit[];
  /** Credits that are not in the balance yet. */
  waiting: AppCredit[];
  /** What the app can spend now, in AZTEC base units. */
  balance: bigint;
};

/**
 * Sends to an app all that the vault owes it, and delivers all that the vault sent it, whoever asked for it. The vault and
 * the ledger only do each thing once, so calling this again never counts anything twice.
 */
export async function recoverCredits(
  context: RelayClientContext,
  app: AztecAddress,
  { from, fee, fromBlock, dryRun = false, timeoutS = DEFAULT_TIMEOUT_S }: RecoverCreditsOptions = {},
): Promise<CreditRecovery> {
  const timer = new Timer();
  const { l1, node, ledger, deployment, manifest, chainTip, senders, pollingIntervalMs } = context;
  const readPending = () =>
    l1.readContract({
      address: deployment.vault.toString(),
      abi: RELAY_VAULT_ABI,
      functionName: 'pendingCredits',
      args: [app.toString()],
    });
  let pushTransactionHash: Hex | undefined;
  if (!dryRun && l1.account && (await readPending()) > 0n) {
    const call = {
      chainId: deployment.l1ChainId,
      to: deployment.vault.toString(),
      data: encodePushCredits(app),
      value: 0n,
    };
    try {
      ({ transactionHash: pushTransactionHash } = await senders.sendL1(`push-credits:${app}`, call));
    } catch (err) {
      // Somebody else can send them first, which makes this one revert.
      if ((await readPending()) > 0n) {
        throw err;
      }
    }
  }

  const range = {
    fromBlock: fromBlock ?? BigInt(manifest.preparedAtBlock),
    toBlock: await l1.getBlockNumber({ cacheTime: 0 }),
  };
  const credits = await readAppCredits(app, deployment, { l1, node }, chainTip, range);
  let waiting = credits.filter(({ status }) => status !== 'delivered');
  const delivered: AppCredit[] = [];
  while (!dryRun && from && ledger) {
    const before = waiting;
    waiting = [];
    for (const credit of before) {
      const status = await tryDeliverCredit(context, credit, { from, fee });
      (status === 'delivered' ? delivered : waiting).push({ ...credit, status });
    }
    if (waiting.length === 0 || timer.s() >= timeoutS) {
      break;
    }
    await sleep(pollingIntervalMs);
  }
  return {
    pushTransactionHash,
    pendingInVault: await readPending(),
    delivered,
    waiting,
    balance: await readSpendableBalance(app, deployment, node, chainTip),
  };
}

/**
 * Delivers a credit, if L2 has its message and nobody delivered it.
 * @returns How the credit is afterwards, on the chain tip of the client.
 */
export async function tryDeliverCredit(
  context: RelayClientContext,
  credit: SentCredit,
  sender: L2Sender,
): Promise<AppCredit['status']> {
  const { node, deployment, chainTip, senders } = context;
  const ledger = requireL2(context, sender.from);
  const status = await getCreditStatus(credit, deployment, node, chainTip);
  if (status !== 'deliverable') {
    return status;
  }
  const isDelivered = async () => (await getCreditStatus(credit, deployment, node, 'latest')) === 'delivered';
  if (!(await isDelivered())) {
    const { app, amount, leafIndex, messageHash } = credit;
    try {
      await senders.sendL2(`credit:${messageHash}`, ledger.methods.credit_public(app, amount, leafIndex), sender);
    } catch (err) {
      // The ledger takes each credit once, so this fails if somebody else delivers it meanwhile.
      if (!(await isDelivered())) {
        throw err;
      }
    }
  }
  return await getCreditStatus(credit, deployment, node, chainTip);
}
