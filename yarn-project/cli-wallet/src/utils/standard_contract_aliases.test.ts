import type { StandardContractVersion } from '@aztec-labs/cli/cli-utils';
import { UNSTABLE_VERSION } from '@aztec-labs/standard-contracts/data';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { UnversionedStandardContractAliasError, assertAliasIsVersioned } from './standard_contract_aliases.js';

describe('UnversionedStandardContractAliasError', () => {
  const contract = 'HandshakeRegistry';
  const alias = `contracts:${contract}`;
  const oldest: StandardContractVersion = {
    contract,
    version: '6.0.0',
    name: 'HandshakeRegistryV6_0_0',
    address: AztecAddress.fromNumberUnsafe(1),
  };
  const replacement: StandardContractVersion = {
    contract,
    version: '6.2.0',
    name: 'HandshakeRegistryV6_2_0',
    address: AztecAddress.fromNumberUnsafe(2),
  };
  const unreleased: StandardContractVersion = {
    contract,
    version: UNSTABLE_VERSION,
    name: undefined,
    address: AztecAddress.fromNumberUnsafe(3),
  };

  const listedVersions = (versions: StandardContractVersion[]) =>
    new UnversionedStandardContractAliasError(alias, versions).message
      .split('\n')
      .filter(line => line.startsWith('  '));

  it('says what is wrong with the alias and why versions matter', () => {
    const { message } = new UnversionedStandardContractAliasError(alias, [oldest]);

    expect(message).toContain(
      'contracts:HandshakeRegistry does not say which version of this standard contract to use.',
    );
    expect(message).toContain('contracts compiled with different releases may');
  });

  it('gives a version that nothing has replaced every release from its own', () => {
    expect(listedVersions([oldest])).toEqual([
      '  contracts:HandshakeRegistryV6_0_0  used by contracts compiled with Aztec.nr 6.0.0 or later',
    ]);
  });

  it('gives a replaced version the releases before the one that replaced it', () => {
    expect(listedVersions([oldest, replacement])).toEqual([
      '  contracts:HandshakeRegistryV6_0_0  used by contracts compiled with Aztec.nr 6.0.0 up to, but not including, 6.2.0',
      '  contracts:HandshakeRegistryV6_2_0  used by contracts compiled with Aztec.nr 6.2.0 or later',
    ]);
  });

  it('lists a version that no stable release has shipped by its address', () => {
    expect(listedVersions([oldest, unreleased])).toEqual([
      `  ${'contracts:HandshakeRegistryV6_0_0'.padEnd(66)}  used by contracts compiled with Aztec.nr 6.0.0 or a later stable release`,
      `  ${unreleased.address}  used by contracts compiled with the Aztec.nr pre-release that this CLI belongs to`,
    ]);
  });
});

describe('assertAliasIsVersioned', () => {
  it.each([
    'contracts:HandshakeRegistryV6_0_0',
    'contracts:FeeJuice',
    'contracts:mine',
    'accounts:HandshakeRegistry',
    'contracts:handshakeregistry',
  ])('accepts %s, which is not the plain name of a standard contract', alias => {
    expect(() => assertAliasIsVersioned(alias, undefined)).not.toThrow();
  });
});
