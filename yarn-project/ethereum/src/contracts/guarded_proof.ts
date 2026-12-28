import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';

import { getAbiItem, toFunctionSelector } from 'viem';

const SUBMIT_PROOF = getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' });

/**
 * The function of the relay proof forwarder that submits a proof only if it moves the proven tip by enough checkpoints.
 * The first argument is the one of the rollup.
 */
export const GUARDED_PROOF_ABI = [
  {
    ...SUBMIT_PROOF,
    name: 'submitEpochRootProofGuarded',
    inputs: [...SUBMIT_PROOF.inputs, { name: '_minimumNew', type: 'uint256', internalType: 'uint256' }],
  },
] as const;

/** Selectors of the calls that submit an epoch proof, to the rollup or to a contract that forwards it. */
export const SUBMIT_PROOF_SELECTORS = [toFunctionSelector(SUBMIT_PROOF), toFunctionSelector(GUARDED_PROOF_ABI[0])];
