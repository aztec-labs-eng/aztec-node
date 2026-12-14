import type { ViemClient } from '@aztec-labs/ethereum/types';
import type { EthSigner } from '@aztec-labs/ethereum/eth-signer';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { makeEthSignDigest, tryRecoverAddress } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

/** Provider ID meaning "no provider": a sequencer that stakes for itself and keeps all of its rewards. */
export const SELF_PROVIDER_ID = 0;

const coinbaseRouterAbi = [
  {
    type: 'function',
    name: 'registrationMessage',
    stateMutability: 'view',
    inputs: [{ name: 'providerId', type: 'uint256' }],
    outputs: [{ name: '', type: 'bytes32' }],
  },
  {
    type: 'function',
    name: 'coinbaseOf',
    stateMutability: 'view',
    inputs: [{ name: 'attester', type: 'address' }],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'adminOf',
    stateMutability: 'view',
    inputs: [{ name: 'providerId', type: 'uint256' }],
    outputs: [{ name: 'admin', type: 'address' }],
  },
] as const;

/**
 * An attester's registration with the coinbase router: its key's signature over the router's registration message
 * for `providerId`, which anyone can submit in `registerKeys(providerId, attesters, signatures)`, and the coinbase the
 * attester proposes with so that its rewards go through the router.
 */
export type CoinbaseRouterRegistration = {
  router: string;
  providerId: number;
  coinbase: string;
  signature: `0x${string}`;
};

/** Where to register attesters: the coinbase router, and the provider they run for (`SELF_PROVIDER_ID` for solo). */
export type CoinbaseRouterTarget = {
  router: EthAddress;
  providerId: number;
};

/**
 * Reads the message attester keys sign to register with `target.providerId`. The router builds it from the chain, its
 * own address and the provider ID, so the CLI never has to know its format. Fails early on a provider the router
 * doesn't know, which would otherwise only show up when `registerKeys` reverts.
 */
export async function getRegistrationMessage(client: ViemClient, target: CoinbaseRouterTarget): Promise<Buffer32> {
  const address = target.router.toString();
  const providerId = BigInt(target.providerId);
  if (target.providerId !== SELF_PROVIDER_ID) {
    const admin = await client.readContract({ address, abi: coinbaseRouterAbi, functionName: 'adminOf', args: [providerId] });
    if (BigInt(admin) === 0n) {
      throw new Error(`Provider ${target.providerId} is not registered with the StakingRegistry or the coinbase router`);
    }
  }
  const message = await client.readContract({
    address,
    abi: coinbaseRouterAbi,
    functionName: 'registrationMessage',
    args: [providerId],
  });
  return Buffer32.fromString(message);
}

/**
 * Signs `message` with the key of every attester in `attesters`, using the matching signer, and checks each signature
 * recovers to its attester before returning it. Signing is a personal message (`eth_sign`), so a remote signer such
 * as Web3Signer signs it the same way the node signs with that key.
 */
export async function signRegistrations(
  attesters: string[],
  signers: EthSigner[],
  message: Buffer32,
): Promise<`0x${string}`[]> {
  const digest = makeEthSignDigest(message);
  const signatures: `0x${string}`[] = [];
  for (const attester of attesters) {
    const signer = signers.find(s => s.address.toString().toLowerCase() === attester.toLowerCase());
    if (!signer) {
      throw new Error(`No key found to sign the coinbase router registration for attester ${attester}`);
    }
    const signature = await signer.signMessage(message);
    const recovered = tryRecoverAddress(digest, signature);
    if (!recovered || !recovered.equals(signer.address)) {
      throw new Error(`The signature for attester ${attester} does not recover to it`);
    }
    signatures.push(signature.toString());
  }
  return signatures;
}

/**
 * Adds the coinbase router registration to each staker output entry, signed by that entry's attester key from
 * `signers`. One file then carries everything to stake a sequencer and register it with the router.
 */
export async function addRouterRegistrations(
  outputs: { attester: string; coinbaseRouter?: CoinbaseRouterRegistration }[],
  signers: EthSigner[],
  client: ViemClient,
  target: CoinbaseRouterTarget,
): Promise<void> {
  const router = target.router.toString();
  const message = await getRegistrationMessage(client, target);
  const signatures = await signRegistrations(
    outputs.map(o => o.attester),
    signers,
    message,
  );
  for (const [i, output] of outputs.entries()) {
    const coinbase = await client.readContract({
      address: router,
      abi: coinbaseRouterAbi,
      functionName: 'coinbaseOf',
      args: [EthAddress.fromString(output.attester).toString()],
    });
    output.coinbaseRouter = { router, providerId: target.providerId, coinbase, signature: signatures[i] };
  }
}
