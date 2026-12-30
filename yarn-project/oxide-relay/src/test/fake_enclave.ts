import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Secp256k1Signer, publicKeyFromPrivateKey } from '@aztec-labs/foundation/crypto/secp256k1-signer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { Aes128Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from '@hpke/core';
import { Buffer } from 'buffer';

import { frame, unframe } from '../framing.js';
import { computeEnclaveAddress, computeFinalDigest, computeWithdrawalId } from '../hash.js';
import type { EnclaveKeys } from '../types.js';
import type { EnclaveFixture } from './fixtures.js';

const EPHEMERAL_KEY_BYTES = 65;
const suite = new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes128Gcm(),
});

/** The JSON of a request to finalize a withdrawal, with the values that this enclave uses. */
export type FinalizationRequest = {
  method: string;
  params: { archiveRoot: string; messageHash: string; hints: { txEffectsHints: { txEffect: { txHash: string } } } };
  link: { l1Portal: string; l2Token: string; teeRegistry: string };
};

/** Answers with the protocol of an enclave of Oxide, and signs any withdrawal without checking it. */
export class FakeEnclave {
  private constructor(
    private readonly signer: Secp256k1Signer,
    private readonly encryptionKey: CryptoKey,
    public readonly keys: EnclaveKeys,
  ) {}

  /** Creates the enclave of the fixtures, or another one with new keys. */
  public static async create(fixture?: Pick<EnclaveFixture, 'signingKey' | 'encryptionKey'>): Promise<FakeEnclave> {
    const algorithm = { name: 'ECDH', namedCurve: 'P-256' };
    const signingKey = fixture ? Buffer32.fromString(fixture.signingKey) : Buffer32.random();
    const encryptionKey = fixture
      ? await crypto.subtle.importKey('jwk', fixture.encryptionKey, algorithm, true, ['deriveBits'])
      : (await crypto.subtle.generateKey(algorithm, true, ['deriveBits'])).privateKey;
    const { x = '', y = '' } = await crypto.subtle.exportKey('jwk', encryptionKey);
    const publicKey = publicKeyFromPrivateKey(signingKey.buffer);
    const keys = {
      publicKeyX: Buffer32.fromBuffer(Buffer.from(publicKey.subarray(1, 33))),
      publicKeyY: Buffer32.fromBuffer(Buffer.from(publicKey.subarray(33))),
      encPubKeyX: Buffer32.fromBuffer(Buffer.from(x, 'base64url')),
      encPubKeyY: Buffer32.fromBuffer(Buffer.from(y, 'base64url')),
    };
    return new FakeEnclave(new Secp256k1Signer(signingKey), encryptionKey, keys);
  }

  public get address(): EthAddress {
    return computeEnclaveAddress({ x: this.keys.publicKeyX, y: this.keys.publicKeyY });
  }

  /**
   * Returns the response to the body of an HTTP request.
   * @param respond - Returns the JSON of the response to a finalization. By default it is the signature.
   */
  public async handle(
    body: Buffer,
    respond: (request: FinalizationRequest, json: string) => string = request => this.signFinalization(request),
  ): Promise<Buffer> {
    const { method, payload } = JSON.parse(unframe(body));
    if (method === 'getAttestation') {
      const userData = Object.fromEntries(Object.entries(this.keys).map(([name, key]) => [name, key.toString()]));
      return frame(jsonStringify({ ok: true, result: { attestation: '', userData } }));
    }
    const { json, seal } = await this.open(Buffer.from(payload, 'base64'));
    const ciphertext = await seal(respond(JSON.parse(json), json));
    return frame(jsonStringify({ ok: true, ciphertext: ciphertext.toString('base64') }));
  }

  /** Signs what the portal needs, for any request. */
  public signFinalization({ params, link }: FinalizationRequest): string {
    const { archiveRoot, messageHash, hints } = params;
    const message = Fr.fromHexString(messageHash);
    const withdrawalId = computeWithdrawalId(TxHash.fromString(hints.txEffectsHints.txEffect.txHash), message);
    const domain = { teeRegistry: EthAddress.fromString(link.teeRegistry) };
    const finalDigest = computeFinalDigest(domain, Fr.fromHexString(archiveRoot), withdrawalId, message);
    const signature = this.signer.sign(finalDigest);
    return jsonStringify({ ok: true, result: { withdrawalId, finalDigest, signature } });
  }

  private async open(payload: Buffer) {
    const context = await suite.createRecipientContext({
      recipientKey: this.encryptionKey,
      enc: toArrayBuffer(payload.subarray(0, EPHEMERAL_KEY_BYTES)),
    });
    const aad = toArrayBuffer(Buffer.from('oxide-tee/v1/req'));
    const json = Buffer.from(await context.open(toArrayBuffer(payload.subarray(EPHEMERAL_KEY_BYTES)), aad)).toString();
    const key = await context.export(toArrayBuffer(Buffer.from('oxide-tee/v1/response')), 16);
    const seal = async (response: string) =>
      Buffer.from(
        await suite.aead
          .createEncryptionContext(key)
          .seal(
            new ArrayBuffer(12),
            toArrayBuffer(Buffer.from(response)),
            toArrayBuffer(Buffer.from('oxide-tee/v1/resp')),
          ),
      );
    return { json, seal };
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}
