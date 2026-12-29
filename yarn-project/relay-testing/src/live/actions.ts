import { TestERC20Abi } from '@aztec-foundation/l1-artifacts';

import { type ContractFunctionInteraction, NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayTestPortalAbi } from '@aztec-labs/l1-contracts.js';
import { readInRanges } from '@aztec-labs/relay-deployment';
import {
  CREDIT_SECRET,
  type OutboxWitness,
  RELAY_VAULT_ABI,
  type RelayWithdrawal,
  computeWithdrawalId,
  computeWithdrawalMessage,
  encodeFinalizeWithdrawal,
  encodePushCredits,
  findSentCredits,
  toOutboxWitness,
} from '@aztec-labs/relay-lib';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeFeeJuiceMessageNullifier, lookUpL1ToL2MessageWitness } from '@aztec-labs/stdlib/messaging';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { type Log, encodeFunctionData, isAddressEqual, parseEventLogs } from 'viem';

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
export async function getAppBalance({ ledger, journal }: LiveSession, app: AztecAddress): Promise<bigint> {
  const { result } = await ledger.methods.balance_of(app).simulate({ from: journal.config.l2Account });
  return result;
}

/** Sends the transaction of an interaction with the account of the tests, and waits until a checkpoint has it. */
export async function sendL2(session: LiveSession, name: string, interaction: ContractFunctionInteraction) {
  const { l2, journal } = session;
  const { to, name: functionName, args } = await interaction.getFunctionCall();
  const content = [to, functionName, ...args].join(' ');
  return await l2.send(name, content, () => interaction.send({ from: journal.config.l2Account, wait: NO_WAIT }));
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
  const { l1, deployment } = session;
  await approve(session, name, await getAztecToken(session), deployment.vault, amount);
  const data = encodeFunctionData({ abi: RELAY_VAULT_ABI, functionName: 'deposit', args: [app.toString(), amount] });
  const { logs } = await l1.send(name, { to: deployment.vault, data, aztec: amount });
  await deliverCredits(session, app, logs);
}

/**
 * Sends to an app all that the vault owes it, and delivers to its balance on L2 all that the vault sent it since a block,
 * no matter who asked for it.
 */
export async function recoverCredits(session: LiveSession, app: AztecAddress, fromBlock: bigint): Promise<void> {
  const { l1, journal, client, deployment } = session;
  const vault = { address: deployment.vault.toString(), abi: RELAY_VAULT_ABI } as const;
  const args = [app.toString()] as const;
  if ((await client.readContract({ ...vault, functionName: 'pendingCredits', args })) > 0n) {
    // Each push has a name of its own, so that the next one is not taken for it. One that is not included goes on.
    const prefix = `push-credits:${app}:`;
    const pushes = journal.operations.filter(([name]) => name.startsWith(prefix));
    const open = pushes.find(([, { included }]) => !included);
    await l1.send(open?.[0] ?? `${prefix}${pushes.length}`, { to: deployment.vault, data: encodePushCredits(app) });
  }
  const filter = { ...vault, eventName: 'CreditSent', args: { app: app.toString() } } as const;
  const logs = await readInRanges(fromBlock, await client.getBlockNumber({ cacheTime: 0 }), range =>
    client.getContractEvents({ ...filter, ...range }),
  );
  await deliverCredits(session, app, logs);
}

async function deliverCredits(session: LiveSession, app: AztecAddress, logs: Log[]): Promise<void> {
  const { ledger, deployment } = session;
  for (const { amount, leafIndex, messageHash } of findSentCredits(logs, app, deployment)) {
    // Anyone can deliver it.
    await consumeMessage(session, deployment.ledger, messageHash, () =>
      sendL2(session, `credit:${messageHash}`, ledger.methods.credit_public(app, amount, leafIndex)),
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
  const { client, deployment, journal, l1 } = session;
  const id = computeWithdrawalId(withdrawal, deployment).toString();
  const filter = {
    address: deployment.vault.toString(),
    abi: RELAY_VAULT_ABI,
    eventName: 'WithdrawalFinalized',
    args: { withdrawalId: id },
  } as const;
  const paid = await readInRanges(fromBlock, await client.getBlockNumber({ cacheTime: 0 }), range =>
    client.getContractEvents({ ...filter, ...range }),
  );
  if (paid.length > 0) {
    return true;
  }
  const witness = await getMessageWitness(session, txHash, computeWithdrawalMessage(withdrawal, deployment));
  if (!witness) {
    return false;
  }
  const name = `finalize:${id}`;
  // The witness of a later proof is other, and works as well as the one that was sent.
  const data = journal.getL1Operation(name)?.data ?? encodeFinalizeWithdrawal(withdrawal, [witness]);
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
