import { type Hex, concatHex, keccak256, stringToHex } from 'viem';

const TAG = stringToHex('AZTEC_RELAY_TEST_ANSWER_V1', { size: 32 });

/** Computes the only answer that the test contracts on L1 accept for a question of 32 bytes. */
export function computeAnswer(question: Hex): Hex {
  return keccak256(concatHex([TAG, question]));
}
