import { RollupAbi } from '@aztec-foundation/l1-artifacts';

import { CheckpointAttestationsDecodeError, resolveCheckpointAttestationsFromCalldata } from '@aztec-labs/archiver';
import { type Blob, getBlobsPerL1Block, getPrefixedEthBlobCommitments } from '@aztec-labs/blob-lib';
import type { EpochCache } from '@aztec-labs/epoch-cache';
import {
  computeSignedTransactionHash,
  getWrappedBlobHashes,
  getWrappedBlobs,
  parseSignedTransaction,
  recoverSignedTransactionAddress,
} from '@aztec-labs/ethereum/blob-tx';
import { MULTI_CALL_3_ADDRESS, type ViemCommitteeAttestations } from '@aztec-labs/ethereum/contracts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex } from '@aztec-labs/foundation/string';
import type { Checkpoint } from '@aztec-labs/stdlib/checkpoint';
import { CheckpointHeader } from '@aztec-labs/stdlib/rollup';
import { Buffer } from 'buffer';
import { type Hex, decodeFunctionData, isAddressEqual, multicall3Abi, toFunctionSelector } from 'viem';

const PROPOSE_SELECTOR = toFunctionSelector(
  RollupAbi.find(entry => entry.type === 'function' && entry.name === 'propose')!,
);

/**
 * The signed blob transaction with a checkpoint proposal that L1 does not have yet. Somebody else signed it, so the node
 * only keeps it in memory, and never logs its bytes.
 */
export type PendingProposal = {
  hash: Hex;
  /** Exactly what the L1 node has, with the blobs. */
  serializedTransaction: Hex;
  sender: EthAddress;
  nonce: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** What it does, as far as a simulation needs. */
  call: { to: Hex; data: Hex; gasLimit: bigint; blobVersionedHashes: Hex[] };
  /** As the rollup will hash them, which a proof of the checkpoint has to repeat. */
  attestations: ViemCommitteeAttestations;
};

/** A pending proposal for whoever needs it in front of a transaction of its own. */
export type PendingProposalSource = {
  proposal: PendingProposal;
  /** Asks L1 again whether the proposal still waits for the next block, on the same parent. Never throws. */
  isPending(): Promise<boolean>;
};

/** What the transaction with the proposal of a checkpoint has to carry. */
export type ExpectedProposal = {
  checkpoint: Checkpoint;
  blobs: Hex[];
  blobHashes: Hex[];
  /** The commitments to the blobs, as `propose` takes them. */
  blobInput: Hex;
};

export type PendingProposalContext = {
  l1ChainId: number;
  rollup: EthAddress;
  epochCache: Pick<EpochCache, 'getCommitteeForEpoch'>;
  epochDuration: number;
};

/** A transaction is not the proposal of a checkpoint. Its message never has anything that came in the transaction. */
export class PendingProposalRejectedError extends Error {
  constructor(reason: string) {
    super(`Not the expected checkpoint proposal: ${reason}`);
    this.name = 'PendingProposalRejectedError';
  }
}

/** Computes what the proposal of a checkpoint of the node has to carry. Slow, since it commits to each blob. */
export async function getExpectedProposal(checkpoint: Checkpoint): Promise<ExpectedProposal> {
  const blobs: Blob[] = await getBlobsPerL1Block(checkpoint.toBlobFields());
  return {
    checkpoint,
    blobs: blobs.map(({ data }) => bufferToHex(Buffer.from(data))),
    blobHashes: blobs.map(blob => bufferToHex(blob.getEthVersionedBlobHash())),
    blobInput: getPrefixedEthBlobCommitments(blobs),
  };
}

/**
 * Returns whether a transaction looks like the proposal of a checkpoint, from what a block says about it. Cheap, and not to
 * be trusted: {@link readPendingProposal} checks the signed bytes.
 */
export function mayPropose(
  { to, input }: { to: Hex | null; input: Hex },
  { checkpoint }: Pick<ExpectedProposal, 'checkpoint'>,
  rollup: EthAddress,
): boolean {
  return (
    to !== null &&
    (isAddressEqual(to, rollup.toString()) || isAddressEqual(to, MULTI_CALL_3_ADDRESS)) &&
    input.toLowerCase().includes(checkpoint.archive.root.toString().slice(2))
  );
}

/**
 * Reads the proposal of a checkpoint from its signed bytes, and checks all that the node knows about it: the chain, where
 * it goes, the header, the archive, the committee attestations, and each blob. It does not check the KZG proofs of the
 * blobs, nor whether the proposal works on L1.
 * @throws PendingProposalRejectedError if anything is different.
 */
