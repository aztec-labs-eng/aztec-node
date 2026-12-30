import { getExpectedAddress } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient, ViemClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { SubmissionGuardAbi, SubmissionGuardBytecode } from '@aztec-labs/l1-contracts.js';
import type { RelayManifest } from '@aztec-labs/relay-lib';
import { getContract, zeroHash } from 'viem';

import { isSameHex } from './bindings.js';
import { RELEASE_CODE, findCodeMismatch } from './code.js';
import { DEFAULT_TIMEOUT_MS, type DeployRelayOptions } from './deploy.js';
import { RelayDeploymentError } from './errors.js';
import { computeProofForwarderAddress } from './forwarder-address.js';
import { assertVaultDeployed } from './forwarder.js';
import { deployThroughProxy } from './proxy.js';
import type { RelayRelease } from './release.js';

/** The contracts that a submission guard has to work with. */
export type SubmissionGuardBindings = {
  forwarder: EthAddress;
  rollup: EthAddress;
  vault: EthAddress;
  /** The first executor of the vault, with authority ID zero. */
  executor: EthAddress;
};

/**
 * Returns the address of the guard for the proofs that go through a forwarder. It comes from the bytecode of the guard
 * and the forwarder, through the deterministic deployment proxy, so anyone can deploy it, and only once.
 */
export function computeSubmissionGuardAddress(forwarder: EthAddress): EthAddress {
  return EthAddress.fromString(getGuardDeployment(forwarder).address);
}

function getGuardDeployment(forwarder: EthAddress) {
  return getExpectedAddress(SubmissionGuardAbi, SubmissionGuardBytecode, [forwarder.toString()], zeroHash);
}

/**
 * Deploys the contract that makes proofs depend on the executions that pay for them, unless it is there already. Any
 * account can do it, once the proof forwarder of the manifest is deployed.
 * @returns The manifest with the address of the guard.
 */
export async function deploySubmissionGuard(
  client: ExtendedViemWalletClient,
  manifest: RelayManifest,
  release: RelayRelease,
  { log, timeoutMs = DEFAULT_TIMEOUT_MS }: DeployRelayOptions = {},
): Promise<RelayManifest> {
  await assertVaultDeployed(client, manifest, release);
  const forwarder = computeProofForwarderAddress(manifest.vault);
  const code = await client.getCode({ address: forwarder.toString() });
  const mismatch = findCodeMismatch(code, RELEASE_CODE.forwarder);
  if (mismatch) {
    throw new RelayDeploymentError(
      'not_deployed',
      `The proof forwarder is not at ${forwarder}: ${mismatch}. Deploy it first.`,
    );
  }

  const { address, paddedSalt, calldata } = getGuardDeployment(forwarder);
  const submissionGuard = EthAddress.fromString(address);
  await deployThroughProxy(
    client,
    {
      name: 'submission guard',
      address: submissionGuard,
      salt: paddedSalt,
      initCode: calldata,
      deployedCode: RELEASE_CODE.submissionGuard,
    },
    { log, timeoutMs },
  );
  return { ...manifest, submissionGuard };
}

/**
 * Looks for the guard of a proof forwarder, and checks its code and what it was deployed for. A node has to do it before
 * it signs anything for the guard, since a transaction to an address without a contract succeeds without any effect.
 * @returns The address of the guard, or why it cannot be used. An error means that L1 could not be read.
 */
export async function findSubmissionGuard(
  client: ViemClient,
  expected: SubmissionGuardBindings,
): Promise<{ guard: EthAddress } | { problem: string }> {
  const guard = computeSubmissionGuardAddress(expected.forwarder);
  const mismatch = findCodeMismatch(await client.getCode({ address: guard.toString() }), RELEASE_CODE.submissionGuard);
  if (mismatch) {
    return { problem: `the submission guard is not at ${guard}: ${mismatch}` };
  }
  const mismatches = await findGuardMismatches(client, guard, expected);
  return mismatches.length > 0
    ? { problem: `the submission guard at ${guard} is not for this node: ${mismatches.join('; ')}` }
    : { guard };
}

/** Compares what a guard was deployed for with what it should be for, and describes each difference. */
export async function findGuardMismatches(
  client: ViemClient,
  guard: EthAddress,
  { forwarder, rollup, vault, executor }: SubmissionGuardBindings,
): Promise<string[]> {
  const { read } = getContract({ address: guard.toString(), abi: SubmissionGuardAbi, client });
  const values = {
    FORWARDER: [await read.FORWARDER(), forwarder],
    ROLLUP: [await read.ROLLUP(), rollup],
    VAULT: [await read.VAULT(), vault],
    EXECUTOR: [await read.EXECUTOR(), executor],
  } as const;
  return Object.entries(values)
    .filter(([_, [actual, expected]]) => !isSameHex(actual, expected.toString()))
    .map(([name, [actual, expected]]) => `${name} is ${actual} and not ${expected}`);
}
