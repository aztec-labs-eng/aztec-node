import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { RELAY_FACTORY_CODE_HASH, type RelayManifest } from '@aztec-labs/relay-lib';

import { isSameHex } from './bindings.js';
import { RelayDeploymentError } from './errors.js';

/** The contracts that this software deploys, and with which it compares the ones of a deployment. */
export type RelayRelease = {
  /** Aztec release, such as `6.3.0`. */
  release: string;
  /** Class of the ledger, which depends on its bytecode. */
  ledgerClassId: Fr;
};

/** Checks that a manifest is for the contracts that this software deploys. */
export function assertManifestOfRelease(manifest: RelayManifest, { release, ledgerClassId }: RelayRelease): void {
  if (manifest.release !== release) {
    throw new RelayDeploymentError(
      'wrong_manifest',
      `The manifest is for release ${manifest.release}, but this is release ${release}. Use the release of the manifest.`,
    );
  }
  if (!isSameHex(manifest.factoryCodeHash, RELAY_FACTORY_CODE_HASH)) {
    throw new RelayDeploymentError(
      'wrong_manifest',
      `The manifest is for a factory whose code has hash ${manifest.factoryCodeHash}, but the one of this software has ` +
        `${RELAY_FACTORY_CODE_HASH}. Use the same build of the L1 contracts that made the manifest.`,
    );
  }
  const classId = manifest.ledgerInstance.originalContractClassId;
  if (!classId.equals(ledgerClassId)) {
    throw new RelayDeploymentError(
      'wrong_manifest',
      `The ledger of the manifest has class ${classId}, but the one of this software is ${ledgerClassId}. Use the same ` +
        `build of the ledger that made the manifest.`,
    );
  }
}
