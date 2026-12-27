import { keccak256, stringToHex } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

/**
 * Returns the header that identifies the sender of a request to a private endpoint, as Flashbots defines it. It only holds
 * for that exact body.
 */
export async function signEndpointRequest(identity: PrivateKeyAccount, body: string): Promise<Record<string, string>> {
  const signature = await identity.signMessage({ message: keccak256(stringToHex(body)) });
  return { 'x-flashbots-signature': `${identity.address}:${signature}` };
}

/**
 * Says what is wrong with the URL of a server that the operator chose, or returns undefined. The text goes after the name of
 * the setting, and never has the URL, which can hold credentials.
 */
export function getEndpointUrlProblem(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
    return 'is not an HTTP URL.';
  }
  return parsed.username || parsed.password ? 'cannot have a user or a password.' : undefined;
}

/** Same as {@link getEndpointUrlProblem}, for an endpoint that gets signed transactions that nobody else may see. */
export function getPrivateEndpointUrlProblem(
  url: string,
  { l1ChainId, l1RpcUrls }: { l1ChainId: number; l1RpcUrls: string[] },
): string | undefined {
  const problem = getEndpointUrlProblem(url);
  if (problem) {
    return problem;
  }
  const { protocol } = new URL(url);
  if (l1ChainId === mainnet.id && protocol !== 'https:') {
    return 'has to use https on mainnet.';
  }
  // An ordinary RPC may show transactions to everyone, and the setting is easy to fill in with the wrong URL.
  return l1RpcUrls.some(rpcUrl => getServer(rpcUrl) === getServer(url))
    ? 'is on the same server as one of the ETHEREUM_HOSTS.'
    : undefined;
}

/** Returns the host and port of a URL. A host name is the same with a dot at the end. */
function getServer(url: string): string | undefined {
  const parsed = URL.parse(url);
  return parsed ? `${parsed.hostname.replace(/\.$/, '')}:${parsed.port}` : undefined;
}
