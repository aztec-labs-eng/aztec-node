import { sha256Trunc } from '@aztec-labs/foundation/crypto/sha256';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { computeRootFromSiblingPath } from '@aztec-labs/foundation/trees';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import type { L2ToL1MembershipWitness } from '@aztec-labs/stdlib/messaging';
import { Buffer } from 'buffer';
import { type Hex, type Log, type PublicClient, parseAbi } from 'viem';

import { RELAY_VAULT_ABI } from '../abi.js';
import type { RelayDeployment } from '../commitments.js';
import { RELAY_DEPLOYMENTS } from '../deployments.js';
import { RelayCodecError } from '../errors.js';
import { assertWitness, toOutboxWitness } from '../witness.js';
import { readInRanges } from './ranges.js';

export const OUTBOX_ABI = parseAbi([
  'function getRootData(uint256 epoch, uint256 numCheckpointsInEpoch) external view returns (bytes32)',
  'function hasMessageBeenConsumedAtEpoch(uint256 epoch, uint256 leafId) external view returns (bool)',
]);

export const ROLLUP_ABI = parseAbi(['function getProvenCheckpointNumber() external view returns (uint256)']);

/** A node that follows L1 is never this far behind it. */
export const MAX_NODE_DELAY_SECONDS = 120n;

/** Names of the errors of viem for a contract that is not there, or does not have the function. */
const NOT_THE_CONTRACT_ERRORS = ['ContractFunctionZeroDataError', 'ContractFunctionRevertedError'];

/** What reads L1. A public client of viem has it. */
export type RelayL1Client = Pick<PublicClient, 'getBlock' | 'getChainId' | 'getLogs' | 'readContract'>;

/** The L1 block that a status is for. */
export type StatusL1Block = { number: bigint; hash: Hex };

/** Why nobody can tell what the state of something is. */
export type ClientFailure =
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

/** The contracts of a deployment, on one L1 block. */
export type L1View = {
  l1: RelayL1Client;
  block: StatusL1Block;
  timestamp: bigint;
  vault: Hex;
  rollup: Hex;
  outbox: Hex;
};

/** Stops reading a status that cannot be known. */
export class UnknownStatusError extends Error {
  constructor(
    public readonly reason: ClientFailure,
    cause?: unknown,
  ) {
    super(`The status is not known: ${reason}`, { cause });
    this.name = 'UnknownStatusError';
  }
}

/** Reads the contracts of a deployment, and checks that they are of it. */
export async function readL1View(l1: RelayL1Client, deployment: RelayDeployment, blockHash?: Hex): Promise<L1View> {
  const vault = deployment.vault.toString();
  const chainId = await ask('l1-failed', () => l1.getChainId());
  if (chainId !== deployment.l1ChainId) {
    throw new RelayCodecError(
      'wrong_deployment',
      `The L1 RPC is for chain ${chainId}, and the relay deployment is on ${deployment.l1ChainId}`,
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
      `Vault ${vault} is for ledger ${ledger} and rollup version ${version}, and the relay deployment has ledger ` +
        `${deployment.ledger} and version ${deployment.rollupVersion}`,
    );
  }
  return { l1, block, timestamp, vault, rollup: rollup as Hex, outbox: outbox as Hex };
}

export async function assertNode(
  node: Pick<AztecNode, 'getNodeInfo'>,
  deployment: RelayDeployment,
  rollup: Hex,
): Promise<void> {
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
        `relay deployment is for ${rollup} with version ${deployment.rollupVersion} on ${deployment.l1ChainId}`,
    );
  }
}

/**
 * Checks that an L1 client and a node are of a relay deployment: the chain, the rollup, and what the vault is for. It does
 * not compare the code of the contracts.
 * @returns The rollup of the vault, and the L1 block that it was read on.
 */
export async function checkRelayClients(
  deployment: RelayDeployment,
  { l1, node }: { l1: RelayL1Client; node: Pick<AztecNode, 'getNodeInfo'> },
): Promise<{ l1Block: StatusL1Block; rollup: EthAddress }> {
  const { block, rollup } = await readL1View(l1, deployment);
  await ask('node-failed', () => assertNode(node, deployment, rollup));
  return { l1Block: block, rollup: EthAddress.fromString(rollup) };
}

/** Fails if the node may not know of a transaction because it has not read the last L1 blocks. */
export async function assertNodeIsSynced(
  node: Pick<AztecNode, 'getSyncedL1Timestamp'>,
  timestamp: bigint,
): Promise<void> {
  const syncedTimestamp = await ask('node-failed', () => node.getSyncedL1Timestamp());
  if (syncedTimestamp === undefined || syncedTimestamp + MAX_NODE_DELAY_SECONDS < timestamp) {
    throw new UnknownStatusError('node-behind');
  }
}

/** Fails if a witness is not valid for the root that it has. */
export async function assertWitnessOfRoot(witness: L2ToL1MembershipWitness, message: Fr): Promise<void> {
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

/** Asks a client, so that its failure makes the status unknown. The rejections of this package are kept. */
export async function ask<T>(reason: ClientFailure, request: () => Promise<T>): Promise<T> {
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

/**
 * Reads events from `fromBlock` through `block.number` (inclusive), verifies that every event carrying block metadata
 * belongs to the canonical block at its height, and verifies that `block.hash` is still canonical at `block.number`.
 * Returns undefined if `fromBlock` is unset or past `block.number`, if the RPC fails, or if a reorg or mismatch is seen.
 */
export async function readAnchoredEvents<T extends Log>(
  l1: RelayL1Client,
  block: StatusL1Block,
  fromBlock: bigint | undefined,
  read: (range: { fromBlock: bigint; toBlock: bigint }) => Promise<T[]>,
): Promise<T[] | undefined> {
  if (fromBlock === undefined || fromBlock > block.number) {
    return undefined;
  }
  try {
    const events = await readInRanges(fromBlock, block.number, read);
    const checked = new Map<bigint, Hex>([[block.number, block.hash]]);
    for (const { removed, blockNumber, blockHash } of events) {
      if (removed || blockNumber === null || !blockHash || blockNumber < fromBlock || blockNumber > block.number) {
        return undefined;
      }
      const canonical = checked.get(blockNumber) ?? (await l1.getBlock({ blockNumber })).hash;
      if (canonical !== blockHash) {
        return undefined;
      }
      checked.set(blockNumber, canonical);
    }
    const { hash } = await l1.getBlock({ blockNumber: block.number });
    return hash === block.hash ? events : undefined;
  } catch {
    return undefined;
  }
}

/** Returns the L1 block that deployed the contracts, if this version knows the deployment. */
export function findDeploymentBlock({ l1ChainId, vault }: RelayDeployment): bigint | undefined {
  const manifest = RELAY_DEPLOYMENTS.find(entry => entry.l1ChainId === l1ChainId && entry.vault.equals(vault));
  return manifest?.transaction && BigInt(manifest.transaction.blockNumber);
}
