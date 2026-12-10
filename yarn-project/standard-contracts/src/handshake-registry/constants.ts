// Lightweight metadata leaf export for browser bundles: importing from
// `@aztec-labs/standard-contracts/handshake-registry/constants` avoids dragging in the
// `HandshakeRegistry.json` static import.
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';

import { StandardContractAddress, StandardContractClassId, StandardContractSalt } from '../standard_contract_data.js';

export const STANDARD_HANDSHAKE_REGISTRY_ADDRESS: AztecAddress = StandardContractAddress.HandshakeRegistry;
export const STANDARD_HANDSHAKE_REGISTRY_CLASS_ID = StandardContractClassId.HandshakeRegistry;
export const STANDARD_HANDSHAKE_REGISTRY_SALT = StandardContractSalt.HandshakeRegistry;

/**
 * Request kind under which the HandshakeRegistry asks for a recipient's interactive-handshake signature through the
 * `resolveCustomRequest` hook. Mirrors `INTERACTIVE_HANDSHAKE_REQUEST_KIND` in Aztec.nr's
 * `messages::delivery::handshake`, which the registry contract uses.
 */
// TODO: remove this mirrored constant and read the value from the HandshakeRegistry artifact once contract globals can
// be `#[abi]`-exported, by having the registry export the Aztec.nr constant as an `#[abi]` global. Fixed upstream but
// not yet released: https://github.com/noir-lang/noir/pull/12714 and https://github.com/noir-lang/noir/issues/12620.
export const INTERACTIVE_HANDSHAKE_REQUEST_KIND: Fr = sha256ToField([
  Buffer.from('HANDSHAKE_REGISTRY::INTERACTIVE_HANDSHAKE_REQUEST'),
]);
