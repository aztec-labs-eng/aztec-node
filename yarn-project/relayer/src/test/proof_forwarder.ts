import type { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayProofForwarderAbi, RelayProofForwarderBytecode } from '@aztec-labs/l1-contracts.js';
import { type Hex, encodeFunctionData, zeroHash } from 'viem';

import type { RelayL1 } from './relay_l1.js';

/**
 * Deploys the contract that submits proofs and records them in the vault. Tests give the rollup proofs that nobody
 * verified, so this one sends them to an account without code, and only records them.
 */
export async function deployRecordingForwarder({
  client,
  publicClient,
  cheatCodes,
  contracts,
}: RelayL1): Promise<EthAddress> {
  const hash = await client.deployContract({
    abi: RelayProofForwarderAbi,
    bytecode: RelayProofForwarderBytecode,
    args: [contracts.vault.toString()],
  });
  await cheatCodes.evmMine();
  const { contractAddress } = await publicClient.getTransactionReceipt({ hash });
  const forwarder = EthAddress.fromString(contractAddress!);
  const code = await cheatCodes.getBytecode(forwarder);
  const changed = code.replaceAll(contracts.rollup.toString().slice(2), EthAddress.random().toString().slice(2)) as Hex;
  if (changed === code) {
    throw new Error('The code of the forwarder does not have the address of the rollup');
  }
  await cheatCodes.etch(forwarder, changed);
  return forwarder;
}

/** Encodes the submission of a proof of the checkpoints up to one. */
export function encodeProofSubmission(end: CheckpointNumber): Hex {
  return encodeFunctionData({
    abi: RelayProofForwarderAbi,
    functionName: 'submitEpochRootProof',
    args: [
      {
        start: 1n,
        end: BigInt(end),
        args: {
          previousArchive: zeroHash,
          endArchive: zeroHash,
          outHash: zeroHash,
          previousInboxRollingHash: zeroHash,
          endInboxRollingHash: zeroHash,
          proverId: EthAddress.ZERO.toString(),
        },
        provenCheckpointFees: [],
        headers: [],
        attestations: { signatureIndices: '0x', signaturesOrAddresses: '0x' },
        blobInputs: '0x',
        proof: '0x',
      },
    ],
  });
}
