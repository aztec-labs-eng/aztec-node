import { sha256Trunc } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { computeRootFromSiblingPath } from '@aztec-labs/foundation/trees';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { type L2ToL1MembershipWitness, getL2ToL1MessageLeafId } from '@aztec-labs/stdlib/messaging';
import { type MinedTxReceipt, TxStatus } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import { type Hex, type PublicClient, getAbiItem, parseAbi } from 'viem';

import { RELAY_VAULT_ABI } from '../abi.js';
import { type RelayDeployment, computeWithdrawalId } from '../commitments.js';
import { RELAY_DEPLOYMENTS } from '../deployments.js';
import { RelayCodecError } from '../errors.js';
import { computeWithdrawalMessage } from '../withdrawal.js';
import {
  type RelayWithdrawalRecord,
  type UnsignedL1Call,
  buildFinalizationCall,
  createRelayWithdrawalRecord,
} from '../withdrawal_record.js';
import { assertWitness, toOutboxWitness } from '../witness.js';

const OUTBOX_ABI = parseAbi([
  'function getRootData(uint256 epoch, uint256 numCheckpointsInEpoch) external view returns (bytes32)',
  'function hasMessageBeenConsumedAtEpoch(uint256 epoch, uint256 leafId) external view returns (bool)',
]);

const ROLLUP_ABI = parseAbi(['function getProvenCheckpointNumber() external view returns (uint256)']);

/** A node that follows L1 is never this far behind it. */
const MAX_NODE_DELAY_SECONDS = 120n;

/** Names of the errors of viem for a contract that is not there, or does not have the function. */
const NOT_THE_CONTRACT_ERRORS = ['ContractFunctionZeroDataError', 'ContractFunctionRevertedError'];

/** What reads L1. A public client of viem has it. */
export type WithdrawalL1Client = Pick<PublicClient, 'getBlock' | 'getChainId' | 'getLogs' | 'readContract'>;

/** What reads L2, which any Aztec node answers. */
export type WithdrawalNode = Pick<
  AztecNode,
  'getBlockData' | 'getL2ToL1MembershipWitness' | 'getNodeInfo' | 'getSyncedL1Timestamp' | 'getTxReceipt'
>;

/** Where to read the status of a withdrawal from. */
export type WithdrawalClients = { l1: WithdrawalL1Client; node: WithdrawalNode };

/** Options to read the status of a withdrawal. */
export type WithdrawalStatusOptions = {
  /** Reads this L1 block, and not the last one. */
  blockHash?: Hex;
  /**
   * An L1 block from before the deployment of the vault, or its own. It is only used to look for the payment in the events
   * of the vault if the node cannot tell where the message is. By default, the one of the known deployment.
   */
  fromBlock?: bigint;
};

/** The L1 block that a status is for. */
export type StatusL1Block = { number: bigint; hash: Hex };

/** Why a withdrawal has to wait. */
export type WithdrawalWaitReason =
  /** Its transaction is in the mempool. */
  | 'not-included'
  /** Its transaction is in a block that has no proof on L1 yet. */
  | 'not-proven';

/** Why a transaction does not have the message of a withdrawal. */
export type WithdrawalMismatchReason =
  /** It reverted, so it withdrew nothing. */
  | 'reverted'
  /** It worked, so some value of the record is not the one of the withdrawal. */
  | 'wrong-data';

/** Why nobody can tell how a withdrawal is. */
export type WithdrawalUnknownReason =
  /** The node follows L1 and does not have the transaction. */
  | 'transaction-not-found'
  /** The node has not read all of L1. */
  | 'node-behind'
  /** The node and the L1 RPC do not have the same proofs. */
  | 'rpcs-disagree'
  /** The node does not answer, or its answer is not valid. */
  | 'node-failed'
  /** The L1 RPC does not answer. */
  | 'l1-failed';

