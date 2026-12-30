import { partition } from '@aztec-labs/foundation/collection';
import type { LookupAddress } from 'node:dns';
import { Resolver } from 'node:dns/promises';
import { type LookupFunction, type TcpSocketConnectOpts, isIP } from 'node:net';
import { addAbortSignal } from 'node:stream';
import { type ConnectionOptions, type TLSSocket, connect } from 'node:tls';

import { OutboundError } from './outbound-error.js';
import { isPublicAddress } from './public-address.js';

/** Wait for an answer of a DNS server. The second try waits for longer, and there is no third one. */
const DNS_TIMEOUT_MS = 1000;
const DNS_TRIES = 2;
/** Addresses of each family to try. A name can have thousands, and each can be of a different victim. */
const MAX_ADDRESSES_PER_FAMILY = 2;
/** Wait for a connection before trying the next address. The default is too short for a server on another continent. */
const ADDRESS_TIMEOUT_MS = 1000;

/** Opens a TLS connection, which closes when the signal aborts. */
export type OpenConnection = (hostname: string, port: number, signal: AbortSignal) => TLSSocket;

/** How to reach the servers. Tests have their own, since theirs are not public. */
export type OutboundNetwork = {
  resolve: (hostname: string, signal: AbortSignal) => Promise<LookupAddress[]>;
  isAllowed: (address: string) => boolean;
  /** Certificate authorities to trust instead of those of Node.js. */
  ca?: string;
};

/** Connects to a server on the public Internet. */
export const openPublicConnection: OpenConnection = (hostname, port, signal) =>
  openConnection(hostname, port, signal, { resolve: resolveAddresses, isAllowed: isPublicAddress });

/**
 * Connects to a host by its name, if all its addresses are allowed. They are checked as the socket takes them, so the name
 * cannot have others by the time it connects. An IP address instead of a name would skip that, so it is rejected.
 */
export function openConnection(
  hostname: string,
  port: number,
  signal: AbortSignal,
  { resolve, isAllowed, ca }: OutboundNetwork,
): TLSSocket {
  if (isIP(hostname)) {
    throw new OutboundError('blocked-address');
  }
  const getAddresses = async () => {
    const addresses = await resolve(hostname, signal);
    if (addresses.length === 0) {
      throw new OutboundError('no-response', { code: 'ENODATA' });
    }
    if (!addresses.every(({ address }) => isAllowed(address))) {
      throw new OutboundError('blocked-address');
    }
    const families = partition(addresses, ({ family }) => family === 4);
    return families.flatMap(family => family.slice(0, MAX_ADDRESSES_PER_FAMILY));
  };
  const lookup: LookupFunction = (_hostname, _options, callback) => {
    getAddresses().then(
      addresses => callback(null, addresses),
      err => callback(err, []),
    );
  };
  const options: ConnectionOptions & TcpSocketConnectOpts = {
    host: hostname,
    port,
    servername: hostname,
    ALPNProtocols: ['http/1.1'],
    // Explicit, because an environment variable can change the default.
    rejectUnauthorized: true,
    ca,
    lookup,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: ADDRESS_TIMEOUT_MS,
  };
  return addAbortSignal(signal, connect(options));
}

/**
 * Asks the DNS servers of the system for the addresses of a name. Unlike `dns.lookup`, it does not take a thread of the
 * pool that the rest of the node shares, where a few names with slow servers would hold up all other lookups.
 */
export async function resolveAddresses(
  hostname: string,
  signal: AbortSignal,
  resolver = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: DNS_TRIES }),
): Promise<LookupAddress[]> {
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const [ipv4, ipv6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
    if (ipv4.status === 'rejected' && ipv6.status === 'rejected') {
      throw ipv4.reason;
    }
    const toAddresses = (result: PromiseSettledResult<string[]>, family: 4 | 6) =>
      result.status === 'fulfilled' ? result.value.map(address => ({ address, family })) : [];
    return [...toAddresses(ipv4, 4), ...toAddresses(ipv6, 6)];
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
