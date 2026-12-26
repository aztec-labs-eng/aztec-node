import type { ViemClient } from '@aztec-labs/ethereum/types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import {
  OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
  type RelayManifest,
  computeRelayContractAddresses,
  parseRelayManifest,
  serializeRelayManifest,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type ContractInstancePreimage, computeContractAddressFromInstance } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { type RollupBindings, isWrongContractError, readRollupBindings } from './bindings.js';
import { RELEASE_CODE, findCodeMismatch } from './code.js';
import { RelayDeploymentError } from './errors.js';
import { hasCode, readRegistry } from './network.js';
import type { RelayRelease } from './release.js';

/** What the relay contracts are deployed for. None of it can be changed later. */
export type RelayDeploymentTarget = {
  /** The account that will send the transaction. It should not be used for anything else until then. */
  account: EthAddress;
  rollup: EthAddress;
  /** Fails if the rollup has another one. */
  rollupVersion?: number;
  /** The account or contract that can change the fees of the vault and add executors. */
  governance: EthAddress;
  /** Fails if the rollup is not the canonical one of this registry. */
  registry?: EthAddress;
};

/**
 * Computes the addresses of all the relay contracts, and what is needed to deploy them. It only reads from L1. **Save
 * the manifest before deploying anything**: without it, nobody can deploy the ledger that the vault is for.
 */
export async function prepareRelayDeployment(
  client: ViemClient,
  target: RelayDeploymentTarget,
  { release, ledgerClassId }: RelayRelease,
): Promise<RelayManifest> {
  const { account, rollup, governance } = target;
  const l1ChainId = await client.getChainId();
  // The contracts cannot be in a block that is final before their transaction exists.
  const { number: preparedAtBlock } = await client.getBlock({ blockTag: 'finalized', includeTransactions: false });
  const nonce = await getUnusedNonce(client, account);
  const rollupVersion = await checkRollup(client, target);
  const { deployer, vault, executor } = computeRelayContractAddresses(account, nonce);
  const ledgerInstance = makeLedgerInstance(vault, ledgerClassId);
  const oxideAdapter = await findOxideAdapter(client);
  const manifest: RelayManifest = {
    release,
    l1ChainId,
    rollup,
    rollupVersion,
    governance,
    account,
    nonce,
    preparedAtBlock: Number(preparedAtBlock),
    deployer,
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

/** Returns the next nonce of an account that can deploy the contracts. */
async function getUnusedNonce(client: ViemClient, account: EthAddress): Promise<number> {
  const address = account.toString();
  await assertPlainAccount(client, account);
  const [included, pending] = [
    await client.getTransactionCount({ address, blockTag: 'latest' }),
    await client.getTransactionCount({ address, blockTag: 'pending' }),
  ];
  if (pending !== included) {
    throw new RelayDeploymentError(
      'unusable_account',
      `Account ${account} has transactions that are not included yet, so its next nonce is not known. Use an account ` +
        `for this only.`,
    );
  }
  return included;
}

/** Fails if an account has code, since the code can use up nonces, and the addresses of the contracts depend on them. */
export async function assertPlainAccount(client: ViemClient, account: EthAddress): Promise<void> {
  if (await hasCode(client, account)) {
    throw new RelayDeploymentError(
      'unusable_account',
      `Account ${account} has code, such as an EIP-7702 delegation. Use an account without code, for this only.`,
    );
  }
}

/** Checks that the rollup is the intended one, and returns its version. */
export async function checkRollup(
  client: ViemClient,
  { rollup, rollupVersion, registry }: Pick<RelayDeploymentTarget, 'rollup' | 'rollupVersion' | 'registry'>,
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
  return version;
}