/** How a withdrawal is on an L1 block. */
export type WithdrawalStatus =
  | {
      /** The vault paid it, as of the L1 block. A reorg can undo it until that block is final. */
      status: 'finalized';
      l1Block: StatusL1Block;
      /** The L1 transaction that paid it. Only known if it was found in the events of the vault. */
      transactionHash?: Hex;
    }
  | {
      status: 'ready';
      l1Block: StatusL1Block;
      /** The call that pays it, which anyone can send. */
      call: UnsignedL1Call;
    }
  | { status: 'waiting'; l1Block: StatusL1Block; reason: WithdrawalWaitReason }
  | {
      status: 'mismatch';
      l1Block: StatusL1Block;
      reason: WithdrawalMismatchReason;
      /** Whether the block of the transaction is proven. If not, another block can still have it with other effects. */
      isProven: boolean;
    }
  | {
      status: 'unknown';
      /** Undefined if L1 could not be read. */
      l1Block?: StatusL1Block;
      reason: WithdrawalUnknownReason;
      /**
       * Whether the events of the vault were read, up to the L1 block, and have no payment of the withdrawal. If they were
       * not, it may be paid already.
       */
      hasNoPayment: boolean;
      /** What failed. Errors of clients can have the URLs of the RPCs, with their keys: do not show them as they are. */
      cause?: unknown;
    };

type UnknownStatus = Extract<WithdrawalStatus, { status: 'unknown' }>;

/** The contracts of a deployment, on one L1 block. */
type L1View = {
  l1: WithdrawalL1Client;
  block: StatusL1Block;
  timestamp: bigint;
  vault: Hex;
  rollup: Hex;
  outbox: Hex;
};

/** Stops reading a status that cannot be known. */
class UnknownStatusError extends Error {
  constructor(
    public readonly reason: WithdrawalUnknownReason,
    cause?: unknown,
  ) {
    super(`The status of the withdrawal is not known: ${reason}`, { cause });
    this.name = 'UnknownStatusError';
  }
}

/**
 * Tells how a withdrawal from the ledger is. It only reads, and takes everything from L1 on the same block. Nothing is
 * `ready` unless its witness leads to a root that the Outbox has on that block and its message was not consumed there.
 * @throws RelayCodecError if the record is not valid, or if the vault or the node are not of its deployment. If a client
 * fails, the status is `unknown` instead.
 */
export async function getWithdrawalStatus(
  record: RelayWithdrawalRecord,
  { l1, node }: WithdrawalClients,
  { blockHash, fromBlock = findDeploymentBlock(record.deployment) }: WithdrawalStatusOptions = {},
): Promise<WithdrawalStatus> {
  createRelayWithdrawalRecord(record.deployment, record.withdrawal, record.txHash);
  const message = computeWithdrawalMessage(record.withdrawal, record.deployment);
  let block: StatusL1Block | undefined;
  let status: WithdrawalStatus;
  try {
    const view = await readL1View(l1, record.deployment, blockHash);
    block = view.block;
    await ask('node-failed', () => assertNode(node, record.deployment, view.rollup));
    status = await readStatus(record, message, node, view);
  } catch (err) {
    if (!(err instanceof UnknownStatusError)) {
      throw err;
    }
    const { reason, cause } = err;
    status = { status: 'unknown', l1Block: block, reason, hasNoPayment: false, cause };
  }
  // The transaction hash can be the only wrong value, so a withdrawal that is not in it may be paid too.
  if (block && fromBlock !== undefined && (status.status === 'unknown' || status.status === 'mismatch')) {
    return findPayment(record, l1, block, fromBlock, status);
  }
  return status;
}

