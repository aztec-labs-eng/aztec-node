import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { ContractArtifact, FunctionSelector } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { PublicKeys } from '@aztec-labs/stdlib/keys';
import { Buffer } from 'buffer';

import type { StandardContract } from './standard_contract.js';
import {
  type ByStandardContractVersion,
  StandardContractAddress,
  StandardContractClassId,
  StandardContractClassIdPreimage,
  StandardContractInitializationHash,
  type StandardContractName,
  StandardContractPrivateFunctions,
  StandardContractSalt,
} from './standard_contract_data.js';

/**
 * Reconstructs a version of a standard contract from precomputed data without performing any hash computations.
 * Internal to the standard-contracts package — not part of the public API.
 */
export function makeStandardContract(
  name: StandardContractName,
  version: string,
  artifact: ContractArtifact,
): StandardContract {
  const valueOf = <T>(values: ByStandardContractVersion<T>): T => values[name][version];
  const address = valueOf(StandardContractAddress);
  const salt = valueOf(StandardContractSalt);
  const classId = valueOf(StandardContractClassId);
  const { artifactHash, privateFunctionsRoot, publicBytecodeCommitment } = valueOf(StandardContractClassIdPreimage);
  const initializationHash = valueOf(StandardContractInitializationHash);

  const contractClass = {
    id: classId,
    version: 1 as const,
    artifactHash,
    privateFunctionsRoot,
    publicBytecodeCommitment,
    packedBytecode: artifact.functions.find(f => f.name === 'public_dispatch')?.bytecode ?? Buffer.alloc(0),
    privateFunctions: valueOf<{ selector: FunctionSelector; vkHash: Fr }[]>(StandardContractPrivateFunctions),
  };

  const instance = {
    version: 2 as const,
    currentContractClassId: classId,
    originalContractClassId: classId,
    initializationHash,
    immutablesHash: Fr.ZERO,
    publicKeys: PublicKeys.default(),
    salt,
    deployer: AztecAddress.ZERO,
    address,
  };

  return { version, instance, contractClass, artifact, address };
}
