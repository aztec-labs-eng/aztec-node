import { SecretValue } from '@aztec-labs/foundation/config';
import { mainnet } from 'viem/chains';

import { type L1Builder, takesRefundIdentity } from './builder_settings.js';

/** A builder that this release knows, without the key that signs the requests of the node to it. */
export type DefaultL1Builder = Omit<L1Builder, 'authKey'>;

/**
 * The builders that get the proofs with exits, and the exits alone, if the operator does not list any, by L1 chain. The documentation of the
 * builder, whose pages are above each one, has to say all of this, or it cannot be here. It is only what they say: nobody
 * has tested it.
 * - The endpoint is for that chain, and takes `eth_sendBundle` without an account or a permission.
 * - A transaction in `droppingTxHashes` can be left out of a bundle, and is never included if it reverts.
 * - It takes requests signed as those to Flashbots, or says nothing against it.
 */
const KNOWN_BUILDERS: { chainId: number; builders: { id: string; url: string }[] }[] = [
  {
    chainId: mainnet.id,
    builders: [
      // https://docs.titanbuilder.xyz
      // https://docs.titanbuilder.xyz/api/eth_sendbundle
      { id: 'TITAN', url: 'https://rpc.titanbuilder.xyz' },
      // https://buildernet.org/docs/send-orderflow
      // https://buildernet.org/docs/api
      { id: 'BUILDERNET', url: 'https://rpc.buildernet.org' },
      // https://docs.quasar.win/api/eth_sendbundle
      // https://docs.quasar.win/authentication
      { id: 'QUASAR', url: 'https://rpc.quasar.win' },
      // https://bombora.build/docs/eth-sendBundle
      // https://bombora.build/docs/authentication
      { id: 'BOMBORA', url: 'https://rpc.bombora.build' },
      // https://docs.eurekalabs.xyz
      // https://docs.eurekalabs.xyz/order-flow/api/eth_sendbundle
      { id: 'EUREKA', url: 'https://rpc.eurekabuilder.xyz' },
    ],
  },
];

/**
 * Returns the builders for proofs with exits and for exits alone on an L1 chain if the operator does not list any, which is
 * empty if this release knows none for it. They can have nothing else.
 */
export function getDefaultL1Builders(l1ChainId: number): DefaultL1Builder[] {
  const known = KNOWN_BUILDERS.find(({ chainId }) => chainId === l1ChainId)?.builders ?? [];
  return known.map(({ id, url: value }) => {
    const url = new SecretValue(value);
    return {
      id,
      url,
      uses: ['joint', 'exit'],
      droppingTxHashes: true,
      blobs: false,
      refundIdentity: takesRefundIdentity(url),
    };
  });
}
