import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { Buffer } from 'buffer';

import {
  type SealedFinalization,
  TEE_ID_HEADER,
  buildAttestationRequest,
  decodeAttestationResponse,
  getStepAfterFailure,
  sealWithdrawalFinalization,
} from './enclave.js';
import { EnclaveRejected, EnclaveUnavailable, PortalError } from './errors.js';
import { frame } from './framing.js';
import { FakeEnclave, FixtureChain, getFixtureDomain, getFixtureWithdrawal, readOxideFixtures } from './test/index.js';
import type { WithdrawalFinalizationInput } from './types.js';
import { buildWithdrawalFinalizationInput, verifyWithdrawalInTx } from './withdrawal.js';

describe('enclave', () => {
  const fixtures = readOxideFixtures();
  const domain = getFixtureDomain(fixtures);
  const [fixture] = fixtures.withdrawals;
  let enclave: FakeEnclave;
  let input: WithdrawalFinalizationInput;
  let sealed: SealedFinalization;

  beforeAll(async () => {
    enclave = await FakeEnclave.create();
    const chain = new FixtureChain(fixture);
    const withdrawal = getFixtureWithdrawal(fixture);
    const effect = await chain.getTxEffect(withdrawal.txHash);
    const verified = await verifyWithdrawalInTx(domain, withdrawal, effect!);
    input = await buildWithdrawalFinalizationInput(chain, verified, Fr.fromHexString(fixture.archive.root));
  });

  beforeEach(async () => {
    sealed = await sealWithdrawalFinalization(enclave, domain, input);
  });

  it('says its keys without a name', async () => {
    const { body, headers } = buildAttestationRequest();
    expect(headers).not.toHaveProperty(TEE_ID_HEADER);
    expect(decodeAttestationResponse(await enclave.handle(body))).toEqual(enclave.keys);
  });

  it('gets a request with its name, which can be sent twice', async () => {
    expect(sealed.headers[TEE_ID_HEADER]).toEqual(enclave.address.toString());
    const output = await sealed.openResponse(await enclave.handle(sealed.body));
    expect(await sealed.openResponse(await enclave.handle(sealed.body))).toEqual(output);
  });

  it('gets nothing if its key is not on the curve, although a registry can have any', async () => {
    const keys = { ...enclave.keys, encPubKeyX: Buffer32.ZERO, encPubKeyY: Buffer32.ZERO };
    const { address } = enclave;
    await expect(sealWithdrawalFinalization({ address, keys }, domain, input)).rejects.toThrow(PortalError);
  });

  it('cannot read the request to another one', async () => {
    const other = await FakeEnclave.create();
    await expect(other.handle(sealed.body)).rejects.toThrow();
  });

  const valid = jsonStringify({ ok: true, result: {} });
  it.each([
    ['nothing', Buffer.alloc(0)],
    ['no length', Buffer.from(valid)],
    ['less than its length', frame(valid).subarray(0, -1)],
    ['more than its length', Buffer.concat([frame(valid), Buffer.from([0])])],
    ['two messages', Buffer.concat([frame(valid), frame(valid)])],
    ['no JSON', frame('hello')],
    ['other JSON', frame('[]')],
    ['another result', frame(valid)],
    ['an error', frame(jsonStringify({ ok: false, error: 'busy' }))],
    ['a ciphertext of something else', frame(jsonStringify({ ok: true, ciphertext: 'AAAA' }))],
    ['keys of another length', frame(jsonStringify({ ok: true, result: { userData: { publicKeyX: '0x01' } } }))],
  ])('is unavailable if the fleet returns %s', async (_name, response) => {
    expect(() => decodeAttestationResponse(response)).toThrow(EnclaveUnavailable);
    await expect(sealed.openResponse(response)).rejects.toThrow(EnclaveUnavailable);
  });

  it('is unavailable if the fleet returns the response to another request', async () => {
    const other = await sealWithdrawalFinalization(enclave, domain, input);
    const response = await enclave.handle(other.body);
    await expect(sealed.openResponse(response)).rejects.toThrow(EnclaveUnavailable);
  });

  it.each([
    ['an error', jsonStringify({ ok: false, error: 'no such withdrawal' }), 'no such withdrawal'],
    ['another result', valid, 'did not sign'],
    ['a ciphertext', jsonStringify({ ok: true, ciphertext: '' }), 'did not sign'],
    ['no JSON', 'hello', 'not valid'],
  ])('has rejected the request if it answers with %s', async (_name, response, message) => {
    const reply = await enclave.handle(sealed.body, () => response);
    const opened = sealed.openResponse(reply);
    await expect(opened).rejects.toThrow(EnclaveRejected);
    await expect(opened).rejects.toThrow(message);
  });

  it('does not let errors of any length through', async () => {
    const reply = await enclave.handle(sealed.body, () => jsonStringify({ ok: false, error: 'x'.repeat(100_000) }));
    await expect(sealed.openResponse(reply)).rejects.toThrow(/^.{1,1000}$/);
  });

  it.each([
    ['no-tee-routable', false, 'stop'],
    ['no-tee-routable', true, 'stop'],
    ['tee-unknown', false, 'repin'],
    ['tee-unreachable', false, 'resend'],
    ['tee-unreachable', true, 'repin'],
    [null, false, 'resend'],
    [null, true, 'repin'],
  ])('is asked again after the error %s, sent again: %s', (error, isResent, step) => {
    expect(getStepAfterFailure(error, isResent)).toEqual(step);
  });
});
