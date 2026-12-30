import { TxHash, type TxReceipt } from '@aztec-labs/aztec.js/tx';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type RelayManifest, getLedgerInstance } from '@aztec-labs/relay-lib';
import { makeRelayManifest } from '@aztec-labs/relay-lib/test';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import {
  type NodeInfo,
  computeContractAddressFromInstance,
  getContractClassFromArtifact,
} from '@aztec-labs/stdlib/contract';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { type MockProxy, mock } from 'jest-mock-extended';

import { deployRelayLedger, getRelayRelease, parseLedgerArtifact, serializeLedgerArtifact } from './ledger.js';
import { makeLedgerInstance } from './prepare.js';

describe('relay ledger deployment', () => {
  let manifest: RelayManifest;
  let wallet: MockProxy<Wallet>;
  let node: MockProxy<AztecNode>;
  let from: AztecAddress;

  beforeEach(async () => {
    const { release, ledgerClassId } = await getRelayRelease();
    const { vault, deploymentIndex } = await makeRelayManifest();
    const ledgerInstance = makeLedgerInstance(vault, ledgerClassId);
    const ledger = await computeContractAddressFromInstance(ledgerInstance);
    manifest = await makeRelayManifest({ deploymentIndex, release, ledger, ledgerInstance });
    from = await AztecAddress.random();

    wallet = mock<Wallet>();
    wallet.getContractClassMetadata.mockResolvedValue({
      isArtifactRegistered: true,
      isContractClassPubliclyRegistered: false,
    });
    wallet.sendTx.mockResolvedValue({
      receipt: mock<TxReceipt>({ txHash: TxHash.random() }),
      offchainEffects: [],
      offchainMessages: [],
    });
    node = mock<AztecNode>();
    node.getContract.mockResolvedValue(undefined);
    setNodeRollup(manifest.rollup);
  });

  const setNodeRollup = (rollupAddress: EthAddress) =>
    node.getNodeInfo.mockResolvedValue({
      l1ChainId: manifest.l1ChainId,
      rollupVersion: manifest.rollupVersion,
      l1ContractAddresses: { rollupAddress },
    } as NodeInfo);

  it('deploys the instance of the manifest, for its vault', async () => {
    const { address } = await deployRelayLedger(wallet, node, manifest, { from });
    expect(address).toEqual(manifest.ledger);
    const [[payload]] = wallet.sendTx.mock.calls;
    // One call publishes the class, and the other one the instance.
    expect(payload.calls).toHaveLength(2);
    expect(payload.calls[1].args).toContainEqual(manifest.vault.toField());
  });

  it('can be kept with its manifest, and is rejected for the one of another class', async () => {
    const saved = serializeLedgerArtifact();
    const { id } = await getContractClassFromArtifact(await parseLedgerArtifact(saved, manifest));
    expect(id).toEqual(manifest.ledgerInstance.originalContractClassId);
    const ledgerInstance = makeLedgerInstance(manifest.vault, Fr.random());
    await expect(parseLedgerArtifact(saved, { ...manifest, ledgerInstance })).rejects.toMatchObject({
      reason: 'wrong_manifest',
    });
  });

  it('does not send anything if the ledger is there', async () => {
    node.getContract.mockResolvedValue(getLedgerInstance(manifest));
    expect((await deployRelayLedger(wallet, node, manifest, { from })).address).toEqual(manifest.ledger);
    expect(wallet.sendTx).not.toHaveBeenCalled();
  });

  it('does not deploy to another rollup', async () => {
    setNodeRollup(EthAddress.random());
    await expect(deployRelayLedger(wallet, node, manifest, { from })).rejects.toMatchObject({ reason: 'wrong_rollup' });
    expect(wallet.sendTx).not.toHaveBeenCalled();
  });

  it('does not deploy another class of the ledger', async () => {
    const ledgerInstance = makeLedgerInstance(manifest.vault, Fr.random());
    const ledger = await computeContractAddressFromInstance(ledgerInstance);
    await expect(
      deployRelayLedger(wallet, node, { ...manifest, ledger, ledgerInstance }, { from }),
    ).rejects.toMatchObject({ reason: 'wrong_manifest' });
    expect(wallet.sendTx).not.toHaveBeenCalled();
  });
});
