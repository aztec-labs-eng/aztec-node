import { ProtocolContractAddress } from '@aztec-labs/protocol-contracts';
import { LatestStandardContractAddress, StandardContractAddress } from '@aztec-labs/standard-contracts/data';
import type { FunctionCall } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { type MockProxy, mock } from 'jest-mock-extended';

import type { ContractStore } from '../storage/contract_store/contract_store.js';
import type { ContractClassService } from './contract_class_service.js';
import { syncScope } from './helpers.js';
import { isSkipSyncContract } from './skip_sync_contracts.js';

describe('isSkipSyncContract', () => {
  it('skips the protocol contracts and every version of the standard contracts that hold no private state', () => {
    const { HandshakeRegistry: _, ...stateless } = StandardContractAddress;
    const skipped = [
      ...Object.values(ProtocolContractAddress),
      ...Object.values(stateless).flatMap(versions => Object.values(versions)),
    ];
    for (const address of skipped) {
      expect(isSkipSyncContract(address)).toBe(true);
    }
  });

  it('does not skip contracts that hold private state', async () => {
    // The handshake registry declares a note, so its private state must still be synced.
    for (const address of Object.values(StandardContractAddress.HandshakeRegistry)) {
      expect(isSkipSyncContract(address)).toBe(false);
    }
    expect(isSkipSyncContract(await AztecAddress.random())).toBe(false);
  });
});

describe('syncScope', () => {
  let contractStore: MockProxy<ContractStore>;
  let contractClassService: MockProxy<ContractClassService>;
  let utilityExecutor: jest.Mock<(call: FunctionCall, scopes: AztecAddress[]) => Promise<void>>;

  beforeEach(() => {
    contractStore = mock<ContractStore>();
    contractClassService = mock<ContractClassService>();
    utilityExecutor = jest.fn<(call: FunctionCall, scopes: AztecAddress[]) => Promise<void>>();
  });

  it('does not run sync_state for a skipped contract', async () => {
    await syncScope(
      LatestStandardContractAddress.MultiCallEntrypoint,
      contractStore,
      contractClassService,
      mock<BlockHeader>(),
      utilityExecutor,
      await AztecAddress.random(),
    );

    expect(contractClassService.getCurrentClassId).not.toHaveBeenCalled();
    expect(utilityExecutor).not.toHaveBeenCalled();
  });
});
