import {
  StandardContractAddress,
  type StandardContractName,
  UNSTABLE_VERSION,
  standardContractNames,
} from '@aztec-labs/standard-contracts/data';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

/** A version of a standard contract that commands can refer to. */
export type StandardContractVersion = {
  /** The contract this is a version of, such as `HandshakeRegistry`. */
  contract: StandardContractName;
  /** The first stable release that shipped this version, or `UNSTABLE_VERSION` if none has. */
  version: string;
  /**
   * Name of this version, such as `HandshakeRegistryV6_0_0`, which means the same in every release of the CLI. A version
   * that no stable release has shipped has none.
   */
  name: string | undefined;
  address: AztecAddress;
};

/** Every version of every standard contract. Those of a contract are listed together, from the oldest to the latest. */
export const standardContractVersions: StandardContractVersion[] = standardContractNames.flatMap(contract =>
  Object.entries(StandardContractAddress[contract]).map(([version, address]) => ({
    contract,
    version,
    name: version === UNSTABLE_VERSION ? undefined : `${contract}V${version.replaceAll('.', '_')}`,
    address,
  })),
);
