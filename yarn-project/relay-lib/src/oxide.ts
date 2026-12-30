import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { Buffer } from 'buffer';
import {
  type Hex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAbiItem,
  parseAbiParameters,
  toFunctionSelector,
} from 'viem';

import { OXIDE_ADAPTER_ABI } from './abi.js';
import { OXIDE_WITHDRAWAL_ADAPTER_ADDRESS } from './deployment.js';
import { RelayCodecError } from './errors.js';
import { assertUint } from './integers.js';
import type { ExecutionPayload } from './payload.js';
import { joinTargetCalldata } from './target_args.js';

/** A withdrawal from Oxide as it was initiated on L2. */
export type OxideWithdrawal = {
  /** The Oxide portal of the token on L1. */
  portal: EthAddress;
  /** The contract of Oxide that the portal pays and calls. It is not the executor of relay requests. */
  executor: EthAddress;
  /** What leaves L2, with the tip. */
  amount: bigint;
  /** The part of the amount for the prover of its epoch. */
  proverTip: bigint;
  randomness: Fr;
  /** With which an enclave authorized the withdrawal on L2. Relayers need it to get the one for the portal. */
  signature: { r: Buffer32; s: Buffer32 };
  /** What the portal gives to the executor. The message on L2 commits to it. */
  userPayload: Buffer;
  /** What the portal also gives to the executor. The message on L2 does not commit to it, but the relay request does. */
  relayerPayload: Buffer;
};

/** What an enclave of Oxide signs so that a portal pays a withdrawal. */
export type OxideFinalization = {
  /** The checkpoint that ends with the archive that the enclave signed. */
  checkpointNumber: bigint;
  withdrawalId: Buffer32;
  /** The parity is 0 or 1. The highest bit of `s` is never set in signatures that the portal takes. */
  signature: { r: Buffer32; s: Buffer32; yParity: number };
};

/** Length in bytes of what a relayer resolves for a withdrawal from Oxide. */
export const OXIDE_RESOLVED_ARGS_LENGTH = 128;

const RESOLVED_ARGS_ABI = parseAbiParameters(
  'uint256 checkpointNumber, bytes32 withdrawalId, bytes32 r, bytes32 yParityAndS',
);
const NO_INPUTS = { witnesses: [], relayerResolvedArgs: '0x' } as const;
const WITHDRAW_SELECTOR = Number(toFunctionSelector(getAbiItem({ abi: OXIDE_ADAPTER_ABI, name: 'withdraw' })));

/**
 * Encodes the call to `OxideWithdrawalAdapter` that finalizes a withdrawal, with empty values for what the relayer adds.
 * Rejects a withdrawal that no portal pays, whatever its message says.
 */
export function encodeOxideWithdrawal(withdrawal: OxideWithdrawal): Hex {
  const { portal, executor, amount, proverTip, randomness, signature, userPayload, relayerPayload } = withdrawal;
  assertUint(amount, 128, 'amount');
  assertUint(proverTip, 128, 'proverTip');
  if (proverTip > amount) {
    throw new RelayCodecError('value_out_of_range', `The prover tip ${proverTip} is above the amount ${amount}`);
  }
  if (portal.isZero() || executor.isZero()) {
    throw new RelayCodecError('invalid_target', 'The portal and the executor of a withdrawal cannot be zero');
  }
  const initiation = {
    portal: portal.toString(),
    executor: executor.toString(),
    amount,
    proverTip,
    randomness: randomness.toString(),
    signatureR: signature.r.toString(),
    signatureS: signature.s.toString(),
    userPayload: bufferToHex(userPayload),
    relayerPayload: bufferToHex(relayerPayload),
  };
  return encodeFunctionData({ abi: OXIDE_ADAPTER_ABI, functionName: 'withdraw', args: [initiation, NO_INPUTS] });
}

/**
 * Decodes the withdrawal of a request. Rejects one whose call is not for `OxideWithdrawalAdapter`, or that
 * {@link encodeOxideWithdrawal} would encode in another way.
 */
export function decodeOxideWithdrawal(
  payload: Pick<ExecutionPayload, 'target' | 'selector' | 'flags' | 'fixedArgs'>,
): OxideWithdrawal {
  if (!payload.target.equals(OXIDE_WITHDRAWAL_ADAPTER_ADDRESS) || payload.selector !== WITHDRAW_SELECTOR) {
    throw new RelayCodecError('invalid_target', 'The call is not to the adapter that withdraws from Oxide');
  }
  const calldata = bufferToHex(joinTargetCalldata(payload));
  const withdrawal = tryDecode(calldata);
  if (!withdrawal || encodeOxideWithdrawal(withdrawal) !== calldata) {
    throw new RelayCodecError('invalid_calldata', 'The call does not have a valid withdrawal');
  }
  return withdrawal;
}

/** Encodes what a relayer resolves for a withdrawal, as `OxideWithdrawalAdapter` takes it. */
export function encodeOxideResolvedArgs({ checkpointNumber, withdrawalId, signature }: OxideFinalization): Buffer {
  const { r, s, yParity } = signature;
  const yParityAndS = Buffer.from(s.toBuffer());
  if (yParityAndS[0] >= 0x80 || (yParity !== 0 && yParity !== 1)) {
    throw new RelayCodecError('value_out_of_range', 'The signature has no compact form');
  }
  yParityAndS[0] |= yParity << 7;
  return hexToBuffer(
    encodeAbiParameters(RESOLVED_ARGS_ABI, [
      checkpointNumber,
      withdrawalId.toString(),
      r.toString(),
      bufferToHex(yParityAndS),
    ]),
  );
}

function tryDecode(calldata: Hex): OxideWithdrawal | undefined {
  try {
    const [initiation] = decodeFunctionData({ abi: OXIDE_ADAPTER_ABI, data: calldata }).args;
    const { amount, proverTip } = initiation;
    return {
      portal: EthAddress.fromString(initiation.portal),
      executor: EthAddress.fromString(initiation.executor),
      amount,
      proverTip,
      randomness: Fr.fromHexString(initiation.randomness),
      signature: {
        r: Buffer32.fromString(initiation.signatureR),
        s: Buffer32.fromString(initiation.signatureS),
      },
      userPayload: hexToBuffer(initiation.userPayload),
      relayerPayload: hexToBuffer(initiation.relayerPayload),
    };
  } catch {
    return undefined;
  }
}
