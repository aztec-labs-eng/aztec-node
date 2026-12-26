// Modified from yarn-project/oxide-lib/src/tx_effect_hint.ts
// and yarn-project/oxide-lib-tee/src/tx_effect_hint.ts of Oxide. See NOTICE.md.
import { encodePublicDataWritesBlobFields, encodeTxStartMarker } from '@aztec-labs/blob-lib/encoding';
import { DomainSeparator } from '@aztec-labs/constants';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { TxEffect } from '@aztec-labs/stdlib/tx';

import type { TxEffectHintData } from './types.js';

/** Returns the effects of a transaction as enclaves take them, with the hashes of the ones that they do not read. */
export async function toTxEffectHintData(effect: TxEffect): Promise<TxEffectHintData> {
  const blob = effect.toTxBlobData();
  const contractClassLogs = await Promise.all(
    effect.contractClassLogs.map(async log => [log.contractAddress.toField(), await log.hash()]),
  );
  const [publicDataWritesHash, publicLogsHash, contractClassLogHash] = await Promise.all([
    computeCategoryHash(encodePublicDataWritesBlobFields(blob.publicDataWrites)),
    computeCategoryHash(blob.publicLogs),
    computeCategoryHash(contractClassLogs.flat()),
  ]);
  return {
    txStartMarker: encodeTxStartMarker(blob.txStartMarker),
    txHash: blob.txHash,
    transactionFee: blob.transactionFee,
    noteHashes: blob.noteHashes,
    nullifiers: blob.nullifiers,
    l2ToL1Msgs: blob.l2ToL1Msgs,
    privateLogs: blob.privateLogs,
    publicDataWritesHash,
    publicLogsHash,
    contractClassLogHash,
  };
}

/** Hashes a kind of effect as the protocol does, for which having none is zero. */
function computeCategoryHash(preimage: Fr[]): Promise<Fr> {
  return preimage.length === 0
    ? Promise.resolve(Fr.ZERO)
    : poseidon2HashWithSeparator(preimage, DomainSeparator.TX_EFFECT_CATEGORY_HASH);
}
