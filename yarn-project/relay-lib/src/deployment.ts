import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { getContractAddress } from 'viem';

import { assertUint } from './integers.js';

/** L1 contracts that one transaction deploys together. */
export type RelayContractAddresses = {
  /** The contract that creates the other two. It has no use afterwards. */
  deployer: EthAddress;
  /** The executor with authority ID zero. */
  executor: EthAddress;
  vault: EthAddress;
};

/**
 * Address of `OxideWithdrawalAdapter` on every chain, which is the target of requests that withdraw from Oxide. It
 * comes from the bytecode of the contract, the deterministic deployment proxy and a salt of zero.
 */
export const OXIDE_WITHDRAWAL_ADAPTER_ADDRESS = EthAddress.fromString('0x92ccB410B8d715Cf5ac9f51a67776Fc8f55557f6');

/**
 * Predicts the addresses of the contracts that an account deploys with `RelayDeployer`, in a transaction without a
 * recipient. The address of the ledger on L2 depends on the one of the vault, so it has to be known in advance.
 * @param account - The account that sends the transaction.
 * @param nonce - The nonce of that transaction. If it fails, the next one leads to other addresses.
 */
export function computeRelayContractAddresses(account: EthAddress, nonce: number): RelayContractAddresses {
  assertUint(nonce, 64, 'nonce');
  const deployer = computeCreateAddress(account, nonce);
  return {
    deployer,
    // The first nonce of a contract is one.
    executor: computeCreateAddress(deployer, 1),
    vault: computeCreateAddress(deployer, 2),
  };
}

function computeCreateAddress(creator: EthAddress, nonce: number): EthAddress {
  return EthAddress.fromString(getContractAddress({ from: creator.toString(), nonce: BigInt(nonce) }));
}
