import { keccak256, stringToHex } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';

const MAX_MESSAGE_LENGTH = 200;
/** Shorter parts of a URL are words like `v2` or `fast`. */
const MIN_CREDENTIAL_LENGTH = 6;

/** Longer than a hash, so it could be part of a signed transaction or a signature. */
const LONG_HEX = /(0x)?[0-9a-f]{65,}/gi;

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
  const { protocol, host } = new URL(url);
  if (l1ChainId === mainnet.id && protocol !== 'https:') {
    return 'has to use https on mainnet.';
  }
  // An ordinary RPC may show transactions to everyone, and the setting is easy to fill in with the wrong URL.
  return l1RpcUrls.some(rpcUrl => URL.parse(rpcUrl)?.host === host)
    ? 'is on the same server as one of the ETHEREUM_HOSTS.'
    : undefined;
}

/** Leaves out all of a message if it repeats any part of the URL of its endpoint, since each can be a credential. */
export function redactEndpointUrl(message: string, url: string): string {
  const { hostname, pathname, search } = new URL(url);
  const parts = [hostname, ...pathname.split('/'), ...search.slice(1).split(/[&=]/)];
  const hasPart = parts.some(
    part => part.length >= MIN_CREDENTIAL_LENGTH && message.toLowerCase().includes(part.toLowerCase()),
  );
  return hasPart ? '[redacted]' : message;
}

/** Shortens a message for logs, without anything in it that is long enough to be a signed transaction or a signature. */
export function redactSignedBytes(message: string): string {
  return message.replace(LONG_HEX, '[redacted]').slice(0, MAX_MESSAGE_LENGTH);
}
