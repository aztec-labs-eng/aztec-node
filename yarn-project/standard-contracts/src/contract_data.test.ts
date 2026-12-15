import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { UNSTABLE_VERSION, assertDistinctAddresses, listStandardContractSources } from './contract_data.js';

const AUTH_REGISTRY = 'auth_registry_contract-AuthRegistry';
const HANDSHAKE_REGISTRY = 'handshake_registry_contract-HandshakeRegistry';

const PINNED_VERSIONS: Record<string, string> = {
  [AUTH_REGISTRY]: '6.0.0',
  'multi_call_entrypoint_contract-MultiCallEntrypoint': '6.0.0',
  'public_checks_contract-PublicChecks': '6.0.0',
  [HANDSHAKE_REGISTRY]: UNSTABLE_VERSION,
  'post_quantum_public_key_registry_contract-PostQuantumPublicKeyRegistry': UNSTABLE_VERSION,
};

describe('listStandardContractSources', () => {
  const listVersions = (contract: string, deprecatedFiles: string[]) =>
    listStandardContractSources(PINNED_VERSIONS, deprecatedFiles)
      .filter(source => source.contract === contract)
      .map(({ version }) => version);

  it('lists only the pinned version of a contract with no deprecated version', () => {
    expect(listVersions('AuthRegistry', [])).toEqual(['6.0.0']);
  });

  it('lists a pinned version that no stable release has shipped as unstable', () => {
    expect(listVersions('HandshakeRegistry', [])).toEqual([UNSTABLE_VERSION]);
  });

  it('lists the deprecated versions before the pinned one, ordered by release number', () => {
    const deprecatedFiles = [
      'HandshakeRegistry-6.10.0.json',
      'HandshakeRegistry-6.2.1.json',
      'HandshakeRegistry-6.2.0.json',
      'HandshakeRegistry-6.0.0.json',
    ];

    expect(listVersions('HandshakeRegistry', deprecatedFiles)).toEqual([
      '6.0.0',
      '6.2.0',
      '6.2.1',
      '6.10.0',
      UNSTABLE_VERSION,
    ]);
  });

  it('gives only the pinned version a Noir address constant', () => {
    const sources = listStandardContractSources(PINNED_VERSIONS, ['AuthRegistry-5.0.0.json']);

    expect(sources.filter(({ contract }) => contract === 'AuthRegistry').map(({ nrConst }) => nrConst)).toEqual([
      null,
      'STANDARD_AUTH_REGISTRY_ADDRESS',
    ]);
  });

  it('rejects a pinned contract with no recorded version', () => {
    const { [AUTH_REGISTRY]: _, ...versions } = PINNED_VERSIONS;

    expect(() => listStandardContractSources(versions, [])).toThrow(`must map ${AUTH_REGISTRY}`);
  });

  it.each(['6.2', 'v6.2.0', '6.2.0-rc.1', ''])('rejects %p as the version of a pinned contract', version => {
    expect(() => listStandardContractSources({ ...PINNED_VERSIONS, [AUTH_REGISTRY]: version }, [])).toThrow(
      `must map ${AUTH_REGISTRY}`,
    );
  });

  it('rejects a pinned artifact of something that is not a standard contract', () => {
    expect(() =>
      listStandardContractSources({ ...PINNED_VERSIONS, 'token_contract-Token': UNSTABLE_VERSION }, []),
    ).toThrow('standard_contracts.json has token_contract-Token, which is not the artifact of a standard contract');
  });

  it.each(['HandshakeRegistry.json', 'HandshakeRegistry-6.2.json', 'HandshakeRegistry-6.2.0-rc.1.json', 'README.md'])(
    'rejects %p as a deprecated artifact',
    file => {
      expect(() => listStandardContractSources(PINNED_VERSIONS, [file])).toThrow(`${file} in`);
    },
  );

  it('rejects a deprecated artifact of something that is not a standard contract', () => {
    expect(() => listStandardContractSources(PINNED_VERSIONS, ['Token-6.0.0.json'])).toThrow(
      'Token-6.0.0.json is not an artifact of a standard contract',
    );
  });

  it.each(['6.0.0', '6.1.0'])('rejects a version deprecated under %s when the pinned one is from 6.0.0', release => {
    expect(() => listStandardContractSources(PINNED_VERSIONS, [`AuthRegistry-${release}.json`])).toThrow(
      `AuthRegistry-${release}.json must be from an earlier release`,
    );
  });
});

describe('assertDistinctAddresses', () => {
  const address = AztecAddress.fromNumberUnsafe(1);
  const contracts = ['6.0.0', UNSTABLE_VERSION].map(version => ({ contract: 'AuthRegistry', version }));

  it('accepts versions with different addresses', () => {
    expect(() =>
      assertDistinctAddresses(contracts, [{ address }, { address: AztecAddress.fromNumberUnsafe(2) }]),
    ).not.toThrow();
  });

  it('rejects two versions with the same address', () => {
    expect(() => assertDistinctAddresses(contracts, [{ address }, { address }])).toThrow(
      `AuthRegistry-6.0.0 and AuthRegistry-unstable are the same version of a standard contract: both have address ${address}`,
    );
  });
});
