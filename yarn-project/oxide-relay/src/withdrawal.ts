// Modified from yarn-project/oxide-client/src/withdrawal_in_tx.ts,
// yarn-project/oxide-client/src/utils/withdrawal.ts, yarn-project/oxide-client/src/produce_tx_effects_hints.ts and
// yarn-project/oxide-client/src/signer_registration.ts of Oxide. See NOTICE.md.
import { tryRecoverAddress } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { BlockHash } from '@aztec-labs/stdlib/block';
import type { IndexedTxEffect } from '@aztec-labs/stdlib/tx';

import type { ChainDataSource } from './chain_data_source.js';
import { extractMetadata, extractWithdrawalMessageHashes } from './da_extractors.js';
import { EnclaveRejected, PermanentError, PortalError } from './errors.js';
import {
  computeFinalDigest,
  computeSignerRegistrationMessageHash,
  computeWithdrawMessageHash,
  computeWithdrawalId,
} from './hash.js';
import { fetchHistoricalL1ToL2MessageWitness } from './l1_to_l2_history.js';
import { toTxEffectHintData } from './tx_effect_hint.js';
import type {
  PortalDomain,
  TEEMetadata,
  WithdrawalFinalizationInput,
  WithdrawalFinalizationOutput,
  WithdrawalInTx,
} from './types.js';

/** A withdrawal that its transaction did initiate. */
export type VerifiedWithdrawal = WithdrawalInTx & {
  readonly domain: PortalDomain;
  readonly effect: IndexedTxEffect;
  /** Hash of the message to the portal. */
  readonly messageHash: Fr;
  readonly metadata: TEEMetadata;
};

/**
 * Checks that the L2 token authorized a withdrawal in a transaction, which also sent its message to the portal.
 * @throws PermanentError if not. What a transaction did never changes.
 */
export async function verifyWithdrawalInTx(
  domain: PortalDomain,
  { txHash, finalizationData }: WithdrawalInTx,
  effect: IndexedTxEffect,
): Promise<VerifiedWithdrawal> {
  if (finalizationData.executor.isZero()) {
    throw new PermanentError('The withdrawal has no executor');
  }
  if (finalizationData.proverTip > finalizationData.amount) {
    throw new PermanentError('The withdrawal has a tip above its amount');
  }
  const { data } = effect;
  if (!data.txHash.equals(txHash)) {
    throw new Error(`Got the effects of transaction ${data.txHash} instead of ${txHash}`);
  }
  const messageHash = computeWithdrawMessageHash(domain, finalizationData);
  const authorized = await extractWithdrawalMessageHashes(data, domain.l2Token);
  if (!authorized.some(hash => hash.equals(messageHash))) {
    throw new PermanentError(`Transaction ${txHash} did not authorize withdrawal ${messageHash}`);
  }
  if (!data.l2ToL1Msgs.some(hash => hash.equals(messageHash))) {
    throw new PermanentError(`Transaction ${txHash} did not send the message of withdrawal ${messageHash}`);
  }
  const metadata = await extractMetadata(data, domain.l2Token);
  return { txHash, finalizationData, domain, effect, messageHash, metadata };
}

/**
 * Collects what an enclave needs to sign the finalization of a withdrawal.
 * @param archiveRoot - Archive after the last block of a proven checkpoint, which includes the transaction. The portal
 * only takes the signature with the number of that checkpoint.
 * @throws PortalError if the archive does not have the transaction, which one of a later checkpoint can have.
 * @throws PermanentError if no archive leads to a signature. Any other error is of the source.
 */
