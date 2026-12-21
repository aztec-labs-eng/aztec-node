import { type ContractArtifact, FunctionCall } from '@aztec-labs/aztec.js/abi';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { ContractInstanceWithAddress } from '@aztec-labs/aztec.js/contracts';
import type { FeePaymentMethod } from '@aztec-labs/aztec.js/fee';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { ExecutionPayload } from '@aztec-labs/aztec.js/tx';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import type { ContractInstancePreimage } from '@aztec-labs/stdlib/contract';

import { accountFunding, prepareFeeSession } from './fees.js';
import type { FeePolicy } from './types.js';

const unexpectedCall = () => Promise.reject(new Error('Unexpected wallet call'));

describe('payment-method fee policy', () => {
  let fpc: ContractInstanceWithAddress;
  let paymentMethod: FeePaymentMethod;
  let policy: FeePolicy;
  let registered: ContractInstancePreimage[];
  // Registers contracts; any balance read or tx throws.
  let wallet: Wallet;

  beforeEach(async () => {
    fpc = { address: await AztecAddress.random() } as ContractInstanceWithAddress;
    paymentMethod = {
      getAsset: () => Promise.resolve(AztecAddress.ZERO),
      getExecutionPayload: () =>
        Promise.resolve(new ExecutionPayload([FunctionCall.empty(), FunctionCall.empty()], [], [])),
      getFeePayer: () => Promise.resolve(fpc.address),
      getGasSettings: () => undefined,
    };
    policy = { kind: 'payment-method', paymentMethod, instance: fpc, artifact: {} as ContractArtifact };
    registered = [];
    wallet = {
      getPrivateEvents: unexpectedCall,
      getChainInfo: unexpectedCall,
      getContractMetadata: unexpectedCall,
      getContractClassMetadata: unexpectedCall,
      registerSender: unexpectedCall,
      getAddressBook: unexpectedCall,
      getAccounts: unexpectedCall,
      registerContract: instance => {
        registered.push(instance);
        return Promise.resolve();
      },
      registerContractClass: unexpectedCall,
      simulateTx: unexpectedCall,
      executeUtility: unexpectedCall,
      profileTx: unexpectedCall,
      sendTx: unexpectedCall,
      createAuthWit: unexpectedCall,
      requestCapabilities: unexpectedCall,
      batch: unexpectedCall,
    };
  });

  // Under `fee-juice` an account that sends txs reads its balance and is bridged a top-up when short. Here the
  // payment method pays its fees, so the account needs no Fee Juice: the wallet stub throws on a balance read.
  it('does not fund an account that its payment method pays for', async () => {
    const account = await AztecAddress.random();
    const hasPendingTxs = true;
    await expect(accountFunding(policy, wallet, account, hasPendingTxs)).resolves.toEqual({ kind: 'payment-method' });
  });

  const prepareSession = (address: AztecAddress) =>
    prepareFeeSession({
      local: false,
      node: {} as AztecNode,
      wallet,
      accounts: [{ address, policy, funding: { kind: 'payment-method' } }],
      state: { addresses: {}, pendingClaims: {} },
      persist: () => {},
      reporter: {},
    });

  it('registers the paying contract and pays every tx with the method', async () => {
    const address = await AztecAddress.random();
    const session = await prepareSession(address);

    expect(registered).toEqual([fpc]);
    expect(session.next(address).fee).toEqual({ paymentMethod });
    expect(session.next(address).fee).toEqual({ paymentMethod });
    expect(session.hasPendingClaim(address)).toBe(false);
  });

  it("counts the method's calls when sizing a batch", async () => {
    const address = await AztecAddress.random();
    const session = await prepareSession(address);

    await expect(session.feeCallCount(address)).resolves.toBe(2);
  });
});
