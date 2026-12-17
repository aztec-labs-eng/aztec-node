import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { LatestStandardContractAddress } from '@aztec-labs/standard-contracts/data';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type MockProxy, mock } from 'jest-mock-extended';

import type { Wallet } from '../wallet/wallet.js';
import { SetPublicAuthwitContractInteraction } from './authwit.js';

describe('SetPublicAuthwitContractInteraction', () => {
  let wallet: MockProxy<Wallet>;
  let from: AztecAddress;

  beforeEach(async () => {
    wallet = mock<Wallet>();
    wallet.getChainInfo.mockResolvedValue({ chainId: new Fr(1), version: new Fr(1) });
    from = await AztecAddress.random();
  });

  it('sets the authwit in the AuthRegistry that contracts compiled with this release check', async () => {
    const interaction = await SetPublicAuthwitContractInteraction.create(wallet, from, Fr.random(), true);

    const { calls } = await interaction.request();
    expect(calls.map(call => call.to)).toEqual([LatestStandardContractAddress.AuthRegistry]);
  });

  it('sets the authwit in the AuthRegistry it is given', async () => {
    const registry = await AztecAddress.random();
    const interaction = await SetPublicAuthwitContractInteraction.create(wallet, from, Fr.random(), true, registry);

    const { calls } = await interaction.request();
    expect(calls.map(call => call.to)).toEqual([registry]);
  });
});
