import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { hexToBuffer } from '@aztec-labs/foundation/string';

import { buildAttestationRequest, decodeAttestationResponse, sealWithdrawalFinalization } from './enclave.js';
import { computeEnclaveAddress } from './hash.js';
import { FakeEnclave, FixtureChain, getFixtureDomain, getFixtureWithdrawal, readOxideFixtures } from './test/index.js';
import { buildWithdrawalFinalizationInput, verifyWithdrawalFinalization, verifyWithdrawalInTx } from './withdrawal.js';

const fixtures = readOxideFixtures();
const domain = getFixtureDomain(fixtures);

describe('interoperability with the code of Oxide', () => {
  let enclave: FakeEnclave;

  beforeAll(async () => {
    enclave = await FakeEnclave.create(fixtures.enclave);
  });

  it('asks for an attestation and reads its keys', () => {
    expect(buildAttestationRequest().body).toEqual(hexToBuffer(fixtures.enclave.attestationRequest));
    const keys = decodeAttestationResponse(hexToBuffer(fixtures.enclave.attestationResponse));
    expect(keys).toEqual(enclave.keys);
    const address = computeEnclaveAddress({ x: keys.publicKeyX, y: keys.publicKeyY });
    expect(address).toEqual(EthAddress.fromString(fixtures.enclave.address));
  });

  describe.each(fixtures.withdrawals)('withdrawal $name', fixture => {
    const { expected } = fixture;
    const archiveRoot = Fr.fromHexString(fixture.archive.root);

    const verify = async () => {
      const withdrawal = getFixtureWithdrawal(fixture);
      const effect = await new FixtureChain(fixture).getTxEffect(withdrawal.txHash);
      return verifyWithdrawalInTx(domain, withdrawal, effect!);
    };

    it.each([
      ['the tree of the block', false],
      ['a later tree', true],
    ])('makes the same request with %s', async (_name, hasPruned) => {
      const withdrawal = await verify();
      expect(withdrawal.messageHash.toString()).toEqual(fixture.messageHash);
      const input = await buildWithdrawalFinalizationInput(
        new FixtureChain(fixture, hasPruned),
        withdrawal,
        archiveRoot,
      );

      const sealed = await sealWithdrawalFinalization(enclave, domain, input);
      let request: string | undefined;
      const response = await enclave.handle(sealed.body, (_request, json) => {
        request = json;
        return expected.response;
      });
      expect(request).toEqual(expected.request);

      const output = await sealed.openResponse(response);
      const { result } = JSON.parse(expected.response);
      expect(JSON.parse(JSON.stringify(output))).toEqual(result);
      expect(() => verifyWithdrawalFinalization(withdrawal, archiveRoot, enclave.address, output)).not.toThrow();
    });

    // The key of the response comes from the request, and its nonce is fixed, so there is only one valid ciphertext.
    it('is sealed in the same way', async () => {
      let request: string | undefined;
      const response = await enclave.handle(hexToBuffer(expected.sealedRequest), (_request, json) => {
        request = json;
        return expected.response;
      });
      expect(request).toEqual(expected.request);
      expect(response).toEqual(hexToBuffer(expected.sealedResponse));
    });

    it('has the signature that the fake enclave makes', () => {
      const response = enclave.signFinalization(JSON.parse(expected.request));
      expect(JSON.parse(response)).toEqual(JSON.parse(expected.response));
    });
  });
});
