import { DomainSeparator } from '@aztec-labs/constants';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type GrumpkinScalar, Point } from '@aztec-labs/foundation/curves/grumpkin';
import { STANDARD_HANDSHAKE_REGISTRY_ADDRESS } from '@aztec-labs/standard-contracts/handshake-registry/constants';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeLogTag } from '@aztec-labs/stdlib/hash';
import {
  MessagingSecret,
  OnchainDeliveryMode,
  SiloedTag,
  Tag,
  computeMessagingSecretFromPoint,
  deriveEcdhSharedSecretPoint,
  protectFromForgery,
} from '@aztec-labs/stdlib/logs';
import { Buffer } from 'buffer';

import type { FactStore } from '../storage/fact_store/fact_store.js';
import { FactCollectionKey } from '../storage/fact_store/fact_store_keys.js';
import type { ChangeSetId } from '../storage/staged_write_coordinator.js';

// The standard HandshakeRegistry stores each account's discovered handshakes as facts. These mirror
// `DISCOVERED_HANDSHAKES_TYPE_ID` and `DISCOVERED_HANDSHAKES_COLLECTION_ID` in its `sync/discovered_handshakes.nr`.
const DISCOVERED_HANDSHAKES_TYPE_ID = sha256ToField([Buffer.from('HANDSHAKE_REGISTRY::DISCOVERED_HANDSHAKES')]);
const DISCOVERED_HANDSHAKES_COLLECTION_ID = Fr.ZERO;

/**
 * The shared secret points of the handshakes that the standard HandshakeRegistry discovered for `recipient`, read from
 * its facts without running the registry. Mirrors `get_handshake_secrets` in aztec-nr, which derives the same points
 * from the registry's `get_handshakes`.
 *
 * @param addressSecret - The recipient's address secret.
 */
export async function getDiscoveredHandshakeSecretPoints(
  factStore: FactStore,
  recipient: AztecAddress,
  addressSecret: GrumpkinScalar,
  changeSetId: ChangeSetId,
): Promise<Point[]> {
  const collection = await factStore.getFactCollection(
    new FactCollectionKey(
      STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
      { type: 'account', account: recipient },
      DISCOVERED_HANDSHAKES_TYPE_ID,
      DISCOVERED_HANDSHAKES_COLLECTION_ID,
    ),
    changeSetId,
  );
  if (!collection) {
    return [];
  }

  const recipientPoint = await recipient.toAddressPoint();
  return Promise.all(
    collection.facts.map(async ({ payload }) => {
      // A fact's payload is a serialized `DiscoveredHandshake`: the ephemeral public key's coordinates.
      const ephPk = new Point(payload[0], payload[1]);
      const protectedEphPk = await protectFromForgery(ephPk, ephPk, recipientPoint);
      return deriveEcdhSharedSecretPoint(addressSecret, protectedEphPk);
    }),
  );
}

/** The messaging secrets of handshake secret points in `contract`, one per delivery mode, as aztec-nr scans them. */
export async function getHandshakeMessagingSecrets(
  points: Point[],
  contract: AztecAddress,
): Promise<MessagingSecret[]> {
  const secrets = await Promise.all(points.map(point => computeMessagingSecretFromPoint(point, contract)));
  return secrets.flatMap(secret => [
    new MessagingSecret(secret, contract, OnchainDeliveryMode.UNCONSTRAINED),
    new MessagingSecret(secret, contract, OnchainDeliveryMode.CONSTRAINED),
  ]);
}

/** The siloed tag of the logs from which the standard HandshakeRegistry discovers `recipient`'s new handshakes. */
export async function getNonInteractiveHandshakeLogTag(recipient: AztecAddress): Promise<SiloedTag> {
  const tag = await computeLogTag(recipient.toField(), DomainSeparator.NON_INTERACTIVE_HANDSHAKE_LOG_TAG);
  return SiloedTag.computeFromTagAndApp(new Tag(tag), STANDARD_HANDSHAKE_REGISTRY_ADDRESS);
}
