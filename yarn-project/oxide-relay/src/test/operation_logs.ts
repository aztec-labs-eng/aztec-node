import { PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec-labs/constants';
import { padArrayEnd, times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { PrivateLog, SiloedTag, Tag } from '@aztec-labs/stdlib/logs';

import { TEE_METADATA_DA_TAG, TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG } from '../constants.js';

/**
 * Returns the logs of an operation of the L2 token that authorizes some withdrawals. They say that an enclave with a key
 * full of zeros authorized it, which only another enclave would notice.
 */
export function makeOperationLogs(l2Token: AztecAddress, messageHashes: Fr[]): Promise<PrivateLog[]> {
  const makeLog = async (tag: bigint, payload: Fr[]) => {
    const { value } = await SiloedTag.computeFromTagAndApp(new Tag(new Fr(tag)), l2Token);
    const fields = [value, ...payload];
    return new PrivateLog(padArrayEnd(fields, Fr.ZERO, PRIVATE_LOG_SIZE_IN_FIELDS), fields.length);
  };
  const metadata = times(6, () => Fr.ZERO);
  return Promise.all([
    makeLog(TEE_METADATA_DA_TAG, metadata),
    makeLog(TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG, messageHashes),
  ]);
}