export async function buildWithdrawalFinalizationInput(
  chain: ChainDataSource,
  withdrawal: VerifiedWithdrawal,
  archiveRoot: Fr,
): Promise<WithdrawalFinalizationInput> {
  const { txHash, effect, metadata, messageHash, finalizationData } = withdrawal;
  const [txBlockHeader, effectWitness] = await Promise.all([
    chain.getBlockHeader(effect.l2BlockNumber),
    chain.getTxEffectMembershipWitness(txHash),
  ]);
  if (!txBlockHeader || !effectWitness) {
    throw new Error(`There is no block for transaction ${txHash}`);
  }
  // The source reads each of them at a different time, and a block can be replaced in the meantime.
  if (!effectWitness.root.equals(txBlockHeader.txEffectsTreeRoot)) {
    throw new Error(`The effects of transaction ${txHash} are not in block ${effect.l2BlockNumber}`);
  }
  const txBlockHash = await txBlockHeader.hash();
  // Before the anchor, which can only be missing for good if the archive goes as far as the transaction.
  const archiveMembershipWitness = await getArchiveWitness(chain, archiveRoot, txBlockHash);
  const [anchorBlockHashMembershipWitness, signerRegistrationWitness, txEffect] = await Promise.all([
    getAnchorWitness(chain, archiveRoot, metadata.anchorBlockHash),
    getSignerRegistrationWitness(chain, withdrawal, txBlockHash, txBlockHeader),
    toTxEffectHintData(effect.data),
  ]);
  return {
    archiveRoot,
    hints: {
      archiveMembershipWitness,
      txEffectsHints: {
        txBlockHeader,
        txEffect,
        leafIndex: effectWitness.leafIndex,
        siblingPath: effectWitness.siblingPath.toFields(),
      },
    },
    withdrawalSignature: finalizationData.withdrawalSignature,
    messageHash,
    anchorBlockHashMembershipWitness,
    signerRegistrationWitness,
  };
}

/**
 * Checks that the portal can take what an enclave signed: that it is for the withdrawal and the archive, and that the
 * signature is of the enclave.
 * @param enclave - Address of the enclave that the request was for, which the registry has.
 * @throws EnclaveRejected if not.
 */
export function verifyWithdrawalFinalization(
  { domain, txHash, messageHash }: Pick<VerifiedWithdrawal, 'domain' | 'txHash' | 'messageHash'>,
  archiveRoot: Fr,
  enclave: EthAddress,
  { withdrawalId, finalDigest, signature }: WithdrawalFinalizationOutput,
): void {
  const expectedId = computeWithdrawalId(txHash, messageHash);
  const expectedDigest = computeFinalDigest(domain, archiveRoot, expectedId, messageHash);
  if (!withdrawalId.equals(expectedId) || !finalDigest.equals(expectedDigest)) {
    throw new EnclaveRejected('The enclave signed something else than the withdrawal');
  }
  if (!tryRecoverAddress(expectedDigest, signature)?.equals(enclave)) {
    throw new EnclaveRejected('The signature is not of the enclave');
  }
}

async function getArchiveWitness(chain: ChainDataSource, archiveRoot: Fr, blockHash: BlockHash) {
  const witness = await chain.getBlockHashMembershipWitness(archiveRoot, blockHash);
  if (!witness) {
    throw new PortalError(`Block ${blockHash} is not in archive ${archiveRoot}`);
  }
  return witness;
}

/** Returns the witness of the block that the operation was built on, which comes before the one of the transaction. */
async function getAnchorWitness(chain: ChainDataSource, archiveRoot: Fr, blockHash: BlockHash) {
  const witness = await chain.getBlockHashMembershipWitness(archiveRoot, blockHash);
  if (!witness) {
    throw new PermanentError(`The operation was built on block ${blockHash}, which is not in the chain`);
  }
  return witness;
}

/** Returns the witness, in the block of the transaction, of the message that announced the enclave of a withdrawal. */
async function getSignerRegistrationWitness(
  chain: ChainDataSource,
  { domain, metadata }: VerifiedWithdrawal,
  txBlockHash: BlockHash,
  txBlockHeader: Parameters<typeof fetchHistoricalL1ToL2MessageWitness>[2],
) {
  const messageHash = computeSignerRegistrationMessageHash(
    domain,
    metadata.publicKey(),
    metadata.registrationLeafIndex,
  );
  let witness;
  try {
    witness = await chain.getL1ToL2MessageMembershipWitness(messageHash, txBlockHash);
  } catch {
    return fetchHistoricalL1ToL2MessageWitness(chain, messageHash, txBlockHeader);
  }
  if (!witness) {
    throw new PermanentError(`Registry ${domain.teeRegistry} had not announced the enclave of the withdrawal`);
  }
  return witness;
}
