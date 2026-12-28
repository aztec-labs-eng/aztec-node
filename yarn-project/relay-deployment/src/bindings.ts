import type { ViemClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { IAztecRollupAbi } from '@aztec-labs/l1-contracts.js';
import { RELAY_VAULT_ABI, type RelayManifest } from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  AbiDecodingDataSizeTooSmallError,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type Hex,
  getContract,
} from 'viem';

/** What the relay contracts take from a rollup when they are deployed, and keep for good. */
export type RollupBindings = {
  rollup: Hex;
  version: bigint;
  inbox: Hex;
  outbox: Hex;
  feeAsset: Hex;
};

/** What a vault was deployed for. */
export type VaultBindings = RollupBindings & {
  /** As the vault has it. It may not be a valid L2 address. */
  ledger: Hex;
  governance: Hex;
};

/** A value that a vault was deployed with, and the one that its rollup has. */
export type BindingMismatch = {
  name: 'rollup' | 'rollup version' | 'Inbox' | 'Outbox' | 'fee asset';
  actual: string;
  expected: string;
};

/**
 * Reads what a vault was deployed for.
 * @param blockNumber - L1 block to read it at, or the latest one.
 */
export async function readVaultBindings(
  client: ViemClient,
  vault: EthAddress,
  blockNumber?: bigint,
): Promise<VaultBindings> {
  const { read } = getContract({ address: vault.toString(), abi: RELAY_VAULT_ABI, client });
  const [rollup, version, ledger, inbox, outbox, feeAsset, governance] = await Promise.all([
    read.ROLLUP({ blockNumber }),
    read.VERSION({ blockNumber }),
    read.LEDGER({ blockNumber }),
    read.INBOX({ blockNumber }),
    read.OUTBOX({ blockNumber }),
    read.AZTEC({ blockNumber }),
    read.GOVERNANCE({ blockNumber }),
  ]);
  return { rollup, version, ledger, inbox, outbox, feeAsset, governance };
}

/**
 * Reads the values of a rollup that a vault keeps.
 * @param blockNumber - L1 block to read them at, or the latest one.
 */
export async function readRollupBindings(
  client: ViemClient,
  rollup: EthAddress,
  blockNumber?: bigint,
): Promise<RollupBindings> {
  const { read } = getContract({ address: rollup.toString(), abi: IAztecRollupAbi, client });
  const [version, inbox, outbox, feeAsset] = await Promise.all([
    read.getVersion({ blockNumber }),
    read.getInbox({ blockNumber }),
    read.getOutbox({ blockNumber }),
    read.getFeeAsset({ blockNumber }),
  ]);
  return { rollup: rollup.toString(), version, inbox, outbox, feeAsset };
}

/** Compares what a vault was deployed for with what a rollup has. */
export function findBindingMismatches(vault: RollupBindings, rollup: RollupBindings): BindingMismatch[] {
  return [
    { name: 'rollup' as const, actual: vault.rollup, expected: rollup.rollup },
    { name: 'rollup version' as const, actual: `${vault.version}`, expected: `${rollup.version}` },
    { name: 'Inbox' as const, actual: vault.inbox, expected: rollup.inbox },
    { name: 'Outbox' as const, actual: vault.outbox, expected: rollup.outbox },
    { name: 'fee asset' as const, actual: vault.feeAsset, expected: rollup.feeAsset },
  ].filter(({ actual, expected }) => !isSameHex(actual, expected));
}

/**
 * Compares what a vault was deployed for with a manifest. Anyone can deploy a vault at the address of a manifest, for
 * something else, so a vault is only the one of the manifest if this returns nothing.
 * @param blockNumber - L1 block to read the vault at, or the latest one.
 */
export async function findManifestMismatches(
  client: ViemClient,
  { vault, rollup, rollupVersion, ledger, governance }: RelayManifest,
  blockNumber?: bigint,
): Promise<string[]> {
  const actual = await readVaultBindings(client, vault, blockNumber);
  return [
    { name: 'rollup', actual: actual.rollup, expected: rollup.toString() },
    { name: 'rollup version', actual: `${actual.version}`, expected: `${rollupVersion}` },
    { name: 'ledger', actual: actual.ledger, expected: ledger.toString() },
    { name: 'governance', actual: actual.governance, expected: governance.toString() },
  ]
    .filter(({ actual, expected }) => !isSameHex(actual, expected))
    .map(({ name, actual, expected }) => `its ${name} is ${actual} and not ${expected}`);
}

/** Whether two values in hex are the same, no matter their case. */
export function isSameHex(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Returns the ledger of a vault, or undefined if it cannot be the address of an L2 contract. */
export function parseLedger(value: Hex): AztecAddress | undefined {
  try {
    const ledger = AztecAddress.fromStringUnsafe(value);
    return ledger.isZero() ? undefined : ledger;
  } catch {
    return undefined;
  }
}

/** Whether an error means that L1 was read, but that the contract does not have the function that was called. */
export function isWrongContractError(err: unknown): boolean {
  return (
    err instanceof BaseError &&
    err.walk(
      cause =>
        cause instanceof ContractFunctionZeroDataError ||
        cause instanceof ContractFunctionRevertedError ||
        cause instanceof AbiDecodingDataSizeTooSmallError,
    ) !== null
  );
}
