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

/** The plan of a proof that only pays with some executions, as the submission guard takes it. */
const SUBMISSION_PLAN = {
  name: '_plan',
  type: 'tuple',
  internalType: 'struct SubmissionPlan',
  components: [
    { name: 'targetBlock', type: 'uint256', internalType: 'uint256' },
    { name: 'parentHash', type: 'bytes32', internalType: 'bytes32' },
    { name: 'publisher', type: 'address', internalType: 'address' },
    { name: 'payee', type: 'address', internalType: 'address' },
    { name: 'proofCallHash', type: 'bytes32', internalType: 'bytes32' },
    { name: 'provenBefore', type: 'uint256', internalType: 'uint256' },
    { name: 'tipDeadline', type: 'uint40', internalType: 'uint40' },
    { name: 'minEthPerFeeAsset', type: 'uint256', internalType: 'uint256' },
    { name: 'needed', type: 'uint256', internalType: 'uint256' },
    {
      name: 'exits',
      type: 'tuple[]',
      internalType: 'struct GuardedExit[]',
      components: [
        { name: 'requestId', type: 'bytes32', internalType: 'bytes32' },
        { name: 'minGasPayment', type: 'uint96', internalType: 'uint96' },
        { name: 'weight', type: 'uint128', internalType: 'uint128' },
      ],
    },
  ],
} as const;

/**
 * The functions of the submission guard: the first one submits a proof as the forwarder does, and the second one fails
 * unless that proof is in the same block and enough of its executions paid.
 */
export const SUBMISSION_GUARD_ABI = [
  { ...SUBMIT_PROOF, name: 'submitProof', inputs: [SUBMISSION_PLAN, ...SUBMIT_PROOF.inputs] },
  { type: 'function', name: 'assertTips', inputs: [SUBMISSION_PLAN], outputs: [], stateMutability: 'view' },
] as const;

/** Selector of the call that submits a proof that depends on some executions. */
export const SUBMIT_GUARDED_PLAN_SELECTOR = toFunctionSelector(SUBMISSION_GUARD_ABI[0]);

/** Selector of the call that checks those executions. */
export const CHECK_GUARDED_PLAN_SELECTOR = toFunctionSelector(SUBMISSION_GUARD_ABI[1]);

/** Selectors of the calls that submit an epoch proof, to the rollup or to a contract that passes it on. */
export const SUBMIT_PROOF_SELECTORS = [
  toFunctionSelector(SUBMIT_PROOF),
  toFunctionSelector(GUARDED_PROOF_ABI[0]),
  SUBMIT_GUARDED_PLAN_SELECTOR,
];
