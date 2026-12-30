import { encodePrivateLogsBlobFields } from '@aztec-labs/blob-lib/encoding';
import { DomainSeparator } from '@aztec-labs/constants';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { TxEffect, TxHash, computeTxEffectsTreeLeaf } from '@aztec-labs/stdlib/tx';

import { toTxEffectHintData } from './tx_effect_hint.js';
import type { TxEffectHintData } from './types.js';

describe('effects of a transaction', () => {
  const hashCategory = (fields: readonly Fr[]) =>
    fields.length === 0 ? Fr.ZERO : poseidon2HashWithSeparator([...fields], DomainSeparator.TX_EFFECT_CATEGORY_HASH);

  /** Returns the leaf that an enclave looks for in the tree of the block. */
  const computeLeaf = async (hint: TxEffectHintData) => {
    const categories = [
      hint.txStartMarker,
      hint.transactionFee,
      await hashCategory(hint.noteHashes),
      await hashCategory(hint.nullifiers),
      await hashCategory(hint.l2ToL1Msgs),
      hint.publicDataWritesHash,
      await hashCategory(encodePrivateLogsBlobFields(hint.privateLogs.map(log => [...log]))),
      hint.publicLogsHash,
      hint.contractClassLogHash,
    ];
    const categoriesHash = await poseidon2HashWithSeparator(categories, DomainSeparator.TX_EFFECT_CATEGORIES_HASH);
    return computeTxEffectsTreeLeaf(TxHash.fromField(hint.txHash), categoriesHash);
  };

  it.each([
    [
      'of every kind',
      () => TxEffect.random({ numContractClassLogs: 1, numPublicCallsPerTx: 2, numPublicLogsPerCall: 2 }),
    ],
    ['of no kind', () => Promise.resolve(TxEffect.empty())],
  ])('are the ones that the protocol hashes, with effects %s', async (_name, makeEffect) => {
    const effect = await makeEffect();
    expect(await computeLeaf(await toTxEffectHintData(effect))).toEqual(await effect.computeTxEffectsTreeLeaf());
  });
});
