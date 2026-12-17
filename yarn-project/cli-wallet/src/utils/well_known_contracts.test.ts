import { ProtocolContractAddress } from '@aztec-labs/aztec.js/protocol';
import { getContractArtifact, standardContractVersions } from '@aztec-labs/cli/cli-utils';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { LatestStandardContractAddress, StandardContractAddress } from '@aztec-labs/standard-contracts/data';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Buffer } from 'buffer';

import { WalletDB } from '../storage/wallet_db.js';
import { aliasedAddressParser } from './options/options.js';
import { UnversionedStandardContractAliasError } from './standard_contract_aliases.js';
import { registerWellKnownContractAliases } from './well_known_contracts.js';

describe('registerWellKnownContractAliases', () => {
  const log = () => {};
  const releasedRegistry = StandardContractAddress.HandshakeRegistry['6.0.0'].toString();

  let db: WalletDB;

  const aliases = async () => new Map((await db.listAliases()).map(({ key, value }) => [key, value]));
  const storeAlias = (type: 'contracts' | 'artifacts', key: string, value: string) =>
    db.storeAlias(type, key, Buffer.from(value), log);

  beforeEach(async () => {
    db = new WalletDB();
    await db.init(await openTmpStore('wallet', true));
  });

  it('aliases every released version of a standard contract by its versioned name', async () => {
    await registerWellKnownContractAliases(db, log);

    const released = standardContractVersions.filter(({ name }) => name !== undefined);
    const stored = await aliases();
    expect(released.length).toBeGreaterThan(0);
    for (const { name, address } of released) {
      expect(stored.get(`contracts:${name}`)).toBe(address.toString());
      expect(stored.get(`artifacts:${address}`)).toBe(name);
    }
  });

  it('stores no plain alias for a standard contract', async () => {
    await registerWellKnownContractAliases(db, log);

    const stored = await aliases();
    for (const { contract } of standardContractVersions) {
      expect(stored.has(`contracts:${contract}`)).toBe(false);
    }
  });

  it('records an artifact that can be loaded for the address of every standard contract version', async () => {
    await registerWellKnownContractAliases(db, log);

    for (const { contract, address } of standardContractVersions) {
      const artifact = await getContractArtifact(db.retrieveAliasFromCache(`artifacts:${address}`), log);
      expect(artifact.name).toBe(contract);
    }
  });

  it('keeps aliasing protocol contracts by their plain name', async () => {
    await registerWellKnownContractAliases(db, log);

    expect(aliasedAddressParser('contracts', 'FeeJuice', db)).toEqual(ProtocolContractAddress.FeeJuice);
  });

  describe('in a wallet that the 6.0 or 6.1 CLI created', () => {
    beforeEach(async () => {
      await storeAlias('contracts', 'HandshakeRegistry', releasedRegistry);
      await storeAlias('artifacts', releasedRegistry, 'HandshakeRegistry');
      await registerWellKnownContractAliases(db, log);
    });

    it('records the artifact of the version at the address', async () => {
      expect((await aliases()).get(`artifacts:${releasedRegistry}`)).toBe('HandshakeRegistryV6_0_0');
    });

    it('keeps the plain alias, which can no longer be used', async () => {
      expect((await aliases()).get('contracts:HandshakeRegistry')).toBe(releasedRegistry);
      expect(() => aliasedAddressParser('contracts', 'HandshakeRegistry', db)).toThrow(
        UnversionedStandardContractAliasError,
      );
    });
  });

  it('keeps an artifact that the user registered for a standard contract', async () => {
    await storeAlias('artifacts', releasedRegistry, './HandshakeRegistry.json');
    await registerWellKnownContractAliases(db, log);

    expect((await aliases()).get(`artifacts:${releasedRegistry}`)).toBe('./HandshakeRegistry.json');
  });

  describe('using the plain name of a standard contract', () => {
    const userContract = AztecAddress.fromNumberUnsafe(42);

    beforeEach(() => registerWellKnownContractAliases(db, log));

    it('fails as an address, with or without the prefix', () => {
      for (const address of ['HandshakeRegistry', 'contracts:HandshakeRegistry']) {
        expect(() => aliasedAddressParser('contracts', address, db)).toThrow(UnversionedStandardContractAliasError);
      }
    });

    it('fails as a function argument', () => {
      expect(() => db.tryRetrieveAlias('contracts:HandshakeRegistry')).toThrow(UnversionedStandardContractAliasError);
    });

    it('fails when looking the alias up', async () => {
      await expect(db.retrieveAlias('contracts:HandshakeRegistry')).rejects.toThrow(
        UnversionedStandardContractAliasError,
      );
    });

    it('refers to a contract of their own that the user gave the name to', async () => {
      await storeAlias('contracts', 'HandshakeRegistry', userContract.toString());

      expect(aliasedAddressParser('contracts', 'HandshakeRegistry', db)).toEqual(userContract);
      await expect(db.retrieveAlias('contracts:HandshakeRegistry')).resolves.toBe(userContract.toString());
    });

    it('fails if the user gave the name to a version of that contract, whatever the case of its address', async () => {
      const address = LatestStandardContractAddress.HandshakeRegistry.toString().toUpperCase().replace('0X', '0x');
      await storeAlias('contracts', 'HandshakeRegistry', address);

      expect(() => aliasedAddressParser('contracts', 'HandshakeRegistry', db)).toThrow(
        UnversionedStandardContractAliasError,
      );
    });
  });

  it('does not find an alias that does not exist and is not the plain name of a standard contract', async () => {
    expect(db.tryRetrieveAlias('contracts:missing')).toBe('contracts:missing');
    await expect(db.retrieveAlias('contracts:missing')).rejects.toThrow('Could not find alias contracts:missing');
  });
});
