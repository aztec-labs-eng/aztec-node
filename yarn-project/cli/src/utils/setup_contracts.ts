import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { getContractInstanceFromInstantiationParams } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { SPONSORED_FPC_SALT } from '@aztec-labs/constants';

async function getSponsoredFPCContract() {
  const { SponsoredFPCContract } = await import('@aztec-labs/noir-contracts.js/SponsoredFPC');
  return SponsoredFPCContract;
}

/** Returns what a wallet needs to register the sponsored FPC. */
export async function getSponsoredFPC() {
  const { artifact } = await getSponsoredFPCContract();
  const instance = await getContractInstanceFromInstantiationParams(artifact, { salt: new Fr(SPONSORED_FPC_SALT) });
  return { instance, artifact };
}

export async function getSponsoredFPCAddress(): Promise<AztecAddress> {
  return (await getSponsoredFPC()).instance.address;
}
