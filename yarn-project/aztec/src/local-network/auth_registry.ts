import type { WaitOpts } from '@aztec-labs/aztec.js/contracts';
import { publishContractClass, publishInstance } from '@aztec-labs/aztec.js/deployment';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { getStandardContracts } from '@aztec-labs/standard-contracts';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

/** Publishes every version of the standard auth registry that is not published yet. */
export async function publishStandardAuthRegistries(
  wallet: Wallet,
  from: AztecAddress,
  waitOpts?: WaitOpts,
): Promise<void> {
  for (const { instance, contractClass, artifact } of await getStandardContracts(['AuthRegistry'])) {
    if (!(await wallet.getContractClassMetadata(contractClass.id)).isContractClassPubliclyRegistered) {
      await (await publishContractClass(wallet, artifact)).send({ from, wait: waitOpts });
    }
    if (!(await wallet.getContractMetadata(instance.address)).isContractPublished) {
      await publishInstance(wallet, instance).send({ from, wait: waitOpts });
    }
  }
}
