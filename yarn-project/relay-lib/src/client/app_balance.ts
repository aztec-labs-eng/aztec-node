import { asyncMap } from '@aztec-labs/foundation/async-map';
import { compactArray } from '@aztec-labs/foundation/collection';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { BlockParameter } from '@aztec-labs/stdlib/block';
import { deriveStorageSlotInMap } from '@aztec-labs/stdlib/hash';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { computeFeeJuiceMessageNullifier, lookUpL1ToL2MessageWitness } from '@aztec-labs/stdlib/messaging';
import { type Hex, getAbiItem } from 'viem';

import { RELAY_VAULT_ABI } from '../abi.js';
import { CREDIT_SECRET, type RelayDeployment } from '../commitments.js';
import { computeReservation, unpackRelayTerms } from '../core.js';
import { type SentCredit, findSentCredits } from '../credits.js';
import { RELAY_LEDGER_BALANCES_SLOT } from '../ledger.js';
import { type RelayRequestRecord, getRecordId } from '../record.js';
import {
  type RelayL1Client,
  type StatusL1Block,
  UnknownStatusError,
  ask,
  assertNode,
  findDeploymentBlock,
  readL1View,
} from './l1_view.js';
import type { MessageNode } from './message_status.js';
import { readInRanges } from './ranges.js';
import { getRequestStatus } from './request_status.js';

/** What reads the balance of an app from L2, which any Aztec node answers. */
export type BalanceNode = MessageNode &
  Pick<AztecNode, 'findLeavesIndexes' | 'getL1ToL2MessageMembershipWitness' | 'getPublicStorageAt'>;

/** A credit that the vault sent to an app. */
export type AppCredit = SentCredit & {
  /** Who deposited it. Undefined if it is what was left of settled requests. */
  depositor?: EthAddress;
  /** The L1 transaction that sent it. */
  transactionHash: Hex;
  /**
   * - `sent`: L2 does not have its message yet.
   * - `deliverable`: anyone can deliver it.
   * - `delivered`: it is in the balance of the app, or was.
   */
  status: 'sent' | 'deliverable' | 'delivered';
};

/** Where the AZTEC of an app is, in base units. The parts never have the same AZTEC twice. */
export type AppBalance = {
  /** The L1 block that this is for. */
  l1Block: StatusL1Block;
  /** What the app can spend on requests or withdraw, in the ledger. */
  spendable: bigint;
  /** What was left of settled requests and nobody sent to L2 yet. */
  pendingInVault: bigint;
  /** What the vault sent and nobody delivered. Undefined if the RPC did not give its events. */
  inTransit?: AppCredit[];
  /**
   * What the ledger took for requests that are not settled, some of which can come back. Undefined unless the requests
   * were given.
   */
  reserved?: {
    amount: bigint;
    /** Requests whose state nobody can tell, which are not in the amount. */
    unknown: Fr[];
  };
};

/** Options to read the balance of an app. */
export type AppBalanceOptions = {
  /** The chain tip of L2 to read. */
  chainTip?: BlockParameter;
  /** An L1 block from before the first credit of the app. By default, the one of the known deployment. */
  fromBlock?: bigint;
  /** The requests of the app that may not be settled. */
  requests?: RelayRequestRecord[];
};

/** Reads where the AZTEC of an app is. It needs no wallet. */
export async function readAppBalance(
  app: AztecAddress,
  deployment: RelayDeployment,
  { l1, node }: { l1: RelayL1Client; node: BalanceNode },
  { chainTip = 'checkpointed', fromBlock = findDeploymentBlock(deployment), requests }: AppBalanceOptions = {},
): Promise<AppBalance> {
  const view = await readL1View(l1, deployment);
  await ask('node-failed', () => assertNode(node, deployment, view.rollup));
  const pendingInVault = await ask('l1-failed', () =>
    l1.readContract({
      address: view.vault,
      abi: RELAY_VAULT_ABI,
      functionName: 'pendingCredits',
      args: [app.toString()],
      blockHash: view.block.hash,
    }),
  );
  // One L2 block for all, so that a credit that is delivered meanwhile is not counted twice.
  const block = await ask('node-failed', () => node.getBlockData(chainTip));
  if (!block) {
    throw new UnknownStatusError('node-behind');
  }
  const l2Block = { hash: block.blockHash };
  const spendable = await readSpendableBalance(app, deployment, node, l2Block);

  const credits = await tryReadCredits(app, deployment, { l1, node }, l2Block, fromBlock, view.block.number);
  return {
    l1Block: view.block,
    spendable,
    pendingInVault,
    inTransit: credits?.filter(({ status }) => status !== 'delivered'),
    reserved: requests && (await readReserved(app, requests, { l1, node }, view.block.hash, fromBlock)),
  };
}

