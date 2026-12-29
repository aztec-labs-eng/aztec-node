import { TestERC20Abi } from '@aztec-foundation/l1-artifacts';

import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayTestPortalAbi } from '@aztec-labs/l1-contracts.js';
import {
  CREDIT_SECRET,
  type OutboxWitness,
  RELAY_VAULT_ABI,
  type RelayWithdrawal,
  computeWithdrawalId,
  createRelayWithdrawalRecord,
  encodeDeposit,
  toOutboxWitness,
} from '@aztec-labs/relay-lib';
import { describeWithdrawalStatus, getWithdrawalStatus, readSpendableBalance } from '@aztec-labs/relay-lib/client';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeFeeJuiceMessageNullifier, lookUpL1ToL2MessageWitness } from '@aztec-labs/stdlib/messaging';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { encodeFunctionData, isAddressEqual, parseEventLogs } from 'viem';

import { LiveTestError } from './errors.js';
import { sendL2 } from './journaled_client.js';
import { poll } from './poll.js';
import { type LiveSession, getL2Contract } from './session.js';

// Each action has a name in the journal, and only happens once for each name.

/** Returns the AZTEC token, as the vault has it. */
export async function getAztecToken({ client, deployment }: LiveSession): Promise<EthAddress> {
  const address = deployment.vault.toString();
  return EthAddress.fromString(await client.readContract({ address, abi: RELAY_VAULT_ABI, functionName: 'AZTEC' }));
}

/** Returns the tokens of an L1 account. */
export function getL1Balance({ client }: Pick<LiveSession, 'client'>, token: EthAddress, owner: EthAddress) {
  const args = [owner.toString()] as const;
  return client.readContract({ address: token.toString(), abi: TestERC20Abi, functionName: 'balanceOf', args });
}

/** Returns what an app can spend, according to the ledger. */
export function getAppBalance({ node, deployment }: LiveSession, app: AztecAddress): Promise<bigint> {
  return readSpendableBalance(app, deployment, node, 'checkpointed');
}

/** Mints test tokens to the account of the tests on L1. */
export async function mintTestTokens({ l1, fixtures, journal }: LiveSession, name: string, amount: bigint) {
  const args = [journal.config.l1Account.toString(), amount] as const;
  await l1.send(name, {
    to: fixtures.l1.token.address,
    data: encodeFunctionData({ abi: TestERC20Abi, functionName: 'mint', args }),
  });
}

/** Lets a contract take tokens for one deposit, which has to come right after. */
export async function approve(
  { l1 }: LiveSession,
  name: string,
  token: EthAddress,
  spender: EthAddress,
  amount: bigint,
) {
  const args = [spender.toString(), amount] as const;
  await l1.send(`approve:${name}`, {
    to: token,
    data: encodeFunctionData({ abi: TestERC20Abi, functionName: 'approve', args }),
  });
}

/** Takes test tokens from L1 to the private balance of the account of the tests on L2. */
export async function bridgeTestTokens(session: LiveSession, name: string, amount: bigint): Promise<void> {
  const { l1, fixtures } = session;
  const portal = fixtures.l1.portal.address;
  await approve(session, name, fixtures.l1.token.address, portal, amount);
  const data = encodeFunctionData({ abi: RelayTestPortalAbi, functionName: 'deposit', args: [amount] });
  const { logs } = await l1.send(name, { to: portal, data });
  const [{ args }] = parseEventLogs({
    abi: RelayTestPortalAbi,
    eventName: 'Deposited',
    logs: logs.filter(({ address }) => isAddressEqual(address, portal.toString())),
  });
  const { bridge } = fixtures.l2;
  await consumeMessage(session, bridge.instance.address, Fr.fromHexString(args.messageHash), () =>
    sendL2(session, `claim:${name}`, getL2Contract(session, bridge).methods.claim(amount, new Fr(args.messageIndex))),
  );
}

/** Deposits AZTEC in the vault for an app, and delivers it to its balance on L2. */
export async function depositForApp(session: LiveSession, name: string, app: AztecAddress, amount: bigint) {
  const { l1, deployment, relay, journal, polling } = session;
  await approve(session, name, await getAztecToken(session), deployment.vault, amount);
  const data = encodeDeposit(app, amount);
  const { transactionHash: txHash } = await l1.send(name, { to: deployment.vault, data, aztec: amount });
  const { l2Account: from } = journal.config;
  const { status } = await relay.resumeFunding({ txHash }, { from, timeoutS: polling.timeoutS });
  if (status !== 'delivered') {
    throw new LiveTestError(
      'not_included',
      `Deposit ${txHash} is not in the balance of ${app}. Run this again to go on.`,
    );
  }
}

/**
 * Sends to an app all that the vault owes it, and delivers to its balance on L2 all that the vault sent it since a block,
 * no matter who asked for it.
 */
export async function recoverCredits(session: LiveSession, app: AztecAddress, fromBlock: bigint): Promise<void> {
  const { relay, journal, polling } = session;
  const { l2Account: from } = journal.config;
  const { waiting } = await relay.recoverCredits(app, { from, fromBlock, timeoutS: polling.timeoutS });
  if (waiting.length > 0) {
    throw new LiveTestError(
      'not_included',
      `${waiting.length} credits are not in the balance of ${app}. Run this again to go on.`,
    );
  }
}

/**
 * Pays a withdrawal on L1, unless somebody did.
 * @returns Whether it is paid. Otherwise its epoch is not proven yet.
 */
export async function finalizeWithdrawal(
  session: LiveSession,
  withdrawal: RelayWithdrawal,
  txHash: TxHash,
  fromBlock: bigint,
): Promise<boolean> {
  const { client, node, deployment, journal, l1 } = session;
  const record = createRelayWithdrawalRecord(deployment, withdrawal, txHash);
  const status = await getWithdrawalStatus(record, { l1: client, node }, { fromBlock });
  if (status.status === 'finalized' || status.status === 'waiting') {
    return status.status === 'finalized';
  }
  if (status.status !== 'ready') {
    throw new Error(describeWithdrawalStatus(record, status));
  }
  const name = `finalize:${computeWithdrawalId(withdrawal, deployment)}`;
  // The witness of a later proof is other, and works as well as the one that was sent.
  const data = journal.getL1Operation(name)?.data ?? status.call.data;
  await l1.send(name, { to: deployment.vault, data });
  return true;
}

/** Waits until L2 has a message from L1 that has a public secret of zero, and consumes it unless somebody else did. */
async function consumeMessage(
  { node, polling, log }: LiveSession,
  contractAddress: AztecAddress,
  messageHash: Fr,
  consume: () => Promise<unknown>,
): Promise<void> {
  const nullifier = await computeFeeJuiceMessageNullifier(messageHash, CREDIT_SECRET);
  const status = await poll(`message ${messageHash} is on L2`, polling, async () => {
    const { type } = await lookUpL1ToL2MessageWitness(
      node,
      messageHash,
      { contractAddress, nullifier },
      'checkpointed',
    );
    return type === 'missing' ? undefined : type;
  });
  if (status === 'nullified') {
    log.verbose(`Message ${messageHash} was consumed before`, { messageHash });
    return;
  }
  await consume();
}

/** Returns the proof that a transaction sent a message to L1, or undefined until L1 has the proof of its epoch. */
export async function getMessageWitness(
  { node }: Pick<LiveSession, 'node'>,
  txHash: TxHash,
  message: Fr,
): Promise<OutboxWitness | undefined> {
  const witness = await node.getL2ToL1MembershipWitness(txHash, message);
  return witness && toOutboxWitness(witness);
}
