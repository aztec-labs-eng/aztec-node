import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import {
  Contract,
  type ContractFunctionInteraction,
  type InteractionFeeOptions,
  type SendInteractionOptions,
} from '@aztec-labs/aztec.js/contracts';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import type { Logger } from '@aztec-labs/foundation/log';
import { RelayLedgerContractArtifact } from '@aztec-labs/noir-contracts.js/RelayLedger';
import {
  type RelayDeployment,
  type RelayManifest,
  type RelayPriorityFeeOptions,
  type RelayPriorityFeeSettings,
  type UnsignedL1Call,
  assertLedgerAddress,
  assertRelayManifest,
  computeRelayDomain,
  getLedgerInstance,
  getRelayDeployment,
  resolveRelayPriorityFeeSettings,
  toRelayDeployment,
} from '@aztec-labs/relay-lib';
import { checkRelayClients } from '@aztec-labs/relay-lib/client';
import type { ContractArtifact } from '@aztec-labs/stdlib/abi';
import type { BlockTag } from '@aztec-labs/stdlib/block';
import { getContractClassFromArtifact } from '@aztec-labs/stdlib/contract';
import type { TransactionReceipt } from 'viem';

import { RelayClientError } from './errors.js';
import { type RelayL1Wallet, sendCall } from './l1_transactions.js';

/** The L2 account that sends a transaction, and how it pays for it. */
export type L2Sender = {
  from: AztecAddress;
  fee?: InteractionFeeOptions;
};

/**
 * Sends the transactions that do no harm if they are sent twice: approvals, settlements, and the push and the delivery of
 * credits. It never gets a deposit, which the client only sends once its signed bytes are saved. See `save` in
 * `FundingOptions`.
 * Replace it to keep a journal of them, for example. The names tell what each transaction does.
 */
export type RelaySenders = {
  /** Sends a call to L1 and waits until a block has it. */
  sendL1(name: string, call: UnsignedL1Call): Promise<TransactionReceipt>;
  /** Sends a transaction to L2 and waits until a checkpoint has it. */
  sendL2(name: string, interaction: ContractFunctionInteraction, sender: L2Sender): Promise<unknown>;
};

/** What a client of a relay deployment is made with. */
export type RelayClientOptions = {
  node: AztecNode;
  /** A viem client of the L1 chain, with its public actions. It needs an account to send transactions. */
  l1Client: RelayL1Wallet;
  /** The wallet of the app on L2. Without it, the client only reads L2. */
  wallet?: Wallet;
  /**
   * The chain tip that the wallet reads, which is where credits have to be to deliver them. By default `checkpointed`,
   * which also works for wallets that read proposed blocks. Pass `proven` for a wallet that only reads those.
   */
  chainTip?: Extract<BlockTag, 'checkpointed' | 'proven' | 'finalized' | 'latest'>;
  /** The compiled ledger, if it is not the one that comes with this release. */
  ledgerArtifact?: ContractArtifact;
  senders?: Partial<RelaySenders>;
  /** How often to look when waiting for something. */
  pollingIntervalMs?: number;
  /**
   * Overrides how execution priority fees are estimated from recent L1 fee history. Quotes only use
   * `getSuggestedRelayPrices` from the node when the node used matching settings; otherwise they read L1 directly.
   */
  priorityFee?: RelayPriorityFeeOptions;
  /** Optional logger for warnings when L1 `eth_feeHistory` falls back to the RPC suggestion. */
  log?: Pick<Logger, 'warn'>;
} & (
  | {
      /** The release of the contracts, such as `6.3.0`, to use its known deployment on the rollup of the node. */
      release: string;
    }
  | {
      /** The manifest of a deployment that this release does not know. Its contracts have to be verified before. */
      manifest: RelayManifest;
    }
);

/** What all the actions of a client share. */
export type RelayClientContext = {
  node: AztecNode;
  l1: RelayL1Wallet;
  manifest: RelayManifest;
  deployment: RelayDeployment;
  /** Undefined without a wallet. */
  ledger?: Contract;
  chainTip: NonNullable<RelayClientOptions['chainTip']>;
  senders: RelaySenders;
  pollingIntervalMs: number;
  priorityFee: RelayPriorityFeeSettings;
  log?: Pick<Logger, 'warn'>;
};

