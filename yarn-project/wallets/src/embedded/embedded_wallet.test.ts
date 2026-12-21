import { NO_FROM } from '@aztec-labs/aztec.js/account';
import type { Aliased } from '@aztec-labs/aztec.js/wallet';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { type PXE, createPXE, getPXEConfig } from '@aztec-labs/pxe/server';
import { FunctionCall, FunctionSelector, FunctionType } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { NodeInfo } from '@aztec-labs/stdlib/contract';
import { Gas, GasFees } from '@aztec-labs/stdlib/gas';
import { type AztecNode, createAztecNodeClient } from '@aztec-labs/stdlib/interfaces/client';
import { PrivateCircuitPublicInputs, PrivateKernelTailCircuitPublicInputs } from '@aztec-labs/stdlib/kernel';
import {
  ExecutionPayload,
  PrivateCallExecutionResult,
  PrivateExecutionResult,
  TxSimulationResult,
} from '@aztec-labs/stdlib/tx';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Buffer } from 'buffer';

import type { AccountContractsProvider } from './account-contract-providers/types.js';
import { EmbeddedWallet } from './embedded_wallet.js';
import type { WalletDB } from './wallet_db.js';

describe('EmbeddedWallet', () => {
  let pxe: PXE;
  let wallet: TestWallet;
  let simulateTx: jest.SpiedFunction<PXE['simulateTx']>;
  let proveTx: jest.SpiedFunction<PXE['proveTx']>;
  let getPredictedMinFees: jest.SpiedFunction<AztecNode['getPredictedMinFees']>;
  let getNodeInfo: jest.SpiedFunction<AztecNode['getNodeInfo']>;

  beforeEach(async () => {
    const node = createAztecNodeClient('http://node.invalid', {
      fetch: () => Promise.reject(new Error('Unexpected call to the node')),
    });
    getPredictedMinFees = jest.spyOn(node, 'getPredictedMinFees');
    getNodeInfo = jest.spyOn(node, 'getNodeInfo').mockResolvedValue(makeNodeInfo({ daGas: 1, l2Gas: 1 }));
    jest.spyOn(node, 'getBlock').mockResolvedValue(undefined);

    pxe = await createPXE(node, getPXEConfig(), {
      loggers: {},
      store: await openTmpStore('embedded-wallet-test'),
      preloadedContractsProvider: { getPreloadedContracts: () => Promise.resolve([]) },
    });
    simulateTx = jest.spyOn(pxe, 'simulateTx');
    proveTx = jest.spyOn(pxe, 'proveTx');
    jest.spyOn(pxe, 'sync').mockResolvedValue(undefined);

    wallet = new TestWallet(pxe, node, {} as WalletDB, {} as AccountContractsProvider);
  });

  afterEach(async () => {
    await pxe.stop();
  });

  describe('sendTx', () => {
    it('passes sendMessagesAs as senderForTags and includes it in scopes for PXE simulation', async () => {
      getPredictedMinFees.mockResolvedValue([new GasFees(2, 2)]);
      getNodeInfo.mockResolvedValue(makeNodeInfo({ daGas: 117_668, l2Gas: 6_540_000 }));
      simulateTx.mockResolvedValue(makeMinimalSimResult());
      proveTx.mockRejectedValue(new Error('stop-at-prove'));

      const sendMessagesAs = await AztecAddress.random();
      const call = FunctionCall.from({
        name: 'test',
        to: await AztecAddress.random(),
        selector: FunctionSelector.random(),
        type: FunctionType.PRIVATE,
        hideMsgSender: false,
        isStatic: false,
        args: [],
      });
      const payload = new ExecutionPayload([call], [], []);

      await expect(wallet.sendTx(payload, { from: NO_FROM, sendMessagesAs })).rejects.toThrow('stop-at-prove');

      expect(simulateTx).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          senderForTags: sendMessagesAs,
          scopes: expect.arrayContaining([sendMessagesAs]),
        }),
      );
    });

    it('rejects caller-provided gas limits above the network admission limit', async () => {
      getPredictedMinFees.mockResolvedValue([new GasFees(2, 2)]);
      getNodeInfo.mockResolvedValue(makeNodeInfo({ daGas: 1000, l2Gas: 2000 }));
      simulateTx.mockResolvedValue(makeMinimalSimResult());
      proveTx.mockRejectedValue(new Error('stop-at-prove'));

      const call = FunctionCall.from({
        name: 'test',
        to: await AztecAddress.random(),
        selector: FunctionSelector.random(),
        type: FunctionType.PRIVATE,
        hideMsgSender: false,
        isStatic: false,
        args: [],
      });
      const payload = new ExecutionPayload([call], [], []);

      await expect(
        wallet.sendTx(payload, {
          from: NO_FROM,
          fee: { gasSettings: { gasLimits: Gas.from({ daGas: 5000, l2Gas: 2000 }) } },
        }),
      ).rejects.toThrow('Declared DA gas limit (5000) exceeds the maximum this network allows per tx (1000)');
    });
  });
});

class TestWallet extends EmbeddedWallet {
  override getAccounts(): Promise<Aliased<AztecAddress>[]> {
    return Promise.resolve([]);
  }
}

/** Info of a node that admits txs declaring up to `gas`. */
function makeNodeInfo(gas: NodeInfo['txsLimits']['gas']): NodeInfo {
  return {
    nodeVersion: 'test',
    l1ChainId: 1,
    rollupVersion: 1,
    enr: undefined,
    l1ContractAddresses: {
      rollupAddress: EthAddress.random(),
      registryAddress: EthAddress.random(),
      inboxAddress: EthAddress.random(),
      outboxAddress: EthAddress.random(),
      feeJuiceAddress: EthAddress.random(),
      feeJuicePortalAddress: EthAddress.random(),
      coinIssuerAddress: EthAddress.random(),
      rewardDistributorAddress: EthAddress.random(),
      governanceProposerAddress: EthAddress.random(),
      governanceAddress: EthAddress.random(),
      stakingAssetAddress: EthAddress.random(),
    },
    protocolContractAddresses: {
      classRegistry: AztecAddress.ZERO,
      feeJuice: AztecAddress.ZERO,
      instanceRegistry: AztecAddress.ZERO,
      multiCallEntrypoint: AztecAddress.ZERO,
    },
    realProofs: false,
    txsLimits: { gas },
  };
}

function makeMinimalSimResult(): TxSimulationResult {
  const entrypoint = PrivateCallExecutionResult.from({
    acir: Buffer.alloc(0),
    vk: Buffer.alloc(0),
    partialWitness: new Map(),
    publicInputs: PrivateCircuitPublicInputs.empty(),
    newNotes: [],
    noteHashNullifierCounterMap: new Map(),
    returnValues: [],
    offchainEffects: [],
    taggingIndexRanges: [],
    nestedExecutionResults: [],
    contractClassLogs: [],
  });
  const privateResult = new PrivateExecutionResult(entrypoint, Fr.zero(), []);
  return new TxSimulationResult(privateResult, PrivateKernelTailCircuitPublicInputs.empty());
}
