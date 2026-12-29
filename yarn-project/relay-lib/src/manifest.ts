import { unique } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { type ZodFor, optional, schemas } from '@aztec-labs/foundation/schemas';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type ContractInstancePreimage,
  ContractInstancePreimageSchema,
  type ContractInstanceWithAddress,
  computeContractAddressFromInstance,
} from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';
import type { Hex } from 'viem';
import { z } from 'zod';

import type { RelayDeployment } from './commitments.js';
import {
  OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
  RELAY_FACTORY_KINDS,
  type RelayFactoryKind,
  computeRelayContractAddresses,
  computeRelayFactoryAddress,
} from './deployment.js';
import { RelayCodecError } from './errors.js';

/** An executor that the vault pays for its executions. */
export type RelayExecutorEntry = {
  authorityId: number;
  address: EthAddress;
};

/** The transaction that deployed the L1 contracts. */
export type RelayDeploymentTransaction = {
  hash: Hex;
  blockNumber: number;
};

/**
 * Where the relay contracts of a rollup are, and all that is needed to deploy them, to check them, and to register the
 * ledger in a wallet. None of it is secret. It is made before the first transaction, so having one does not mean that
 * the contracts exist.
 */
export type RelayManifest = {
  /** Aztec release that the contracts were built from, such as `6.3.0`. */
  release: string;
  l1ChainId: number;
  rollup: EthAddress;
  rollupVersion: number;
  /** The account or contract that can change the fees of the vault and add executors. */
  governance: EthAddress;
  /** Which factory deploys the L1 contracts. The ones of the `development` one are not for real use. */
  factoryKind: RelayFactoryKind;
  /** Hash of the creation code of the factory, which identifies the code of all that it deploys. */
  factoryCodeHash: Hex;
  factory: EthAddress;
  /** How many deployments the factory made before this one. The addresses of all the contracts depend on it. */
  deploymentIndex: number;
  /** Last L1 block when the manifest was made. The contracts did not exist then. */
  preparedAtBlock: number;
  /** Undefined until it is included. Its block can change until it is final. */
  transaction?: RelayDeploymentTransaction;
  vault: EthAddress;
  /** By authority ID, in ascending order. The one with ID zero is deployed with the vault. */
  executors: RelayExecutorEntry[];
  /** The contract with which provers record their proofs in the vault, once it is deployed. */
  proofForwarder?: EthAddress;
  /** The contract that makes proofs depend on the executions that pay for them, once it is deployed. */
  submissionGuard?: EthAddress;
  /** The contract that finalizes withdrawals from Oxide, if the chain has it. */
  oxideAdapter?: EthAddress;
  /** The L2 contract that holds the balances of the apps. */
  ledger: AztecAddress;
  /** What the address of the ledger commits to. */
  ledgerInstance: ContractInstancePreimage;
};

const MANIFEST_VERSION = 2;

const uint = z.number().int().nonnegative();
const address = schemas.EthAddress.refine(value => !value.isZero(), 'Address is zero');

const manifestSchema: ZodFor<RelayManifest & { version: number }> = z.strictObject({
  version: z.literal(MANIFEST_VERSION),
  release: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+-]*$/),
  l1ChainId: uint.positive(),
  rollup: address,
  rollupVersion: uint.max(0xffffffff),
  governance: address,
  factoryKind: z.enum(RELAY_FACTORY_KINDS),
  factoryCodeHash: z.custom<Hex>(isHash),
  factory: address,
  deploymentIndex: uint.max(0xffffffff),
  preparedAtBlock: uint,
  transaction: optional(z.strictObject({ hash: z.custom<Hex>(isHash), blockNumber: uint })),
  vault: address,
  executors: z.array(z.strictObject({ authorityId: uint.max(0xffff), address })),
  proofForwarder: optional(address),
  submissionGuard: optional(address),
  oxideAdapter: optional(address),
  ledger: AztecAddress.schema,
  ledgerInstance: ContractInstancePreimageSchema,
});

/** Serializes a manifest as indented JSON, for a file or for the table of deployments. */
export function serializeRelayManifest(manifest: RelayManifest): string {
  return `${jsonStringify({ version: MANIFEST_VERSION, ...manifest }, true)}\n`;
}

/**
 * Reads a manifest from JSON. Rejects one that is damaged, that this version does not know, or whose addresses do not
 * result from the factory, its deployments and the instance of the ledger that it has. It does not check any chain.
 */
export async function parseRelayManifest(json: string): Promise<RelayManifest> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    // The error would quote the file, which could be another one, with secrets.
    throw new RelayCodecError('invalid_manifest', 'The manifest is not JSON');
  }
  const manifest = readRelayManifest(value);
  await assertLedgerAddress(manifest);
  return manifest;
}

