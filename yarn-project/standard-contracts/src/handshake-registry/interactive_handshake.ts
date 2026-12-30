import { DomainSeparator } from '@aztec-labs/constants';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { Schnorr, type SchnorrSignature } from '@aztec-labs/foundation/crypto/schnorr';
import { Fq, Fr } from '@aztec-labs/foundation/curves/bn254';
import type { GrumpkinScalar } from '@aztec-labs/foundation/curves/grumpkin';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { CompleteAddress } from '@aztec-labs/stdlib/contract';
import { type PublicKeys, derivePublicKeyFromSecretKey } from '@aztec-labs/stdlib/keys';

import { INTERACTIVE_HANDSHAKE_REQUEST_KIND } from './constants.js';

/**
 * The decoded payload of the registry's interactive-handshake signature request. Note it never carries the sender,
 * so the recipient authorizes the handshake without learning who initiated it.
 *
 * The recipient signs the handshake's shared secret, which the sender's and the recipient's wallets agree on. It must
 * be post-quantum, as every interactive handshake is treated as such: the wallets must either pick it at random and
 * share it over a post-quantum channel, or derive it from a post-quantum key exchange.
 */
export type InteractiveHandshakeRequest = {
  /** The handshake registry that issued the request. */
  registry: AztecAddress;
  /** The account whose authorization is being requested. */
  recipient: AztecAddress;
  chainId: Fr;
  version: Fr;
};

/** TypeScript counterpart of the registry contract's `InteractiveHandshakeMessage`. */
export type InteractiveHandshakeMessage = { expirationTimestamp: bigint; rawTag: Fr; salt: Fr; ciphertext: Fr[] };

/**
 * The recipient's signed authorization for an interactive handshake. Mirrors the registry contract's
 * `RecipientSignature` struct field for field.
 */
export type RecipientSignature = {
  /** The recipient's master public keys, bound in-circuit to the recipient's address via `partialAddress`. */
  publicKeys: PublicKeys;
  partialAddress: Fr;
  /** The x-coordinate of the recipient's master message-signing public key. */
  mspkX: Fr;
  /** Whether that key's y-coordinate is positive, so the circuit can reconstruct the point from `mspkX`. */
  mspkYIsPositive: boolean;
  /** The shared secret of the handshake, which the sender's and the recipient's wallets agreed on. */
  sharedSecret: Fr;
  /** The message from which the recipient discovers the handshake. */
  interactiveHandshakeMessage: InteractiveHandshakeMessage;
  /** The schnorr signature over the handshake message. */
  signature: SchnorrSignature;
};

/**
 * Parses and validates the registry's interactive-handshake signature request, as a `resolveCustomRequest` hook
 * receives it.
 *
 * It does not check which contract issued the request: the caller decides which contracts it signs handshakes for.
 *
 * @throws If the request kind is not {@link INTERACTIVE_HANDSHAKE_REQUEST_KIND} or the payload does not have the
 * expected shape.
 */
export function parseInteractiveHandshakeRequest(request: {
  contractAddress: AztecAddress;
  kind: Fr;
  payload: Fr[];
}): InteractiveHandshakeRequest {
  if (!request.kind.equals(INTERACTIVE_HANDSHAKE_REQUEST_KIND)) {
    throw new Error(`Not an interactive-handshake signature request: unexpected kind ${request.kind}`);
  }
  if (request.payload.length !== 3) {
    throw new Error(`Interactive-handshake signature request payload has ${request.payload.length} fields, expected 3`);
  }

  const [recipient, chainId, version] = request.payload;
  return { registry: request.contractAddress, recipient: new AztecAddress(recipient), chainId, version };
}

/**
 * Deserializes the fields of the registry contract's `InteractiveHandshakeMessage`, such as those its
 * `create_interactive_handshake_message` utility function returns.
 */
export function interactiveHandshakeMessageFromFields(fields: Fr[]): InteractiveHandshakeMessage {
  const [expirationTimestamp, rawTag, salt, ...ciphertext] = fields;
  return { expirationTimestamp: expirationTimestamp.toBigInt(), rawTag, salt, ciphertext };
}

/**
 * Produces the recipient's signed authorization for an interactive handshake with `sharedSecret`, signing with the
 * master message-signing secret key.
 */
export async function signInteractiveHandshake(
  request: InteractiveHandshakeRequest,
  sharedSecret: Fr,
  interactiveHandshakeMessage: InteractiveHandshakeMessage,
  completeAddress: CompleteAddress,
  masterMessageSigningSecretKey: GrumpkinScalar,
): Promise<RecipientSignature> {
  const mspk = await derivePublicKeyFromSecretKey(masterMessageSigningSecretKey);
  const [mspkX, mspkYIsPositive] = mspk.toXAndSign();

  const message = await computeInteractiveHandshakeSignatureMessage({
    chainId: request.chainId,
    version: request.version,
    registry: request.registry,
    sharedSecret,
    interactiveHandshakeMessage,
  });
  const signature = await new Schnorr().constructSignature(message, masterMessageSigningSecretKey);

  return {
    publicKeys: completeAddress.publicKeys,
    partialAddress: completeAddress.partialAddress,
    mspkX,
    mspkYIsPositive,
    sharedSecret,
    interactiveHandshakeMessage,
    signature,
  };
}

/** Serializes a {@link RecipientSignature} to the field layout the registry's in-circuit deserialization expects. */
export function recipientSignatureToFields(recipientSignature: RecipientSignature): Fr[] {
  const s = Fq.fromBuffer(recipientSignature.signature.s);
  const e = Fq.fromBuffer(recipientSignature.signature.e);
  return [
    ...recipientSignature.publicKeys.toFields(),
    recipientSignature.partialAddress,
    recipientSignature.mspkX,
    new Fr(recipientSignature.mspkYIsPositive),
    recipientSignature.sharedSecret,
    ...interactiveHandshakeMessageToFields(recipientSignature.interactiveHandshakeMessage),
    s.lo,
    s.hi,
    e.lo,
    e.hi,
  ];
}

/**
 * The message an interactive-handshake authorization signs: the chain context, the handshake's shared secret and the
 * interactive handshake message under `DomainSeparator.INTERACTIVE_HANDSHAKE_SIGNATURE`, exactly as the registry
 * recomputes it in-circuit.
 */
function computeInteractiveHandshakeSignatureMessage(args: {
  chainId: Fr;
  version: Fr;
  registry: AztecAddress;
  sharedSecret: Fr;
  interactiveHandshakeMessage: InteractiveHandshakeMessage;
}): Promise<Fr> {
  return poseidon2HashWithSeparator(
    [
      args.chainId,
      args.version,
      args.registry,
      args.sharedSecret,
      ...interactiveHandshakeMessageToFields(args.interactiveHandshakeMessage),
    ],
    DomainSeparator.INTERACTIVE_HANDSHAKE_SIGNATURE,
  );
}

function interactiveHandshakeMessageToFields({
  expirationTimestamp,
  rawTag,
  salt,
  ciphertext,
}: InteractiveHandshakeMessage): Fr[] {
  return [new Fr(expirationTimestamp), rawTag, salt, ...ciphertext];
}
