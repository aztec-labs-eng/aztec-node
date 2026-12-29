import type { BaseFeeHistory } from '@aztec-labs/ethereum/base-fee-history';

/** For tests that do not depend on the history of L1: any base fee is low, and prices use the one of the next block. */
export const ANY_BASE_FEE: Pick<BaseFeeHistory, 'getLowBaseFee' | 'peekLowBaseFee'> = {
  getLowBaseFee: () => Promise.resolve(2n ** 256n - 1n),
  peekLowBaseFee: () => undefined,
};