/** Reads a manifest from the value of its JSON, checking all but the address of the ledger, which takes a promise. */
export function readRelayManifest(value: unknown): RelayManifest {
  const { version: _version, ...manifest } = parseSchema(value);
  assertRelayManifest(manifest);
  return manifest;
}

/** Checks that the address of the ledger results from its instance, so that a wallet can register it. */
export async function assertLedgerAddress({ ledger, ledgerInstance }: RelayManifest): Promise<void> {
  const computed = await computeContractAddressFromInstance(ledgerInstance);
  if (!computed.equals(ledger)) {
    throw invalid(`the ledger is ${ledger}, but the address of its instance is ${computed}`);
  }
}

/** Returns what the functions that make and read requests take. */
export function toRelayDeployment({ l1ChainId, rollupVersion, ledger, vault }: RelayManifest): RelayDeployment {
  return { l1ChainId, rollupVersion, ledger, vault };
}

/** Returns what a wallet needs to register the ledger, next to its artifact. The class of a ledger never changes. */
export function getLedgerInstance({ ledger, ledgerInstance }: RelayManifest): ContractInstanceWithAddress {
  return {
    ...ledgerInstance,
    currentContractClassId: ledgerInstance.originalContractClassId,
    address: ledger,
  };
}

/** Checks that the values of a manifest agree with each other, except for the address of the ledger. */
export function assertRelayManifest(manifest: RelayManifest): void {
  const { factoryKind, factoryCodeHash, factory, deploymentIndex, vault } = manifest;
  const { executors, ledgerInstance, oxideAdapter, transaction, preparedAtBlock } = manifest;
  const expectedFactory = computeRelayFactoryAddress(factoryKind, factoryCodeHash);
  if (!factory.equals(expectedFactory)) {
    throw invalid(`the factory is ${factory}, but the ${factoryKind} one with its code is ${expectedFactory}`);
  }
  const predicted = computeRelayContractAddresses(factory, deploymentIndex);
  if (!vault.equals(predicted.vault)) {
    throw invalid(`the vault is ${vault}, but the one of deployment ${deploymentIndex} is ${predicted.vault}`);
  }
  if (executors[0]?.authorityId !== 0 || !executors[0].address.equals(predicted.executor)) {
    throw invalid(`its first executor has to be ${predicted.executor}, with authority ID 0`);
  }
  if (executors.some(({ authorityId }, index) => index > 0 && authorityId <= executors[index - 1].authorityId)) {
    throw invalid('its executors are not in ascending order of authority ID');
  }
  if (!ledgerInstance.immutablesHash.equals(vault.toField())) {
    throw invalid(`the instance of the ledger is not for the vault ${vault}`);
  }
  if (!ledgerInstance.salt.isZero()) {
    throw invalid('the salt of the ledger is not zero, so nobody could find it from the vault');
  }
  if (!ledgerInstance.deployer.isZero()) {
    throw invalid('the instance of the ledger is not one that anyone can deploy');
  }
  if (!ledgerInstance.initializationHash.isZero()) {
    throw invalid('the instance of the ledger needs an initialization, which the ledger does not have');
  }
  if (!ledgerInstance.publicKeys.equals(PublicKeys.default())) {
    throw invalid('the public keys of the ledger are not the default ones');
  }
  if (oxideAdapter && !oxideAdapter.equals(OXIDE_WITHDRAWAL_ADAPTER_ADDRESS)) {
    throw invalid(
      `the adapter for Oxide is ${oxideAdapter}, but relayers only use ${OXIDE_WITHDRAWAL_ADAPTER_ADDRESS}`,
    );
  }
  if (transaction && transaction.blockNumber <= preparedAtBlock) {
    throw invalid(`the contracts cannot be from block ${transaction.blockNumber}, since they did not exist then`);
  }
}

function parseSchema(value: unknown): z.infer<typeof manifestSchema> {
  if (typeof value === 'object' && value !== null && 'version' in value && value.version === 1) {
    throw invalid('it was made for a contract that no longer exists, RelayDeployer. Prepare another one');
  }
  let fields: string[] = [];
  try {
    const { success, data, error } = manifestSchema.safeParse(value);
    if (success) {
      return data;
    }
    fields = error.issues.flatMap(issue =>
      issue.code === 'unrecognized_keys' ? issue.keys : issue.path.length > 0 ? [issue.path.join('.')] : [],
    );
  } catch {
    // Some types throw instead of adding an issue.
  }
  // Without the values, for the same reason as if it is not JSON.
  throw invalid(fields.length > 0 ? `wrong or unknown fields: ${unique(fields).join(', ')}` : 'wrong format');
}

function isHash(value: unknown): boolean {
  return typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);
}

function invalid(message: string): RelayCodecError {
  return new RelayCodecError('invalid_manifest', `The manifest of the relay deployment is not valid: ${message}`);
}
