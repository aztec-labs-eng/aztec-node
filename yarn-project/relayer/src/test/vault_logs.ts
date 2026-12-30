import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { RELAY_VAULT_ABI } from '@aztec-labs/relay-lib';
import { type Log, encodeAbiParameters, getAbiItem, padHex, parseAbiParameters, toEventSelector } from 'viem';

/** Returns the log of a simulation in which the vault settles a request that only pays for its gas. */
export function makeSettledLog(vault: EthAddress, id: Fr, payee: EthAddress, gasPayment: bigint): Log {
  const event = getAbiItem({ abi: RELAY_VAULT_ABI, name: 'RequestSettled' });
  const topics: Log['topics'] = [toEventSelector(event), id.toString(), padHex('0x'), padHex(payee.toString())];
  const data = encodeAbiParameters(parseAbiParameters('uint96, uint80, uint128'), [gasPayment, 0n, 0n]);
  const position = {
    blockHash: null,
    blockNumber: null,
    logIndex: null,
    transactionHash: null,
    transactionIndex: null,
  };
  return { address: vault.toString(), topics, data, removed: false, ...position };
}
