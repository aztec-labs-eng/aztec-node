import { getExpectedAddress } from '@aztec-labs/ethereum/deploy-l1-contract';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RelayProofForwarderAbi, RelayProofForwarderBytecode } from '@aztec-labs/l1-contracts.js';
import { zeroHash } from 'viem';

/**
 * Returns the address of the forwarder that records proofs in a vault. It comes from the bytecode of the forwarder and
 * the vault, through the deterministic deployment proxy, so anyone can deploy it, and only once.
 */
export function computeProofForwarderAddress(vault: EthAddress): EthAddress {
  return EthAddress.fromString(getForwarderDeployment(vault).address);
}

/** Returns what to send to the deterministic deployment proxy to deploy the forwarder of a vault, and its address. */
export function getForwarderDeployment(vault: EthAddress) {
  return getExpectedAddress(RelayProofForwarderAbi, RelayProofForwarderBytecode, [vault.toString()], zeroHash);
}
