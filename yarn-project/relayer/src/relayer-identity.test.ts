import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { RelayerConfigError } from './errors.js';
import { computeRelayerId, resolveRelayerId } from './relayer-identity.js';

describe('relayer identity', () => {
  const node = { l1ChainId: 1, rollupAddress: EthAddress.random() };
  const relayer = {
    vault: EthAddress.random(),
    payee: EthAddress.random(),
    proverIds: [EthAddress.random(), EthAddress.random()],
  };

  it('is the same for the nodes of an operator, whatever the order of its provers', () => {
    const id = computeRelayerId(node, relayer);
    expect(computeRelayerId({ ...node }, { ...relayer, proverIds: relayer.proverIds.toReversed() })).toEqual(id);
    expect(resolveRelayerId(id)).toEqual(id);
  });

  it('is another one for another network, vault, payee or prover', () => {
    const ids = [
      computeRelayerId(node, relayer),
      computeRelayerId({ ...node, l1ChainId: 2 }, relayer),
      computeRelayerId({ ...node, rollupAddress: EthAddress.random() }, relayer),
      computeRelayerId(node, { ...relayer, vault: EthAddress.random() }),
      computeRelayerId(node, { ...relayer, payee: EthAddress.random() }),
      computeRelayerId(node, { ...relayer, proverIds: relayer.proverIds.slice(1) }),
    ];
    expect(new Set(ids).size).toEqual(ids.length);
  });

  it.each(['', ' ', 'my relayer', '-a', 'a"b', 'a\nb', 'a'.repeat(65)])('cannot be %j', id => {
    expect(() => resolveRelayerId(id)).toThrow(RelayerConfigError);
  });
});
