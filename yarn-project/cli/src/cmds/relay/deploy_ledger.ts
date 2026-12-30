import { TxStatus } from '@aztec-labs/aztec.js/tx';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn } from '@aztec-labs/foundation/log';
import { verifyRelayDeployment } from '@aztec-labs/relay-deployment';
import { assertNodeOfRollup, deployRelayLedger, getRelayRelease } from '@aztec-labs/relay-deployment/ledger';

import { withL2Account } from './l2_account.js';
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

    await withL2Account(node, { secretKey, sponsoredFpc }, async (wallet, from, fee) => {
      log(`Deploying the ledger ${manifest.ledger} from account ${from}. Run this again if it stops.`);
      const wait = { timeout: INCLUSION_TIMEOUT_S, waitForStatus: TxStatus.CHECKPOINTED };
      await deployRelayLedger(wallet, node, manifest, { from, fee, wait });
    });
    await verifyDeployed();
  });
}