const DEFAULT_POLLING_INTERVAL_MS = 1000;

/** Finds a deployment, checks that everything is of it, and registers its ledger in the wallet. */
export async function createContext(options: RelayClientOptions): Promise<RelayClientContext> {
  const { node, l1Client: l1, wallet, ledgerArtifact = RelayLedgerContractArtifact, senders, log } = options;
  const priorityFee = resolveRelayPriorityFeeSettings(options.priorityFee);
  const manifest = 'manifest' in options ? options.manifest : await findManifest(node, options.release);
  assertRelayManifest(manifest);
  await assertLedgerAddress(manifest);
  const deployment = toRelayDeployment(manifest);
  const { rollup } = await checkRelayClients(deployment, { l1, node });
  if (!rollup.equals(manifest.rollup)) {
    throw new RelayClientError(
      'wrong_deployment',
      `The vault ${manifest.vault} is for rollup ${rollup}, and its manifest is for ${manifest.rollup}.`,
    );
  }
  return {
    node,
    l1,
    manifest,
    deployment,
    ledger: wallet && (await registerLedger(wallet, manifest, ledgerArtifact)),
    chainTip: options.chainTip ?? 'checkpointed',
    senders: {
      sendL1: (_name, call) => sendCall(l1, call),
      sendL2: (_name, interaction, sender) => interaction.send(sender satisfies SendInteractionOptions),
      ...senders,
    },
    pollingIntervalMs: options.pollingIntervalMs ?? DEFAULT_POLLING_INTERVAL_MS,
    priorityFee,
    log,
  };
}

/** Fails if something that was saved is of another deployment than the one of a client. */
export function assertDeployment({ deployment }: RelayClientContext, other: RelayDeployment): void {
  if (!computeRelayDomain(other).equals(computeRelayDomain(deployment))) {
    throw new RelayClientError(
      'wrong_deployment',
      `The record is of the deployment with vault ${other.vault}, and the client of the one with ${deployment.vault}.`,
    );
  }
}

/** Fails if a client was made without a wallet, or nobody says which of its accounts sends. */
export function requireL2({ ledger }: RelayClientContext, from: AztecAddress | undefined): Contract {
  if (!ledger || !from) {
    throw new RelayClientError('no_l2_account', 'This needs a client with a wallet, and the account that sends it.');
  }
  return ledger;
}

async function findManifest(node: AztecNode, release: string): Promise<RelayManifest> {
  const { l1ChainId, rollupVersion, l1ContractAddresses } = await node.getNodeInfo();
  return getRelayDeployment({ l1ChainId, rollup: l1ContractAddresses.rollupAddress, rollupVersion, release });
}

async function registerLedger(wallet: Wallet, manifest: RelayManifest, artifact: ContractArtifact): Promise<Contract> {
  const { chainId, version } = await wallet.getChainInfo();
  if (chainId.toBigInt() !== BigInt(manifest.l1ChainId) || version.toBigInt() !== BigInt(manifest.rollupVersion)) {
    throw new RelayClientError(
      'wrong_deployment',
      `The wallet is for rollup version ${version.toBigInt()} on L1 chain ${chainId.toBigInt()}, and the deployment is ` +
        `for version ${manifest.rollupVersion} on ${manifest.l1ChainId}.`,
    );
  }
  const { id } = await getContractClassFromArtifact(artifact);
  const { originalContractClassId } = manifest.ledgerInstance;
  if (!id.equals(originalContractClassId)) {
    throw new RelayClientError(
      'wrong_deployment',
      `The compiled ledger has class ${id}, and the one of the deployment has ${originalContractClassId}. Use the ` +
        `packages of release ${manifest.release}, or pass its artifact.`,
    );
  }
  await wallet.registerContract(getLedgerInstance(manifest), artifact);
  return Contract.at(manifest.ledger, artifact, wallet);
}
