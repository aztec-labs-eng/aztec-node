import type { PrivateKeyAccount } from 'viem/accounts';

import { hashEndpointRequest, signEndpointRequest } from '../private_endpoint.js';

/** Returns a JSON-RPC request to a private endpoint, with the headers that say who signs it. */
export async function createSignedRequest(
  identity: PrivateKeyAccount,
  method: string,
  params: unknown[],
): Promise<{ body: object; headers: Record<string, string> }> {
  const body = { jsonrpc: '2.0', id: 1, method, params };
  // `postJson` turns the body into the same text.
  return { body, headers: await signEndpointRequest(identity, hashEndpointRequest(JSON.stringify(body))) };
}

/** Returns undefined if the text is not JSON. */
export function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
