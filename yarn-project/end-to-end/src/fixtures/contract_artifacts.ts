import type { OffchainMessage } from '@aztec-labs/aztec.js/contracts';
import type { Fr } from '@aztec-labs/aztec.js/fields';
import { LatestStandardContractAddress, StandardContractAddress } from '@aztec-labs/standard-contracts/data';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

/**
 * Whether the contracts under test were compiled with Aztec.nr 6.3 or later. Backwards compatibility testing, which
 * sets CONTRACT_ARTIFACTS_VERSION, also runs the tests against the artifacts of earlier releases.
 */
export const COMPILED_WITH_6_3_OR_LATER =
  !process.env.CONTRACT_ARTIFACTS_VERSION || isAtLeast(process.env.CONTRACT_ARTIFACTS_VERSION, 6, 3);

/** The version of the handshake registry that the contracts under test call. */
export const HANDSHAKE_REGISTRY_ADDRESS: AztecAddress = COMPILED_WITH_6_3_OR_LATER
  ? LatestStandardContractAddress.HandshakeRegistry
  : StandardContractAddress.HandshakeRegistry['6.0.0'];

/** The payload of an offchain message, as the field of `offchain_receive`'s argument that the contracts under test read. */
export function offchainMessagePayload({ payload }: Pick<OffchainMessage, 'payload'>): { payload: Fr[] } {
  // eslint-disable-next-line aztec-custom/no-unsafe-cast -- the contracts of earlier releases name the field `ciphertext`, which the types of the current artifacts lack
  return COMPILED_WITH_6_3_OR_LATER ? { payload } : ({ ciphertext: payload } as unknown as { payload: Fr[] });
}

/** The elements of a Noir `BoundedVec` that Aztec.js decoded. */
export function boundedVecToArray<T>({ storage, len }: { storage: T[]; len: bigint }): T[] {
  return storage.slice(0, Number(len));
}

function isAtLeast(version: string, minMajor: number, minMinor: number): boolean {
  const [major, minor] = version.split('.').map(Number);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}
