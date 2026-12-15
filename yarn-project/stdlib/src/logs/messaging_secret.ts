import { poseidon2Hash, poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { type Fq, Fr } from '@aztec-labs/foundation/curves/bn254';
import type { Point } from '@aztec-labs/foundation/curves/grumpkin';
import { z } from 'zod';

import { AztecAddress } from '../aztec-address/index.js';
import type { CompleteAddress } from '../contract/complete_address.js';
import { computeAppTaggingSecretKey } from '../keys/derivation.js';
import { OnchainDeliveryMode } from './onchain_delivery_mode.js';
import {
  computeAddressDerivedSharedSecretPoint,
  computeAppSiloedSharedSecretFromPoint,
} from './shared_secret_derivation.js';

const OnchainDeliveryModeSchema = z.union([
  z.literal(OnchainDeliveryMode.UNCONSTRAINED),
  z.literal(OnchainDeliveryMode.CONSTRAINED),
]);

/** Domain separator for messaging secrets. Mirrors the separator of the same name in aztec-nr. */
const DOM_SEP__MESSAGING_SECRET = 569875836;

/** Domain separator for recipient tsk pre messaging secrets. Mirrors the separator of the same name in aztec-nr. */
const DOM_SEP__RECIPIENT_TSK_PRE_MESSAGING_SECRET = 808584139;

/** Domain separator for hybrid pre messaging secrets. Mirrors the separator of the same name in aztec-nr. */
const DOM_SEP__HYBRID_PRE_MESSAGING_SECRET = 4017572592;

/**
 * A kind of messaging secret, one for each derivation of pre messaging secrets. Mirrors `MessagingSecretKind` in
 * aztec-nr.
 */
export enum MessagingSecretKind {
  /** Derived from the recipient's tagging secret key. */
  RECIPIENT_TSK = 1,
  /** Derived from the sender's and the recipient's addresses. */
  ADDRESS_DERIVED = 2,
  /** Derived from an arbitrary secret registered for the recipient. */
  ARBITRARY_SECRET = 3,
  /** A handshake the recipient registered in their wallet by hand, which only has legacy streams. */
  WALLET_REGISTERED_HANDSHAKE = 4,
  /** Derived from a handshake of the handshake registry. */
  HANDSHAKE = 5,
  /** Derived from a hybrid shared secret. */
  HYBRID = 6,
}

/**
 * Computes the messaging secret of a pre messaging secret of `kind`. Mirrors `compute_messaging_secret` in aztec-nr.
 */
export function computeMessagingSecret(kind: MessagingSecretKind, preMessagingSecret: Fr): Promise<Fr> {
  return poseidon2HashWithSeparator([new Fr(kind), preMessagingSecret], DOM_SEP__MESSAGING_SECRET);
}

/**
 * Computes the recipient-tsk pre messaging secret: the recipient's tagging key siloed to `app`, hashed with
 * `recipient`. Mirrors `compute_recipient_tsk_pre_messaging_secret` in aztec-nr.
 */
export async function computeRecipientTskPreMessagingSecret(
  recipientTsk: Fq,
  app: AztecAddress,
  recipient: AztecAddress,
): Promise<Fr> {
  const tskApp = await computeAppTaggingSecretKey(recipientTsk, app);
  return poseidon2HashWithSeparator([tskApp, recipient], DOM_SEP__RECIPIENT_TSK_PRE_MESSAGING_SECRET);
}

/**
 * Computes the arbitrary-secret pre messaging secret of `sharedSecretPoint`: the point siloed to `app`, hashed with
 * `recipient`.
 *
 * Hashing in the recipient gives the two directions between a pair of accounts separate secrets.
 */
export async function computeArbitrarySecretPreMessagingSecret(
  sharedSecretPoint: Point,
  app: AztecAddress,
  recipient: AztecAddress,
): Promise<Fr> {
  return poseidon2Hash([await computeAppSiloedSharedSecretFromPoint(sharedSecretPoint, app), recipient]);
}

/**
 * Computes the address-derived pre messaging secret that two addresses share through ECDH. It is derived like
 * {@link computeArbitrarySecretPreMessagingSecret}, from the ECDH shared secret point of the two addresses.
 *
 * Each party derives the same secret using its own keys as the local side of the exchange.
 *
 * @returns The pre messaging secret, or undefined if `externalAddress` is not a valid address.
 */
export async function computeAddressDerivedPreMessagingSecret({
  localAddress,
  localIvsk,
  externalAddress,
  app,
  recipient,
}: {
  /** The party whose keys are used for the exchange. */
  localAddress: CompleteAddress;
  /** The master incoming viewing secret key of `localAddress`. */
  localIvsk: Fq;
  /** The other party of the exchange. */
  externalAddress: AztecAddress;
  /** Contract address to silo the secret to. */
  app: AztecAddress;
  /** Recipient of the log, which is one of the two parties. */
  recipient: AztecAddress;
}): Promise<Fr | undefined> {
  const sharedSecretPoint = await computeAddressDerivedSharedSecretPoint(localAddress, localIvsk, externalAddress);
  return sharedSecretPoint && computeArbitrarySecretPreMessagingSecret(sharedSecretPoint, app, recipient);
}

/**
 * Computes the hybrid pre messaging secret of a hybrid shared secret by siloing it to `app`. Mirrors
 * `compute_hybrid_pre_messaging_secret` in aztec-nr.
 */
export function computeHybridPreMessagingSecret(hybridSharedSecret: Fr, app: AztecAddress): Promise<Fr> {
  return poseidon2HashWithSeparator([hybridSharedSecret, app], DOM_SEP__HYBRID_PRE_MESSAGING_SECRET);
}

/**
 * Messaging secret used for log tagging, together with the app and the delivery mode whose tag stream it derives.
 *
 * Each kind PXE derives itself has a constructor computing its messaging secret: {@link computeAddressDerived},
 * {@link computeFromRecipientTsk} and {@link computeFromArbitrarySecret}. Secrets that arrive already derived, such as
 * those supplied by a contract, and the secrets of legacy streams, are wrapped with the class constructor.
 *
 * Every derivation siloes its pre messaging secret to `app`, as the requirements in aztec-nr's
 * `messaging_secret_derivation` module ask.
 */
export class MessagingSecret {
  constructor(
    public readonly secret: Fr,
    public readonly app: AztecAddress,
    public readonly deliveryMode: OnchainDeliveryMode,
  ) {}

  /** Derives the messaging secret of an arbitrary shared secret point, which only supports unconstrained delivery. */
  static async computeFromArbitrarySecret(
    sharedSecretPoint: Point,
    app: AztecAddress,
    recipient: AztecAddress,
  ): Promise<MessagingSecret> {
    const preMessagingSecret = await computeArbitrarySecretPreMessagingSecret(sharedSecretPoint, app, recipient);
    return new MessagingSecret(
      await computeMessagingSecret(MessagingSecretKind.ARBITRARY_SECRET, preMessagingSecret),
      app,
      OnchainDeliveryMode.UNCONSTRAINED,
    );
  }

  /**
   * Derives the messaging secret two addresses share through ECDH, which only supports unconstrained delivery (see
   * {@link computeAddressDerivedPreMessagingSecret}).
   *
   * @returns The secret, or undefined if `externalAddress` is not a valid address.
   */
  static async computeAddressDerived(
    args: Parameters<typeof computeAddressDerivedPreMessagingSecret>[0],
  ): Promise<MessagingSecret | undefined> {
    const preMessagingSecret = await computeAddressDerivedPreMessagingSecret(args);
    if (!preMessagingSecret) {
      return undefined;
    }
    return new MessagingSecret(
      await computeMessagingSecret(MessagingSecretKind.ADDRESS_DERIVED, preMessagingSecret),
      args.app,
      OnchainDeliveryMode.UNCONSTRAINED,
    );
  }

  /**
   * Derives the secret of a handshake registered in the recipient's wallet by hand: its shared secret point siloed to
   * `app`, under the given delivery mode. It is the messaging secret of the handshake's legacy streams, the only
   * streams these handshakes have.
   *
   * @deprecated Wallet registered handshakes, the deprecated `handshake` kind of `MessagingSecretSource`, only have
   * legacy streams, which only contracts compiled against Aztec.nr prior to 6.2 use.
   */
  static async computeFromHandshakeSecret(
    sharedSecretPoint: Point,
    app: AztecAddress,
    deliveryMode: OnchainDeliveryMode,
  ): Promise<MessagingSecret> {
    return new MessagingSecret(await computeAppSiloedSharedSecretFromPoint(sharedSecretPoint, app), app, deliveryMode);
  }

  /** Derives the messaging secret of the recipient's tagging secret key, under the given delivery mode. */
  static async computeFromRecipientTsk(
    recipientTsk: Fq,
    app: AztecAddress,
    recipient: AztecAddress,
    deliveryMode: OnchainDeliveryMode,
  ): Promise<MessagingSecret> {
    const preMessagingSecret = await computeRecipientTskPreMessagingSecret(recipientTsk, app, recipient);
    return new MessagingSecret(
      await computeMessagingSecret(MessagingSecretKind.RECIPIENT_TSK, preMessagingSecret),
      app,
      deliveryMode,
    );
  }

  toString(): string {
    return `${this.deliveryMode}:${this.secret.toString()}:${this.app.toString()}`;
  }

  static fromString(str: string): MessagingSecret {
    const parts = str.split(':');
    if (parts.length !== 3) {
      throw new Error(`Invalid MessagingSecret string: ${str}`);
    }
    const [deliveryModeStr, secretStr, appStr] = parts;
    return new MessagingSecret(
      Fr.fromString(secretStr),
      AztecAddress.fromStringUnsafe(appStr),
      onchainDeliveryModeFromString(deliveryModeStr),
    );
  }
}

/** @deprecated Use {@link MessagingSecret}. */
export const AppTaggingSecret = MessagingSecret;
/** @deprecated Use {@link MessagingSecret}. */
export type AppTaggingSecret = MessagingSecret;

/**
 * Parses a stored `MessagingSecret` string key.
 */
export function messagingSecretFromString(str: string): MessagingSecret {
  return MessagingSecret.fromString(str);
}

/** @deprecated Use {@link messagingSecretFromString}. */
export const appTaggingSecretFromString = messagingSecretFromString;

export const MessagingSecretSchema = z
  .object({
    deliveryMode: OnchainDeliveryModeSchema,
    secret: Fr.schema,
    app: AztecAddress.schema,
  })
  .transform(({ deliveryMode, secret, app }) => new MessagingSecret(secret, app, deliveryMode));

/** @deprecated Use {@link MessagingSecretSchema}. */
export const AppTaggingSecretSchema = MessagingSecretSchema;

function onchainDeliveryModeFromString(deliveryMode: string): OnchainDeliveryMode {
  switch (deliveryMode) {
    case OnchainDeliveryMode.CONSTRAINED:
      return OnchainDeliveryMode.CONSTRAINED;
    case OnchainDeliveryMode.UNCONSTRAINED:
      return OnchainDeliveryMode.UNCONSTRAINED;
    default:
      throw new Error(`Invalid MessagingSecret delivery mode: ${deliveryMode}`);
  }
}