/** Explains a status in a few sentences, with what to do about it. It has no URLs. */
export function describeWithdrawalStatus(record: RelayWithdrawalRecord, status: WithdrawalStatus): string {
  const { deployment, withdrawal, txHash } = record;
  const { amount, recipient } = withdrawal;
  switch (status.status) {
    case 'finalized': {
      const transaction = status.transactionHash ? ` L1 transaction ${status.transactionHash} did it.` : '';
      return (
        `The withdrawal is finalized: the vault paid ${amount} to ${recipient}.${transaction} A reorg can undo it, so ` +
        `keep the record until L1 block ${status.l1Block.number} is final.`
      );
    }
    case 'ready':
      return `The withdrawal can be finalized. Anyone can send the call, and pays its gas. The vault pays ${amount} to ${recipient}.`;
    case 'waiting':
      return status.reason === 'not-included'
        ? `Transaction ${txHash} is in the mempool of the node, and not in a block yet. Try again later.`
        : `Transaction ${txHash} is in a block that is not proven on L1 yet. Try again later.`;
    case 'mismatch': {
      const explanation =
        status.reason === 'reverted'
          ? `Transaction ${txHash} reverted, and does not have the message of the withdrawal, so it withdrew nothing. The ` +
            `balance of the app in the ledger tells if it is still there.`
          : `Transaction ${txHash} worked, but does not have the message of the withdrawal, so some value is not the one ` +
            `of the withdrawal. The message depends on the app, the salt, the amount and the recipient, and on the L1 ` +
            `chain, the rollup version, the ledger and the vault of the deployment. The transaction hash can also be of ` +
            `another transaction.`;
      return status.isProven ? explanation : `${explanation} Its block is not proven yet, so this can still change.`;
    }
    case 'unknown':
      return `${describeUnknownReason(record, status)} ${describePayment(deployment, withdrawal, status)}`;
  }
}

function describeUnknownReason({ txHash }: RelayWithdrawalRecord, { reason, l1Block }: UnknownStatus): string {
  switch (reason) {
    case 'transaction-not-found':
      return (
        `The node does not have transaction ${txHash}. It was dropped, or replaced by another one, or the node does not ` +
        `keep its block. Finalizing the withdrawal needs the hash of the transaction that was included, and a node that ` +
        `has its effects.`
      );
    case 'node-behind':
      return `The node is behind L1 block ${l1Block?.number}. Try again once it has caught up, or use another node.`;
    case 'rpcs-disagree':
      return (
        `The node and the L1 RPC do not have the same proofs for the epoch of transaction ${txHash}. One of them can be ` +
        `behind, or on another fork. Try again later, or use others.`
      );
    case 'node-failed':
      return `The node did not answer as expected, so the message of transaction ${txHash} could not be proven.`;
    case 'l1-failed':
      return 'The L1 RPC did not answer as expected.';
  }
}

function describePayment(
  deployment: RelayDeployment,
  withdrawal: RelayWithdrawalRecord['withdrawal'],
  { hasNoPayment, l1Block }: UnknownStatus,
): string {
  return hasNoPayment
    ? `The vault has no event of its payment up to L1 block ${l1Block?.number}.`
    : `It may be paid already. To check by hand, look for an event WithdrawalFinalized of the vault ${deployment.vault} ` +
        `with withdrawalId ${computeWithdrawalId(withdrawal, deployment)}, from the block that deployed the vault on.`;
}

async function readStatus(
  { deployment, withdrawal, txHash }: RelayWithdrawalRecord,
  message: Fr,
  node: WithdrawalNode,
  view: L1View,
): Promise<WithdrawalStatus> {
  const l1Block = view.block;
  const receipt = await ask('node-failed', () => node.getTxReceipt(txHash, { includeTxEffect: true }));
  if (!receipt.isMined()) {
    await assertNodeIsSynced(node, view.timestamp);
    if (receipt.isPending()) {
      return { status: 'waiting', l1Block, reason: 'not-included' };
    }
    throw new UnknownStatusError('transaction-not-found');
  }
  if (!receipt.txEffect) {
    throw new UnknownStatusError('node-failed', new Error('The receipt does not have the effects of the transaction'));
  }
  if (!receipt.txEffect.l2ToL1Msgs.some(hash => hash.equals(message))) {
    const reason = receipt.hasExecutionReverted() ? 'reverted' : 'wrong-data';
    return { status: 'mismatch', l1Block, reason, isProven: isProven(receipt) };
  }

  const witness = await ask('node-failed', () => node.getL2ToL1MembershipWitness(txHash, message));
  if (!witness) {
    await assertNotProven(node, view, receipt);
    return { status: 'waiting', l1Block, reason: 'not-proven' };
  }
  await assertWitnessOfRoot(witness, message);
  const root = await ask('l1-failed', () =>
    view.l1.readContract({
      address: view.outbox,
      abi: OUTBOX_ABI,
      functionName: 'getRootData',
      args: [BigInt(witness.epochNumber), BigInt(witness.numCheckpointsInEpoch)],
      blockHash: view.block.hash,
    }),
  );
  if (!witness.root.equals(Fr.fromHexString(root))) {
    throw new UnknownStatusError('rpcs-disagree');
  }
  const isConsumed = await ask('l1-failed', () =>
    view.l1.readContract({
      address: view.outbox,
      abi: OUTBOX_ABI,
      functionName: 'hasMessageBeenConsumedAtEpoch',
      args: [BigInt(witness.epochNumber), getL2ToL1MessageLeafId(witness)],
      blockHash: view.block.hash,
    }),
  );
  // Only the vault can consume its messages, and it only consumes the one of a withdrawal to pay it.
  return isConsumed
    ? { status: 'finalized', l1Block }
    : { status: 'ready', l1Block, call: buildFinalizationCall({ deployment, withdrawal }, toOutboxWitness(witness)) };
}

