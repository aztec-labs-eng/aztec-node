import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Buffer } from 'buffer';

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
