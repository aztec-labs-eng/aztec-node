import { getStandardContracts } from './index.js';
import { StandardContractAddress, standardContractNames } from './standard_contract_data.js';

describe('getStandardContracts', () => {
  it('returns every version of every contract', async () => {
    const contracts = await getStandardContracts();

    expect(contracts.map(({ artifact, version, address }) => [artifact.name, version, address])).toEqual(
      standardContractNames.flatMap(name =>
        Object.entries(StandardContractAddress[name]).map(([version, address]) => [name, version, address]),
      ),
    );
  });

  it('returns every version of only the contracts it is given', async () => {
    const contracts = await getStandardContracts(['HandshakeRegistry']);

    expect(contracts.map(({ address }) => address)).toEqual(Object.values(StandardContractAddress.HandshakeRegistry));
  });

  it('returns each version with its own artifact', async () => {
    const [oldest] = await getStandardContracts(['HandshakeRegistry']);

    expect(oldest.artifact.functions.map(fn => fn.name)).toContain('get_app_siloed_secrets');
  });
});
