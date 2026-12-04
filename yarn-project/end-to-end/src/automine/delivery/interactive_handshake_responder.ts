import { AztecAddress, type CompleteAddress } from '@aztec-labs/aztec.js/addresses';
import { DomainSeparator } from '@aztec-labs/constants';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { Schnorr, type SchnorrSignature } from '@aztec-labs/foundation/crypto/schnorr';
import { Fq, Fr } from '@aztec-labs/foundation/curves/bn254';
import type { GrumpkinScalar } from '@aztec-labs/foundation/curves/grumpkin';
import { HandshakeRegistryContract } from '@aztec-labs/noir-contracts.js/HandshakeRegistry';
import type { CustomRequest } from '@aztec-labs/pxe/config';
import {
  INTERACTIVE_HANDSHAKE_REQUEST_KIND,
  STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
} from '@aztec-labs/standard-contracts/handshake-registry/constants';
import { type PublicKeys, derivePublicKeyFromSecretKey } from '@aztec-labs/stdlib/keys';

import type { TestWallet } from '../../test-wallet/test_wallet.js';

/**
 * The decoded payload of the registry's interactive-handshake signature request. Note it never carries the sender,
 * so the recipient authorizes the handshake without learning who initiated it.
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
export type InteractiveHandshakeMessage = { expirationTimestamp: bigint; rawTag: Fr; ciphertext: Fr[] };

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
 * Parses and validates the registry's interactive-handshake signature request.
 *
 * @throws If the request kind is not {@link INTERACTIVE_HANDSHAKE_REQUEST_KIND}, the issuing contract is not the
 * standard HandshakeRegistry, or the payload does not have the expected shape.
 */
export function parseInteractiveHandshakeRequest(request: CustomRequest): InteractiveHandshakeRequest {
  if (!request.kind.equals(INTERACTIVE_HANDSHAKE_REQUEST_KIND)) {
    throw new Error(`Not an interactive-handshake signature request: unexpected kind ${request.kind}`);
  }
  if (!request.contractAddress.equals(STANDARD_HANDSHAKE_REGISTRY_ADDRESS)) {
    throw new Error(
      `Interactive-handshake signature request issued by ${request.contractAddress}, expected the standard HandshakeRegistry at ${STANDARD_HANDSHAKE_REGISTRY_ADDRESS}`,
    );
  }
  if (request.payload.length !== 3) {
    throw new Error(`Interactive-handshake signature request payload has ${request.payload.length} fields, expected 3`);
  }

  const [recipient, chainId, version] = request.payload;
  return { registry: request.contractAddress, recipient: new AztecAddress(recipient), chainId, version };
}

/**
 * Creates the message from which the recipient discovers the interactive handshake with `sharedSecret`, reserving in
 * their PXE the tagging index of its log.
 */
export async function createInteractiveHandshakeMessage(
  { registry, recipient }: InteractiveHandshakeRequest,
  sharedSecret: Fr,
  recipientWallet: TestWallet,
): Promise<InteractiveHandshakeMessage> {
  const { index, expirationTimestamp } = await recipientWallet.reserveTaggingIndex({
    recipient,
    contractAddress: registry,
  });
  const { result: message } = await HandshakeRegistryContract.at(registry, recipientWallet)
    .methods.create_interactive_handshake_message(recipient, sharedSecret, index, expirationTimestamp)
    .simulate({ from: recipient });

  return {
    expirationTimestamp: BigInt(message.expiration_timestamp),
    rawTag: new Fr(message.raw_tag),
    ciphertext: message.ciphertext.map((field: bigint) => new Fr(field)),
  };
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
  ciphertext,
}: InteractiveHandshakeMessage): Fr[] {
  return [new Fr(expirationTimestamp), rawTag, ...ciphertext];
}
