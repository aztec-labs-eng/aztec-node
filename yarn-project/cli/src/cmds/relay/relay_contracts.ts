import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { LogFn, Logger } from '@aztec-labs/foundation/log';
import {
  RelayDeploymentError,
  deployProofForwarder,
  deployRelayContracts,
  deploySubmissionGuard,
  findKnownDeployment,
  prepareRelayDeployment,
  readRelayDeployment,
  verifyRelayDeployment,
} from '@aztec-labs/relay-deployment';
import { getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import { type RelayFactoryKind, type RelayManifest, serializeRelayManifest } from '@aztec-labs/relay-lib';

import {
  type SignerOptions,
  createManifestFile,
  createNodeClient,
  getLedgerArtifactPath,
  getReadingClient,
  getReleaseProtocol,
  getSigningClient,
  readManifestFile,
  reportChecks,
  saveLedgerArtifact,
  updateManifestFile,
  withSafeErrors,
} from './shared.js';

type PrepareOptions = {
  l1RpcUrls: string[];
  chainId: number;
  factoryKind: RelayFactoryKind;
  rollup: EthAddress;
  rollupVersion?: number;
  governance: EthAddress;
  registry?: EthAddress;
  manifest: string;
  log: LogFn;
};

/** Computes the addresses of a deployment and saves its manifest. */
export function prepare({ l1RpcUrls, chainId, manifest: path, log, ...target }: PrepareOptions): Promise<void> {
  return withSafeErrors(async () => {
    const client = await getReadingClient(l1RpcUrls, chainId);
    const actualChainId = await client.getChainId();
    if (actualChainId !== chainId) {
      throw new RelayDeploymentError('wrong_manifest', `The RPC is for L1 chain ${actualChainId} and not ${chainId}.`);
    }
    const manifest = await prepareRelayDeployment(
      client,
      { ...target, protocol: getReleaseProtocol() },
      await getRelayRelease(),
    );
    await createManifestFile(path, manifest);
    await saveLedgerArtifact(path, manifest);
    log(serializeRelayManifest(manifest));
    log(
      `Saved to ${path}, with the compiled ledger in ${getLedgerArtifactPath(path)}. ${describeFactory(manifest)} Nothing ` +
        `is deployed yet. Check the rollup and the governance, since they can never be changed, and keep a copy of both ` +
        `files. Then run \`aztec relay-contracts deploy\` soon: anyone who deploys with the same factory before takes ` +
        `the addresses, and then you have to prepare again.`,
    );
  });
}

type DeployOptions = SignerOptions & {
  l1RpcUrls: string[];
  manifest: string;
  log: LogFn;
  debugLogger: Logger;
};

/** Deploys the L1 contracts of a manifest, or goes on with their deployment. */
export function deploy({ l1RpcUrls, manifest: path, log, debugLogger, ...signer }: DeployOptions): Promise<void> {
  return withSafeErrors(async () => {
    const manifest = await readManifestFile(path);
    const client = getSigningClient(l1RpcUrls, manifest.l1ChainId, signer);
    log(describeFactory(manifest));
    await saveLedgerArtifact(path, manifest);
    const deployed = await deployRelayContracts(client, manifest, await getRelayRelease(), { log: debugLogger });
    const { transaction, oxideAdapter } = deployed;
    log(serializeRelayManifest(await updateManifestFile(path, manifest, { transaction, oxideAdapter })));
    log(
      `The L1 contracts are deployed, and ${path} has their transaction. Once it is final, run \`aztec relay-contracts ` +
        `verify --new\`, and do what it lists. Do not send any funds before the ledger is deployed too.`,
    );
  });
}

/** Deploys the proof forwarder of a manifest, if it is not there. */
export function deployForwarder({ l1RpcUrls, manifest: path, log, debugLogger, ...signer }: DeployOptions) {
  return withSafeErrors(async () => {
    const manifest = await readManifestFile(path);
    const client = getSigningClient(l1RpcUrls, manifest.l1ChainId, signer);
    log(describeFactory(manifest));
    const release = await getRelayRelease();
    const { proofForwarder } = await deployProofForwarder(client, manifest, release, { log: debugLogger });
    await updateManifestFile(path, manifest, { proofForwarder });
    log(`The proof forwarder is ${proofForwarder}. It is in ${path} too.`);
  });
}

/** Deploys the submission guard of a manifest, if it is not there. */
export function deployGuard({ l1RpcUrls, manifest: path, log, debugLogger, ...signer }: DeployOptions) {
  return withSafeErrors(async () => {
    const manifest = await readManifestFile(path);
    const client = getSigningClient(l1RpcUrls, manifest.l1ChainId, signer);
    log(describeFactory(manifest));
    const release = await getRelayRelease();
    const { submissionGuard } = await deploySubmissionGuard(client, manifest, release, { log: debugLogger });
    await updateManifestFile(path, manifest, { submissionGuard });
    log(`The submission guard is ${submissionGuard}. It is in ${path} too.`);
  });
}

/** Says which factory a manifest is for, so that nobody takes a deployment for tests for a real one. */
function describeFactory({ factoryKind, factory, deploymentIndex }: RelayManifest): string {
  const use = factoryKind === 'development' ? 'only for tests and experiments' : 'for real use';
  return `It is deployment ${deploymentIndex} of the ${factoryKind.toUpperCase()} factory, ${factory}, ${use}.`;
}

type VerifyOptions = {
  l1RpcUrls: string[];
  nodeUrl?: string;
  registry?: EthAddress;
  manifest?: string;
  vault?: EthAddress;
  fromBlock?: bigint;
  isNew?: boolean;
  json?: boolean;
  log: LogFn;
};

/** Checks a deployment, given its manifest or its vault. */
export function verify({ l1RpcUrls, nodeUrl, manifest: path, vault, fromBlock, log, json, ...options }: VerifyOptions) {
  return withSafeErrors(async () => {
    const client = await getReadingClient(l1RpcUrls);
    const release = await getRelayRelease();
    let manifest = path !== undefined ? await readManifestFile(path) : undefined;
    let isManifestFromChain = false;
    if (!manifest) {
      if (!vault) {
        throw new Error('Pass the manifest of the deployment, or the address of its vault.');
      }
      manifest = findKnownDeployment(await client.getChainId(), vault);
      if (!manifest) {
        if (fromBlock === undefined) {
          throw new Error(
            `This release does not know the vault ${vault}. Pass an L1 block from before its deployment.`,
          );
        }
        isManifestFromChain = true;
        manifest = await readRelayDeployment(client, vault, release, fromBlock);
      }
    }
    const node = nodeUrl ? createNodeClient(nodeUrl) : undefined;
    const checks = await verifyRelayDeployment(client, manifest, release, {
      ...options,
      node,
      protocol: getReleaseProtocol(),
      isManifestFromChain,
    });
    reportChecks(checks, log, json);
  });
}
