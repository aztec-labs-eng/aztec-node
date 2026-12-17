import type { ContractArtifact } from '@aztec-labs/stdlib/abi';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type {
  ContractClassIdPreimage,
  ContractClassWithId,
  ContractInstanceWithAddress,
} from '@aztec-labs/stdlib/contract';

/** A non-protocol contract deployed at a canonical artifact-derived address. */
export interface StandardContract {
  /** The first stable release that shipped this version of the contract, or `UNSTABLE_VERSION` if none has. */
  version: string;
  /** Canonical deployed instance. */
  instance: ContractInstanceWithAddress;
  /** Contract class of this contract. */
  contractClass: ContractClassWithId & ContractClassIdPreimage;
  /** Complete contract artifact. */
  artifact: ContractArtifact;
  /** Deployment address for the canonical instance. */
  address: AztecAddress;
}