/** Reads what an app can spend on requests or withdraw, in AZTEC base units. */
export async function readSpendableBalance(
  app: AztecAddress,
  { ledger }: Pick<RelayDeployment, 'ledger'>,
  node: Pick<AztecNode, 'getPublicStorageAt'>,
  l2Block: BlockParameter,
): Promise<bigint> {
  const slot = await deriveStorageSlotInMap(RELAY_LEDGER_BALANCES_SLOT, app);
  return (await ask('node-failed', () => node.getPublicStorageAt(l2Block, ledger, slot))).toBigInt();
}

/**
 * Reads the credits that the vault sent to an app in some L1 blocks, both included, and how each one is on an L2 block.
 */
export async function readAppCredits(
  app: AztecAddress,
  deployment: RelayDeployment,
  {
    l1,
    node,
  }: { l1: RelayL1Client; node: Pick<BalanceNode, 'findLeavesIndexes' | 'getL1ToL2MessageMembershipWitness'> },
  l2Block: BlockParameter,
  range: { fromBlock: bigint; toBlock: bigint },
): Promise<AppCredit[]> {
  const logs = await ask('l1-failed', () =>
    readInRanges(range.fromBlock, range.toBlock, blocks =>
      l1.getLogs({
        address: deployment.vault.toString(),
        event: getAbiItem({ abi: RELAY_VAULT_ABI, name: 'CreditSent' }),
        args: { app: app.toString() },
        strict: true,
        ...blocks,
      }),
    ),
  );
  return await asyncMap(logs, async log => {
    const [credit] = findSentCredits([log], app, deployment);
    const depositor = EthAddress.fromString(log.args.depositor);
    return {
      ...credit,
      depositor: depositor.isZero() ? undefined : depositor,
      transactionHash: log.transactionHash,
      status: await getCreditStatus(credit, deployment, node, l2Block),
    };
  });
}

/** Tells whether the message of a credit is on L2, and whether somebody delivered it. */
export async function getCreditStatus(
  { messageHash }: Pick<SentCredit, 'messageHash'>,
  { ledger }: Pick<RelayDeployment, 'ledger'>,
  node: Pick<AztecNode, 'findLeavesIndexes' | 'getL1ToL2MessageMembershipWitness'>,
  l2Block: BlockParameter,
): Promise<AppCredit['status']> {
  const nullifier = await computeFeeJuiceMessageNullifier(messageHash, CREDIT_SECRET);
  const { type } = await ask('node-failed', () =>
    lookUpL1ToL2MessageWitness(node, messageHash, { contractAddress: ledger, nullifier }, l2Block),
  );
  return ({ missing: 'sent', found: 'deliverable', nullified: 'delivered' } as const)[type];
}

async function tryReadCredits(
  app: AztecAddress,
  deployment: RelayDeployment,
  clients: { l1: RelayL1Client; node: BalanceNode },
  l2Block: BlockParameter,
  fromBlock: bigint | undefined,
  toBlock: bigint,
): Promise<AppCredit[] | undefined> {
  if (fromBlock === undefined) {
    return undefined;
  }
  try {
    return await readAppCredits(app, deployment, clients, l2Block, { fromBlock, toBlock });
  } catch (err) {
    if (err instanceof UnknownStatusError && err.reason === 'l1-failed') {
      return undefined;
    }
    throw err;
  }
}

async function readReserved(
  app: AztecAddress,
  records: RelayRequestRecord[],
  clients: { l1: RelayL1Client; node: MessageNode },
  blockHash: Hex,
  fromBlock: bigint | undefined,
): Promise<AppBalance['reserved']> {
  const found = await asyncMap(
    records.filter(({ core }) => core.app.equals(app)),
    async record => {
      const { inclusion, settlement } = await getRequestStatus(record, clients, {
        blockHash,
        fromBlock: record.fromBlock ?? fromBlock,
      });
      if (settlement.status === 'settled' || inclusion.status === 'not-issued' || inclusion.status === 'pending') {
        return undefined;
      }
      const isKnown = settlement.status === 'open' && inclusion.status === 'included';
      return {
        id: getRecordId(record),
        amount: isKnown ? computeReservation(unpackRelayTerms(record.core)) : undefined,
      };
    },
  );
  const open = compactArray(found);
  return {
    amount: open.reduce((total, { amount = 0n }) => total + amount, 0n),
    unknown: open.filter(({ amount }) => amount === undefined).map(({ id }) => id),
  };
}
