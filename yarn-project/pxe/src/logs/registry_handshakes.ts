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

/** A handshake that the standard HandshakeRegistry discovered for an account. */
export type DiscoveredHandshake = {
  ephPk: Point;
  /** The number of the block of the log the registry discovered the handshake from. */
  originBlockNumber: number | undefined;
};

/** The handshakes that the standard HandshakeRegistry discovered for `recipient`, read from its facts. */
export async function getDiscoveredHandshakes(
  factStore: FactStore,
  recipient: AztecAddress,
  changeSetId: ChangeSetId,
): Promise<DiscoveredHandshake[]> {
  const collection = await factStore.getFactCollection(
    new FactCollectionKey(
      STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
      { type: 'account', account: recipient },
      DISCOVERED_HANDSHAKES_TYPE_ID,
      DISCOVERED_HANDSHAKES_COLLECTION_ID,
    ),
    changeSetId,
  );
  // A fact's payload is a serialized `DiscoveredHandshake`: the ephemeral public key's coordinates.
  return (collection?.facts ?? []).map(({ payload, originBlock }) => ({
    ephPk: new Point(payload[0], payload[1]),
    originBlockNumber: originBlock?.blockNumber,
  }));
}

/**
 * The shared secret points of `recipient`'s handshakes. Mirrors `get_handshake_secrets` in aztec-nr, which derives the
 * same points from the registry's `get_handshakes`.
 *
 * @param addressSecret - The recipient's address secret.
 */
export async function getHandshakeSecretPoints(
  recipient: AztecAddress,
  addressSecret: GrumpkinScalar,
  handshakes: DiscoveredHandshake[],
): Promise<Point[]> {
  const recipientPoint = await recipient.toAddressPoint();
  return Promise.all(
    handshakes.map(async ({ ephPk }) => {
      const protectedEphPk = await protectFromForgery(ephPk, ephPk, recipientPoint);
      return deriveEcdhSharedSecretPoint(addressSecret, protectedEphPk);
    }),
  );
}

/**
 * Whether the registry has not yet discovered the handshake of one of a recipient's handshake logs: its
 * non-interactive handshake logs, and the messages that create its interactive handshakes. The registry records each
 * handshake it discovers with the block of its log, so a block with more handshake logs than discovered handshakes
 * holds an undiscovered one.
 *
 * @param handshakeLogBlocks - The block number of each handshake log.
 */
export function hasUndiscoveredHandshakes(handshakeLogBlocks: number[], handshakes: DiscoveredHandshake[]): boolean {
  const discoveredPerBlock = new Map<number | undefined, number>();
  for (const { originBlockNumber } of handshakes) {
    discoveredPerBlock.set(originBlockNumber, (discoveredPerBlock.get(originBlockNumber) ?? 0) + 1);
  }
  const logsPerBlock = new Map<number, number>();
  for (const block of handshakeLogBlocks) {
    logsPerBlock.set(block, (logsPerBlock.get(block) ?? 0) + 1);
  }
  return Array.from(logsPerBlock).some(([block, count]) => count > (discoveredPerBlock.get(block) ?? 0));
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
