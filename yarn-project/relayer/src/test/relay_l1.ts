import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { createExtendedL1Client, getPublicClient } from '@aztec-labs/ethereum/client';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { type Anvil, EthCheatCodes, RollupCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient, ViemPublicClient } from '@aztec-labs/ethereum/types';
import type { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { deployRelayForTests } from '@aztec-labs/relay-deployment/test';
import { RELAY_VAULT_ABI, type RelayDeployment, toRelayDeployment } from '@aztec-labs/relay-lib';
import { type Hex, erc20Abi } from 'viem';
import { foundry } from 'viem/chains';

import type { RelayL1Contracts } from '../l1-state.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

/** An anvil with a rollup and the relay contracts. */
export type RelayL1 = {
  anvil: Anvil;
  rpcUrl: string;
  /** Client of the account that deployed the contracts, which is the governance of the vault. */
  client: ExtendedViemWalletClient;
  publicClient: ViemPublicClient;
  cheatCodes: EthCheatCodes;
  rollupCheatCodes: RollupCheatCodes;
  contracts: RelayL1Contracts;
  deployment: RelayDeployment;
  executor: Hex;
};

/**
 * Starts anvil and deploys a rollup and the relay contracts to it.
 * @param chainId - Taken by anvil once it has the rollup, whose deployment has other rules on mainnet.
 */
export async function startRelayL1({
  chainId = foundry.id,
  dateProvider = new DateProvider(),
}: { chainId?: number; dateProvider?: DateProvider } = {}): Promise<RelayL1> {
  const { anvil, rpcUrl } = await startAnvil({ port: 0 });
  try {
    const cheatCodes = new EthCheatCodes([rpcUrl], dateProvider);
    const { l1ContractAddresses } = await deployAztecL1Contracts(rpcUrl, PRIVATE_KEY, foundry.id, {
      ...DefaultL1ContractsConfig,
      vkTreeRoot: Fr.random(),
      protocolContractsHash: Fr.random(),
      genesisArchiveRoot: Fr.random(),
      realVerifier: false,
    });
    const { rollupAddress: rollup, outboxAddress: outbox } = l1ContractAddresses;

    await cheatCodes.rpcCall('anvil_setChainId', [chainId]);
    const { chainInfo } = createEthereumChain([rpcUrl], chainId);
    const client = createExtendedL1Client([rpcUrl], PRIVATE_KEY, chainInfo, 100);
    const manifest = await deployRelayForTests(client, { rollup });
    return {
      anvil,
      rpcUrl,
      client,
      publicClient: getPublicClient({ l1RpcUrls: [rpcUrl], l1ChainId: chainId }),
      cheatCodes,
      rollupCheatCodes: new RollupCheatCodes(cheatCodes, l1ContractAddresses),
      contracts: { vault: manifest.vault, rollup, outbox },
      deployment: toRelayDeployment(manifest),
      executor: manifest.executors[0].address.toString(),
    };
  } catch (err) {
    await anvil.stop();
    throw err;
  }
}

/** Gives AZTEC to the vault, as if it had been deposited, so that it can pay what tests make it owe. */
export async function setVaultFunds({ publicClient, cheatCodes, contracts }: RelayL1, amount: bigint): Promise<void> {
  const vault = contracts.vault.toString();
  const token = await publicClient.readContract({ address: vault, abi: RELAY_VAULT_ABI, functionName: 'AZTEC' });
  // The balances are the first thing in the storage of the token.
  await cheatCodes.store(EthAddress.fromString(token), cheatCodes.keccak256(0n, BigInt(vault)), amount);
}

/** Replaces the root of the archive that the rollup has after a checkpoint. */
export async function setArchiveRoot(
  { publicClient, cheatCodes, contracts }: RelayL1,
  checkpoint: CheckpointNumber,
  root: Fr,
): Promise<void> {
  const rollup = new RollupContract(publicClient, contracts.rollup.toString());
  for (const { stateDiff = [] } of rollup.makeArchiveOverride(checkpoint, root)) {
    for (const { slot, value } of stateDiff) {
      await cheatCodes.store(contracts.rollup, BigInt(slot), BigInt(value));
    }
  }
}

/** Returns the AZTEC of an address, apart from what it can collect. */
export async function getTokens({ publicClient, contracts }: RelayL1, owner: EthAddress): Promise<bigint> {
  const vault = contracts.vault.toString();
  const token = await publicClient.readContract({ address: vault, abi: RELAY_VAULT_ABI, functionName: 'AZTEC' });
  return publicClient.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [owner.toString()],
  });
}
