// Modified from yarn-project/oxide-lib-tee/src/da_extractors.ts of Oxide. See NOTICE.md.
import { MAX_L2_TO_L1_MSGS_PER_TX } from '@aztec-labs/constants';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { SiloedTag, Tag } from '@aztec-labs/stdlib/logs';
import type { TxEffect } from '@aztec-labs/stdlib/tx';

import { TEE_METADATA_DA_TAG, TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG } from './constants.js';
import { PermanentError } from './errors.js';
import { TEEMetadata } from './types.js';

type EffectLogs = Pick<TxEffect, 'privateLogs'>;

/**
 * Returns the hashes of the withdrawals that a transaction of the token authorized.
 * @throws PermanentError if there are more than a transaction can send.
 */
export async function extractWithdrawalMessageHashes(effect: EffectLogs, l2Token: AztecAddress): Promise<Fr[]> {
  const hashes = (await findPayloads(effect, l2Token, TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG)).flat();
  if (hashes.length > MAX_L2_TO_L1_MSGS_PER_TX) {
    throw new PermanentError(`The operation has ${hashes.length} withdrawals, more than a transaction can have`);
  }
  return hashes;
}

/**
 * Returns what a transaction of the token says about the enclave that authorized it.
 * @throws PermanentError if it does not say it exactly once.
 */
export async function extractMetadata(effect: EffectLogs, l2Token: AztecAddress): Promise<TEEMetadata> {
  const payloads = await findPayloads(effect, l2Token, TEE_METADATA_DA_TAG);
  if (payloads.length !== 1) {
    throw new PermanentError(`Expected the metadata of one operation of ${l2Token}, found ${payloads.length}`);
  }
  const [xHi, xLo, yHi, yLo, anchorBlockHash, registrationLeafIndex] = payloads[0];
  if (registrationLeafIndex === undefined) {
    throw new PermanentError(`The metadata of the operation has only ${payloads[0].length} fields`);
  }
  if ([xHi, xLo, yHi, yLo].some(half => half.toBigInt() >> 128n !== 0n)) {
    throw new PermanentError('Half of a key in the metadata of the operation does not fit in 128 bits');
  }
  return new TEEMetadata(xHi, xLo, yHi, yLo, new BlockHash(anchorBlockHash), registrationLeafIndex);
}

/** Returns the fields after the tag of each log that has it. The padding of a log is not part of the transaction. */
async function findPayloads({ privateLogs }: EffectLogs, contract: AztecAddress, tag: bigint): Promise<Fr[][]> {
  const { value } = await SiloedTag.computeFromTagAndApp(new Tag(new Fr(tag)), contract);
  return privateLogs
    .map(log => log.getEmittedFields())
    .filter(([first]) => first?.equals(value))
    .map(fields => fields.slice(1));
}
