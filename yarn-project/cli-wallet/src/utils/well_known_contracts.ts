import { ProtocolContractAddress } from '@aztec-labs/aztec.js/protocol';
import { getSponsoredFPCAddress, standardContractVersions } from '@aztec-labs/cli/cli-utils';
import type { LogFn } from '@aztec-labs/foundation/log';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';

import type { WalletDB } from '../storage/wallet_db.js';

/**
 * Aliases the well-known contracts missing from the wallet's database. Contracts that already have an alias are
 * skipped, so a user's own alias survives and older databases pick up new entries.
 *
 * Standard contracts are aliased by version, so that an alias refers to the same address in every release of the CLI. A
 * version that no stable release has shipped gets no alias, and commands refer to it by address.
 */
export async function registerWellKnownContractAliases(db: WalletDB, log: LogFn) {
  for (const { name, getAddress } of wellKnownContracts) {
    if (await hasAlias(db, `contracts:${name}`)) {
      continue;
    }
    const address = (await getAddress()).toString();
    await db.storeAlias('contracts', name, Buffer.from(address), log);
    await db.storeAlias('artifacts', address, Buffer.from(name), log);
  }

  for (const { contract, name, address } of standardContractVersions) {
    if (name && !(await hasAlias(db, `contracts:${name}`))) {
      await db.storeAlias('contracts', name, Buffer.from(address.toString()), log);
    }

    // The database may hold the plain name of the contract as the artifact of this address, stored by an earlier CLI
    // or while no stable release had shipped this version. The plain name loads the artifact that the CLI in use
    // pins, which is no longer the one at this address after a re-pin, so this version's name replaces it once it
    // has one.
    const artifactAlias = `artifacts:${address}`;
    const isNamedByContract = name && db.tryRetrieveAlias(artifactAlias) === contract;
    if (isNamedByContract || !(await hasAlias(db, artifactAlias))) {
      await db.storeAlias('artifacts', address.toString(), Buffer.from(name ?? contract), log);
    }
  }
}

/** A contract that commands can refer to by name, without the user having to know its address. */
type WellKnownContract = {
  name: string;
  getAddress: () => AztecAddress | Promise<AztecAddress>;
};

const wellKnownContracts: WellKnownContract[] = [
  ...Object.entries(ProtocolContractAddress).map(([name, address]) => ({
    name,
    getAddress: () => address,
  })),
  // SponsoredFPC has no generated address record: it is instantiated with a zero salt, so its address is computed
  // from the current artifact.
  { name: 'SponsoredFPC', getAddress: getSponsoredFPCAddress },
];

async function hasAlias(db: WalletDB, alias: string) {
  try {
    return !!(await db.retrieveAlias(alias));
  } catch {
    return false;
  }
}
