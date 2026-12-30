import {
  OxideWithdrawalAdapterDeployedCode,
  RelayExecutorDeployedCode,
  RelayFactoryDeployedCode,
  RelayProofForwarderDeployedCode,
  RelayVaultDeployedCode,
  SubmissionGuardDeployedCode,
} from '@aztec-labs/l1-contracts.js';
import { Buffer } from 'buffer';
import type { Hex } from 'viem';

/** Code of a contract once it is deployed, with zeros in the place of its immutable values. */
export type DeployedCode = {
  code: Hex;
  /** Where each immutable value goes. */
  immutableReferences: readonly (readonly { start: number; length: number }[])[];
};

/** Code that this release deploys, by contract. */
export const RELEASE_CODE = {
  factory: RelayFactoryDeployedCode,
  vault: RelayVaultDeployedCode,
  executor: RelayExecutorDeployedCode,
  forwarder: RelayProofForwarderDeployedCode,
  submissionGuard: SubmissionGuardDeployedCode,
  oxideAdapter: OxideWithdrawalAdapterDeployedCode,
} satisfies Record<string, DeployedCode>;

/**
 * Compares the code of a contract with the one of this release, except for its immutable values. Those only have to be
 * the same everywhere, so that what the getters of the contract return is also what the rest of it uses.
 * @returns What is wrong, or undefined if nothing is.
 */
export function findCodeMismatch(
  actual: Hex | undefined,
  { code, immutableReferences }: DeployedCode,
): string | undefined {
  if (!actual || actual === '0x') {
    return 'there is no contract';
  }
  const actualBytes = Buffer.from(actual.slice(2), 'hex');
  const expectedBytes = Buffer.from(code.slice(2), 'hex');
  if (actualBytes.length !== expectedBytes.length) {
    return `its code has ${actualBytes.length} bytes instead of ${expectedBytes.length}`;
  }
  for (const references of immutableReferences) {
    const values = references.map(({ start, length }) => actualBytes.subarray(start, start + length));
    if (values.some(value => !value.equals(values[0]))) {
      return 'one of its immutable values is not the same in all of its code';
    }
  }
  for (const { start, length } of immutableReferences.flat()) {
    actualBytes.fill(0, start, start + length);
  }
  const difference = actualBytes.findIndex((byte, index) => byte !== expectedBytes[index]);
  return difference === -1 ? undefined : `its code is different at byte ${difference}`;
}

/** Returns whether deployed bytecode matches this release's `RelayExecutor`, which supports `executeAndSettle`. */
export function isAtomicExecutorCode(actual: Hex | undefined): boolean {
  return findCodeMismatch(actual, RELEASE_CODE.executor) === undefined;
}
