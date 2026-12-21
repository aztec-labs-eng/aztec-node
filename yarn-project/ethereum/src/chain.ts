import type { Chain } from 'viem';
import { foundry } from 'viem/chains';

import { AZTEC_TEST_CHAIN_ID } from './constants.js';

/**
 * Interface containing the connection and chain properties to interact with a blockchain.
 */
export interface EthereumChain {
  /**
   * An instance of the viem chain data.
   */
  chainInfo: Chain;

  /**
   * The list of actual urls to be used.
   */
  rpcUrls: string[];
}

/**
 * Helper function to create an instance of Aztec Chain from an rpc url and chain id.
 * @param rpcUrls - The rpc url of the chain or a chain identifier (e.g. 'http://localhost:8545')
 * @param chainId - The chain id of the chain or a chain identifier (e.g. 1337)
 */
export function createEthereumChain(rpcUrls: string[], _chainId: number | string): EthereumChain {
  let chainId: number;
  if (typeof _chainId === 'string') {
    chainId = +_chainId;
  } else {
    chainId = _chainId;
  }
  if (chainId) {
    return {
      chainInfo: disableReplacementDetectionOnAnvil({
        id: chainId,
        name: 'Ethereum',
        rpcUrls: {
          default: {
            http: rpcUrls,
          },
        },
        nativeCurrency: {
          decimals: 18,
          name: 'Ether',
          symbol: 'ETH',
        },
      }),
      rpcUrls,
    };
  } else {
    return {
      chainInfo: disableReplacementDetectionOnAnvil(foundry),
      rpcUrls,
    };
  }
}

/**
 * Disables viem's transaction replacement detection on Anvil test chains unless explicitly configured. viem's
 * `waitForTransactionReceipt` sets an internal `retrying` flag while fetching the block for replacement checks and
 * drops any `watchBlockNumber` tick that arrives meanwhile, while `watchBlockNumber` still advances `prevBlockNumber`.
 * On an automine Anvil chain where no further blocks arrive on their own, dropping the block that mined the tx hangs
 * until the receipt timeout expires.
 */
export function disableReplacementDetectionOnAnvil(chain: Chain): Chain {
  return isAnvilTestChain(chain.id) && chain.supportsTransactionReplacementDetection === undefined
    ? { ...chain, supportsTransactionReplacementDetection: false }
    : chain;
}

/**
 * Helper function to determine if a chain id is an instance of Anvil
 */
export function isAnvilTestChain(_chainId: number | string): boolean {
  let chainId: number;
  if (typeof _chainId === 'string') {
    chainId = +_chainId;
  } else {
    chainId = _chainId;
  }
  const testChains = [foundry.id, AZTEC_TEST_CHAIN_ID];
  return testChains.includes(chainId);
}
