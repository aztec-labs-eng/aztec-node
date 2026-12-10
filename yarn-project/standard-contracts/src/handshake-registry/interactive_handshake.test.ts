import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { INTERACTIVE_HANDSHAKE_REQUEST_KIND } from './constants.js';
import { parseInteractiveHandshakeRequest } from './interactive_handshake.js';

describe('parseInteractiveHandshakeRequest', () => {
  let registry: AztecAddress;
  let recipient: AztecAddress;
  const chainId = new Fr(31337);
  const version = new Fr(1);

  beforeEach(async () => {
    registry = await AztecAddress.random();
    recipient = await AztecAddress.random();
  });

  it('parses the recipient and the chain context, with the issuing contract as the registry', () => {
    expect(
      parseInteractiveHandshakeRequest({
        contractAddress: registry,
        kind: INTERACTIVE_HANDSHAKE_REQUEST_KIND,
        payload: [recipient.toField(), chainId, version],
      }),
    ).toEqual({ registry, recipient, chainId, version });
  });

  it('rejects a request of another kind', () => {
    expect(() =>
      parseInteractiveHandshakeRequest({
        contractAddress: registry,
        kind: INTERACTIVE_HANDSHAKE_REQUEST_KIND.add(Fr.ONE),
        payload: [recipient.toField(), chainId, version],
      }),
    ).toThrow(/Not an interactive-handshake signature request/);
  });

  it.each([
    ['fewer', 2],
    ['more', 4],
  ])('rejects a payload with %s than 3 fields', (_, length) => {
    expect(() =>
      parseInteractiveHandshakeRequest({
        contractAddress: registry,
        kind: INTERACTIVE_HANDSHAKE_REQUEST_KIND,
        payload: [recipient.toField(), chainId, version, Fr.ZERO].slice(0, length),
      }),
    ).toThrow(`payload has ${length} fields, expected 3`);
  });
});
