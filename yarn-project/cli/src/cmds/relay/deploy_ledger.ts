import { SponsoredFeePaymentMethod } from '@aztec-labs/aztec.js/fee/testing';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxStatus } from '@aztec-labs/aztec.js/tx';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn } from '@aztec-labs/foundation/log';
import { verifyRelayDeployment } from '@aztec-labs/relay-deployment';
import { assertNodeOfRollup, deployRelayLedger, getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import { deriveMasterMessageSigningSecretKey } from '@aztec-labs/stdlib/keys';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { getSponsoredFPC } from '../../utils/setup_contracts.js';
import {
  createNodeClient,
  getReadingClient,
  getReleaseProtocol,
  readManifestFile,
  reportChecks,
  withSafeErrors,
} from './shared.js';

const INCLUSION_TIMEOUT_S = 15 * 60;

type DeployLedgerOptions = {
  l1RpcUrls: string[];
  nodeUrl: string;
  registry?: EthAddress;
  manifest: string;
  secretKey?: string;
  sponsoredFpc?: boolean;
  log: LogFn;
};

/** Deploys the ledger of a manifest on L2 if its L1 contracts pass every check, or checks the one that is there. */
export function deployLedger(options: DeployLedgerOptions): Promise<void> {
  const { l1RpcUrls, nodeUrl, registry, manifest: path, secretKey, sponsoredFpc, log } = options;
  return withSafeErrors(async () => {
    const manifest = await readManifestFile(path);
    const release = await getRelayRelease();
    const protocol = getReleaseProtocol();
    const client = await getReadingClient(l1RpcUrls, manifest.l1ChainId);
    const node = createNodeClient(nodeUrl);
    await assertNodeOfRollup(node, manifest);

    const verifyDeployed = async () =>
      reportChecks(await verifyRelayDeployment(client, manifest, release, { registry, protocol, node }), log);
    if (await node.getContract(manifest.ledger)) {
      log(`The ledger ${manifest.ledger} is deployed already.`);
      return verifyDeployed();
    }

    reportChecks(await verifyRelayDeployment(client, manifest, release, { registry, protocol, isNew: true }), log);
    if (!secretKey) {
      log('The ledger can be deployed. Pass the secret key of an L2 account to do it.');
      return;
    }

    const secret = parseSecretKey(secretKey);
    const { realProofs } = await node.getNodeInfo();
    const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: realProofs } });
    try {
      const signingKey = deriveMasterMessageSigningSecretKey(secret);
      const { address: from } = await wallet.createSchnorrInitializerlessAccount(secret, Fr.ZERO, signingKey);
      const paymentMethod = sponsoredFpc ? await getSponsoredPayment(wallet) : undefined;
      if (!paymentMethod && (await getFeeJuiceBalance(from, node)) === 0n) {
        throw new Error(`Account ${from} has no Fee Juice. Send it some, and run this again.`);
      }
      log(`Deploying the ledger ${manifest.ledger} from account ${from}. Run this again if it stops.`);
      const wait = { timeout: INCLUSION_TIMEOUT_S, waitForStatus: TxStatus.CHECKPOINTED };
      await deployRelayLedger(wallet, node, manifest, { from, fee: { paymentMethod }, wait });
    } finally {
      await wallet.stop();
    }
    await verifyDeployed();
  });
}

async function getSponsoredPayment(wallet: EmbeddedWallet): Promise<SponsoredFeePaymentMethod> {
  const { instance, artifact } = await getSponsoredFPC();
  await wallet.registerContract(instance, artifact);
  return new SponsoredFeePaymentMethod(instance.address);
}

function parseSecretKey(secretKey: string): Fr {
  try {
    return Fr.fromHexString(secretKey);
  } catch {
    // The original error has the key.
    throw new Error('The secret key of the L2 account is not valid.');
  }
}