/** Reads the contracts of a deployment, and checks that they are of it. */
async function readL1View(l1: WithdrawalL1Client, deployment: RelayDeployment, blockHash?: Hex): Promise<L1View> {
  const vault = deployment.vault.toString();
  const chainId = await ask('l1-failed', () => l1.getChainId());
  if (chainId !== deployment.l1ChainId) {
    throw new RelayCodecError(
      'wrong_deployment',
      `The L1 RPC is for chain ${chainId}, and the withdrawal is on ${deployment.l1ChainId}`,
    );
  }
  const { number, hash, timestamp } = await ask('l1-failed', () =>
    l1.getBlock(blockHash ? { blockHash } : { blockTag: 'latest' }),
  );
  const block = { number, hash };

  const read = async (functionName: 'ROLLUP' | 'OUTBOX' | 'VERSION' | 'LEDGER') => {
    try {
      return await l1.readContract({ address: vault, abi: RELAY_VAULT_ABI, functionName, blockHash: hash });
    } catch (err) {
      if (hasErrorName(err, NOT_THE_CONTRACT_ERRORS)) {
        throw new RelayCodecError('wrong_deployment', `There is no relay vault at ${vault} on L1 block ${number}`);
      }
      throw new UnknownStatusError('l1-failed', err);
    }
  };
  const [rollup, outbox, version, ledger] = [
    await read('ROLLUP'),
    await read('OUTBOX'),
    await read('VERSION'),
    await read('LEDGER'),
  ];
  if (version !== BigInt(deployment.rollupVersion) || ledger !== deployment.ledger.toString()) {
    throw new RelayCodecError(
      'wrong_deployment',
      `Vault ${vault} is for ledger ${ledger} and rollup version ${version}, and the withdrawal is from ledger ` +
        `${deployment.ledger} and version ${deployment.rollupVersion}`,
    );
  }
  return { l1, block, timestamp, vault, rollup: rollup as Hex, outbox: outbox as Hex };
}

async function assertNode(node: WithdrawalNode, deployment: RelayDeployment, rollup: Hex): Promise<void> {
  const { l1ChainId, rollupVersion, l1ContractAddresses } = await node.getNodeInfo();
  const { rollupAddress } = l1ContractAddresses;
  if (
    l1ChainId !== deployment.l1ChainId ||
    rollupVersion !== deployment.rollupVersion ||
    !rollupAddress.equals(EthAddress.fromString(rollup))
  ) {
    throw new RelayCodecError(
      'wrong_deployment',
      `The node is for rollup ${rollupAddress} with version ${rollupVersion} on L1 chain ${l1ChainId}, and the ` +
        `withdrawal is from ${rollup} with version ${deployment.rollupVersion} on ${deployment.l1ChainId}`,
    );
  }
}

/** Fails if the node may not know of a transaction because it has not read the last L1 blocks. */
async function assertNodeIsSynced(node: WithdrawalNode, timestamp: bigint): Promise<void> {
  const syncedTimestamp = await ask('node-failed', () => node.getSyncedL1Timestamp());
  if (syncedTimestamp === undefined || syncedTimestamp + MAX_NODE_DELAY_SECONDS < timestamp) {
    throw new UnknownStatusError('node-behind');
  }
}