export async function readPendingProposal(
  hash: Hex,
  serializedTransaction: Hex,
  expected: ExpectedProposal,
  context: PendingProposalContext,
): Promise<PendingProposal> {
  const { proposal, feeAssetPriceModifier } = await decodeProposal(
    hash,
    serializedTransaction,
    expected,
    context,
  ).catch(err => {
    // Without the cause, since the errors of viem have the signed bytes.
    throw err instanceof PendingProposalRejectedError ? err : new PendingProposalRejectedError('it cannot be decoded');
  });
  await checkAttestations(proposal.attestations, feeAssetPriceModifier, expected, context);
  return proposal;
}

/** Does all the checks that need nothing but the signed bytes. An error of any type means that they are wrong. */
async function decodeProposal(
  hash: Hex,
  serializedTransaction: Hex,
  { checkpoint, blobs, blobHashes, blobInput }: ExpectedProposal,
  { l1ChainId, rollup }: PendingProposalContext,
): Promise<{ proposal: PendingProposal; feeAssetPriceModifier: bigint }> {
  const sender = EthAddress.fromString(await recoverSignedTransactionAddress(serializedTransaction));
  const transaction = parseSignedTransaction(serializedTransaction);
  const { type, chainId, to, value = 0n, data = '0x', gas = 0n, nonce = 0, blobVersionedHashes = [] } = transaction;
  const { maxFeePerGas = 0n, maxPriorityFeePerGas = 0n } = transaction;
  check(computeSignedTransactionHash(serializedTransaction) === hash, 'it has another hash');
  check(type === 'eip4844' && chainId === l1ChainId && value === 0n, 'it is another kind of transaction');
  check(isSameList(blobVersionedHashes, blobHashes), 'it has other blob hashes');
  const wrappedHashes = getWrappedBlobHashes(serializedTransaction);
  check(wrappedHashes !== undefined, 'the L1 node gave it without its blobs');
  check(
    isSameList(wrappedHashes, blobHashes) && isSameList(getWrappedBlobs(serializedTransaction) ?? [], blobs),
    'it has other blobs',
  );
  check(!!to, 'it creates a contract');
  const calls = getProposeCalls(to, data, rollup);
  check(calls.length === 1, `it has ${calls.length} calls to propose, directly or in a Multicall3`);
  const [{ archive, header, oracleInput }, attestations, , , input] = decodePropose(calls[0]);
  check(archive.toLowerCase() === checkpoint.archive.root.toString(), 'it has another archive');
  check(CheckpointHeader.fromViem(header).equals(checkpoint.header), 'it has another header');
  check(input.toLowerCase() === blobInput, 'it has other blob commitments');
  return {
    proposal: {
      hash,
      serializedTransaction,
      sender,
      nonce,
      maxFeePerGas,
      maxPriorityFeePerGas,
      call: { to, data, gasLimit: gas, blobVersionedHashes: [...blobVersionedHashes] },
      attestations,
    },
    feeAssetPriceModifier: oracleInput.feeAssetPriceModifier,
  };
}

/** Checks that the committee signed the proposal. Any other error than a rejection is from the read of the committee. */
async function checkAttestations(
  attestations: ViemCommitteeAttestations,
  feeAssetPriceModifier: bigint,
  { checkpoint }: ExpectedProposal,
  { l1ChainId, rollup, epochCache, epochDuration }: PendingProposalContext,
): Promise<void> {
  try {
    const { validationResult } = await resolveCheckpointAttestationsFromCalldata(
      {
        checkpointNumber: checkpoint.number,
        archiveRoot: checkpoint.archive.root,
        header: checkpoint.header,
        feeAssetPriceModifier,
        verbatimAttestations: attestations,
      },
      epochCache,
      { epochDuration },
      { chainId: l1ChainId, rollupAddress: rollup },
    );
    check(validationResult.valid, 'the committee did not sign it');
  } catch (err) {
    throw err instanceof CheckpointAttestationsDecodeError
      ? new PendingProposalRejectedError('its attestations cannot be decoded')
      : err;
  }
}

/** Returns the calldata of the calls to `propose`. Any other wrapper than Multicall3 is unknown, and has none. */
function getProposeCalls(to: Hex, data: Hex, rollup: EthAddress): Hex[] {
  const isPropose = (target: Hex, callData: Hex) =>
    isAddressEqual(target, rollup.toString()) && callData.slice(0, 10) === PROPOSE_SELECTOR;
  if (!isAddressEqual(to, MULTI_CALL_3_ADDRESS)) {
    return isPropose(to, data) ? [data] : [];
  }
  const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data });
  return functionName === 'aggregate3'
    ? args[0].filter(({ target, callData }) => isPropose(target, callData)).map(({ callData }) => callData)
    : [];
}

function decodePropose(data: Hex) {
  const { functionName, args } = decodeFunctionData({ abi: RollupAbi, data });
  if (functionName !== 'propose') {
    throw new PendingProposalRejectedError('it has a call to another function');
  }
  return args;
}

function isSameList(a: readonly Hex[], b: readonly Hex[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

function check(condition: boolean, reason: string): asserts condition {
  if (!condition) {
    throw new PendingProposalRejectedError(reason);
  }
}
