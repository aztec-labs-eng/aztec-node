import type { SecretValue } from '@aztec-labs/foundation/config';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type HttpPostLimits, postJson } from '@aztec-labs/foundation/http-post';
import type { PrivateKeyAccount } from 'viem/accounts';
import { mainnet, sepolia } from 'viem/chains';
import { z } from 'zod';

import { getServer } from '../private_endpoint.js';
import { createSignedRequest, tryParseJson } from './signed_request.js';

/** The relays of Flashbots, which take `eth_sendPrivateTransaction`, by L1 chain ID. */
const FLASHBOTS_RELAY_URLS: Record<number, string> = {
  [mainnet.id]: 'https://relay.flashbots.net',
  [sepolia.id]: 'https://relay-sepolia.flashbots.net',
};

const MAX_ANSWER_BYTES = 16 * 1024;

const delegationSchema = z.object({ result: z.object({ from: EthAddress.schema, to: EthAddress.schema }) });
/** Without its message, which could repeat anything from the request. */
const errorSchema = z.object({ error: z.object({ code: z.number() }) });

/** Returns the URL of the relay of Flashbots for an L1 chain, or undefined if there is none. */
export function getFlashbotsRelayUrl(l1ChainId: number): string | undefined {
  return FLASHBOTS_RELAY_URLS[l1ChainId];
}

/** Whether a URL is that of a relay of Flashbots, whose methods and preferences other endpoints may not have. */
export function isFlashbotsRelay(url: string): boolean {
  const server = getServer(url);
  return server !== undefined && Object.values(FLASHBOTS_RELAY_URLS).some(relay => getServer(relay) === server);
}

/**
 * Asks the relay of Flashbots to pay the gas fee refunds of an identity to another address. This is for everything that
 * the identity signs, anywhere, and replaces what was set before. Flashbots has no method to look that up.
 * @throws If the relay does not confirm it. The message never has the URL, nor anything that the relay wrote.
 */
export async function delegateGasRefunds(
  { url, identity, recipient }: { url: SecretValue<string>; identity: PrivateKeyAccount; recipient: EthAddress },
  limits: Omit<HttpPostLimits, 'maxBytes'>,
): Promise<void> {
  const params = [identity.address, recipient.toChecksumString()];
  const { body, headers } = await createSignedRequest(identity, 'flashbots_setFeeRefundRecipient', params);
  const response = await postJson(url.getValue(), body, { ...limits, maxBytes: MAX_ANSWER_BYTES }, headers);
  const answer = tryParseJson(response.body);

  const delegation = delegationSchema.safeParse(answer);
  if (!delegation.success || response.status < 200 || response.status >= 300) {
    const error = errorSchema.safeParse(answer);
    const problem = error.success ? `answered with the error ${error.data.error.code}` : 'did not confirm it';
    throw new Error(`The relay ${problem} (HTTP status ${response.status})`);
  }
  const { from, to } = delegation.data.result;
  if (!from.equals(EthAddress.fromString(identity.address)) || !to.equals(recipient)) {
    throw new Error(`The relay confirmed another delegation, from ${from} to ${to}`);
  }
}
