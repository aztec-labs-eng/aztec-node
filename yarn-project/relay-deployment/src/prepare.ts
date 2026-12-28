import type { ViemClient } from '@aztec-labs/ethereum/types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
  RELAY_FACTORY_CODE_HASH,
  type RelayFactoryKind,
  type RelayManifest,
  computeRelayContractAddresses,
  computeRelayFactoryAddress,
  parseRelayManifest,
  serializeRelayManifest,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type ContractInstancePreimage, computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { type RollupBindings, isWrongContractError, readRollupBindings } from './bindings.js';
import { RELEASE_CODE, findCodeMismatch } from './code.js';
import { RelayDeploymentError } from './errors.js';
import { type RollupProtocol, findProtocolMismatches, getDeploymentCount, readRegistry } from './network.js';
import type { RelayRelease } from './release.js';

/** What the relay contracts are deployed for. None of it can be changed later. */
export type RelayDeploymentTarget = {
  /** The factory that will deploy them. Only use the `production` one for deployments that others will use. */
  factoryKind: RelayFactoryKind;
  rollup: EthAddress;
  /** Fails if the rollup has another one. */
  rollupVersion?: number;
  /** The account or contract that can change the fees of the vault and add executors. */
  governance: EthAddress;
  /** Fails if the rollup is not the canonical one of this registry. */
  registry?: EthAddress;
  /** Fails if the rollup has another one. */
  protocol?: RollupProtocol;
};

/**
 * Computes the addresses of all the relay contracts, and what is needed to deploy them. It only reads from L1. **Save
 * the manifest before deploying anything**: without it, nobody can deploy the ledger that the vault is for. The addresses
 * are the ones of the next deployment of the factory, and they are not reserved: anyone can take them first.
 */
export async function prepareRelayDeployment(
  client: ViemClient,
  target: RelayDeploymentTarget,
  { release, ledgerClassId }: RelayRelease,
): Promise<RelayManifest> {
  const { factoryKind, rollup, governance } = target;
  const l1ChainId = await client.getChainId();
  // The contracts cannot be in a block that is final already, since they are the next ones that the factory deploys.
  const { number: preparedAtBlock } = await client.getBlock({ blockTag: 'finalized', includeTransactions: false });
  const factory = computeRelayFactoryAddress(factoryKind);
  const deploymentIndex = await getDeploymentCount(client, factory);
  const finalCount = await getDeploymentCount(client, factory, preparedAtBlock);
  if (deploymentIndex < finalCount) {
    // The manifest would be for contracts that exist already, and nobody would find them from its block on.
    throw new RelayDeploymentError(
      'inconsistent_rpc',
      `The RPC is behind: it says that the factory ${factory} made ${deploymentIndex} deployments, and ${finalCount} ` +
        `are final in L1 block ${preparedAtBlock}. Try again in some minutes, or use another RPC.`,
    );
  }
  const rollupVersion = await checkRollup(client, target);
  const { vault, executor } = computeRelayContractAddresses(factory, deploymentIndex);
  const ledgerInstance = makeLedgerInstance(vault, ledgerClassId);
  const oxideAdapter = await findOxideAdapter(client);
  const manifest: RelayManifest = {
    release,
    l1ChainId,
    rollup,
    rollupVersion,
    governance,
    factoryKind,
    factoryCodeHash: RELAY_FACTORY_CODE_HASH,
    factory,
    deploymentIndex,
    preparedAtBlock: Number(preparedAtBlock),
    vault,
    executors: [{ authorityId: 0, address: executor }],
    ...(oxideAdapter && { oxideAdapter }),
    ledger: await computeContractAddressFromInstance(ledgerInstance),
    ledgerInstance,
  };
  // What is saved has to be readable later, when the contracts are there already.
  return parseRelayManifest(serializeRelayManifest(manifest));
}

/**
 * Returns the instance of the ledger of a vault. The address of the vault is enough to tell apart the ledgers of a
 * release, so they all have the same salt, and anyone can compute their address.
 */
export function makeLedgerInstance(vault: EthAddress, ledgerClassId: Fr): ContractInstancePreimage {
  return {
    version: 2,
    salt: Fr.ZERO,
    deployer: AztecAddress.ZERO,
    originalContractClassId: ledgerClassId,
    initializationHash: Fr.ZERO,
    immutablesHash: vault.toField(),
    publicKeys: PublicKeys.default(),
  };
}

/** Returns the address of the adapter for Oxide, if this chain has it. */
export async function findOxideAdapter(client: ViemClient): Promise<EthAddress | undefined> {
  const code = await client.getCode({ address: OXIDE_WITHDRAWAL_ADAPTER_ADDRESS.toString() });
  return findCodeMismatch(code, RELEASE_CODE.oxideAdapter) === undefined ? OXIDE_WITHDRAWAL_ADAPTER_ADDRESS : undefined;
}

/** Checks that the rollup is the intended one, and returns its version. */
export async function checkRollup(
  client: ViemClient,
  {
    rollup,
    rollupVersion,
    registry,
    protocol,
  }: Pick<RelayDeploymentTarget, 'rollup' | 'rollupVersion' | 'registry' | 'protocol'>,
): Promise<number> {
  let bindings: RollupBindings;
  try {
    bindings = await readRollupBindings(client, rollup);
  } catch (err) {
    if (isWrongContractError(err)) {
      throw new RelayDeploymentError('wrong_rollup', `There is no rollup at ${rollup} on this L1 chain.`);
    }
    throw err;
  }
  const version = Number(bindings.version);
  if (rollupVersion !== undefined && version !== rollupVersion) {
    throw new RelayDeploymentError('wrong_rollup', `Rollup ${rollup} has version ${version} and not ${rollupVersion}.`);
  }
  if (registry) {
    const { canonicalRollup } = await readRegistry(client, registry, version);
    if (!canonicalRollup.equals(rollup)) {
      throw new RelayDeploymentError(
        'wrong_rollup',
        `The canonical rollup of registry ${registry} is ${canonicalRollup} and not ${rollup}.`,
      );
    }
  }
  const mismatches = protocol ? await findProtocolMismatches(client, rollup, protocol) : [];
  if (mismatches.length > 0) {
    throw new RelayDeploymentError(
      'wrong_rollup',
      `Rollup ${rollup} is not of this release: ${mismatches.join('; ')}.`,
    );
  }
  return version;
}
