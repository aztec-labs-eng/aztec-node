import { keccak256, stringToHex } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';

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