/** Fails if the block of a transaction is proven for L1, or for the node, although the node has no witness for it. */
async function assertNotProven(node: WithdrawalNode, view: L1View, receipt: MinedTxReceipt): Promise<void> {
  // By hash, since the chain of the node can change after it gives the receipt.
  const block = await ask('node-failed', () => node.getBlockData(receipt.blockHash));
  if (!block) {
    throw new UnknownStatusError(
      'node-failed',
      new Error(`The node does not have block ${receipt.blockHash} any more`),
    );
  }
  const provenCheckpoint = await ask('l1-failed', () =>
    view.l1.readContract({
      address: view.rollup,
      abi: ROLLUP_ABI,
      functionName: 'getProvenCheckpointNumber',
      blockHash: view.block.hash,
    }),
  );
  if (provenCheckpoint >= BigInt(block.checkpointNumber)) {
    throw new UnknownStatusError('node-behind');
  }
  if (isProven(receipt)) {
    throw new UnknownStatusError('rpcs-disagree');
  }
}

function isProven({ status }: MinedTxReceipt): boolean {
  return status === TxStatus.PROVEN || status === TxStatus.FINALIZED;
}

/** Fails if a witness is not valid for the root that it has. */
async function assertWitnessOfRoot(witness: L2ToL1MembershipWitness, message: Fr): Promise<void> {
  await ask('node-failed', async () => {
    assertWitness(toOutboxWitness(witness));
    const root = await computeRootFromSiblingPath(
      message.toBuffer(),
      witness.siblingPath.toBufferArray(),
      Number(witness.leafIndex),
      (left, right) => Promise.resolve(sha256Trunc(Buffer.concat([left, right]))),
    );
    if (!witness.root.toBuffer().equals(root)) {
      throw new Error('The witness of the node does not lead to its root');
    }
  });
}

/** Looks for the event with which the vault paid a withdrawal, and returns the same status if there is none. */
async function findPayment(
  { deployment, withdrawal }: RelayWithdrawalRecord,
  l1: WithdrawalL1Client,
  l1Block: StatusL1Block,
  fromBlock: bigint,
  status: Extract<WithdrawalStatus, { status: 'unknown' | 'mismatch' }>,
): Promise<WithdrawalStatus> {
  if (fromBlock > l1Block.number) {
    return status;
  }
  try {
    const [payment] = await l1.getLogs({
      address: deployment.vault.toString(),
      event: getAbiItem({ abi: RELAY_VAULT_ABI, name: 'WithdrawalFinalized' }),
      args: { withdrawalId: computeWithdrawalId(withdrawal, deployment).toString() },
      fromBlock,
      toBlock: l1Block.number,
    });
    // Events are read by block number, so the block has to be still there.
    const { hash } = await l1.getBlock({ blockNumber: l1Block.number });
    if (hash !== l1Block.hash) {
      return status;
    }
    if (payment) {
      return { status: 'finalized', l1Block, transactionHash: payment.transactionHash };
    }
    return status.status === 'unknown' ? { ...status, hasNoPayment: true } : status;
  } catch {
    // RPCs can limit the events that they return. The status says that nobody looked.
    return status;
  }
}

/** Asks a client, so that its failure makes the status unknown. The rejections of this package are kept. */
async function ask<T>(reason: WithdrawalUnknownReason, request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (err) {
    if (err instanceof RelayCodecError && err.reason === 'wrong_deployment') {
      throw err;
    }
    throw new UnknownStatusError(reason, err);
  }
}

/** Compares names, since the client can be from another copy of viem. */
function hasErrorName(error: unknown, names: string[]): boolean {
  return error instanceof Error && (names.includes(error.name) || hasErrorName(error.cause, names));
}

function findDeploymentBlock({ l1ChainId, vault }: RelayDeployment): bigint | undefined {
  const manifest = RELAY_DEPLOYMENTS.find(entry => entry.l1ChainId === l1ChainId && entry.vault.equals(vault));
  return manifest?.transaction && BigInt(manifest.transaction.blockNumber);
}
