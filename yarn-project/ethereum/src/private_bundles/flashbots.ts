import { mainnet, sepolia } from 'viem/chains';

/** The relays of Flashbots, which take `eth_sendPrivateTransaction`, by L1 chain ID. */
const FLASHBOTS_RELAY_URLS: Record<number, string> = {
  [mainnet.id]: 'https://relay.flashbots.net',
  [sepolia.id]: 'https://relay-sepolia.flashbots.net',
};

/** Returns the URL of the relay of Flashbots for an L1 chain, or undefined if there is none. */
export function getFlashbotsRelayUrl(l1ChainId: number): string | undefined {
  return FLASHBOTS_RELAY_URLS[l1ChainId];
}
