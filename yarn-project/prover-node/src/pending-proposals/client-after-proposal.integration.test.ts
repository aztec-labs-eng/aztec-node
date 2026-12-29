import { getPublicClient } from '@aztec-labs/ethereum/client';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { L1TxNotApprovedError, createL1TxUtils } from '@aztec-labs/ethereum/l1-tx-utils';
import type { BundleTarget } from '@aztec-labs/ethereum/private-bundles';
import { FakeBundleBuilder, signBundleTransaction } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { getNestedErrorData } from '@aztec-labs/ethereum/utils';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { deployProofForwarder } from '@aztec-labs/relay-deployment';
import { TEST_RELEASE, deployRelayForTests } from '@aztec-labs/relay-deployment/test';
import { RELAY_PROOF_FORWARDER_ABI } from '@aztec-labs/relay-lib';
import { jest } from '@jest/globals';
import { type Hex, decodeErrorResult, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { getProverNodeConfigFromEnv } from '../config.js';
import { FORWARDER_RESERVED_GAS } from '../gas_constants.js';
import { ProverNodePublisher } from '../prover-node-publisher.js';
import { RollupWithCheckpoints } from '../test/rollup_with_checkpoints.js';
import { createClientAfterProposal } from './client-after-proposal.js';
import type { PendingProposal } from './pending-proposal.js';

/** Code that returns zero, as a verifier does with a wrong proof. */
const RETURN_FALSE = '0x60206000f3';
/** Code that returns whether it has more than 8M gas. */
const NEEDS_MUCH_GAS = '0x5a627a12001060005260206000f3';
const SLOT_SECONDS = 12n;

jest.setTimeout(180_000);

describe('a proof after a proposal that L1 does not have', () => {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);

  let chain: RollupWithCheckpoints;
  let forwarder: EthAddress;
  let snapshot: Hex;
  let publisher: ProverNodePublisher;
  let l1Client: ExtendedViemWalletClient;
  let proposal: PendingProposal;
  let forget: () => void;
  let target: BundleTarget;

  beforeAll(async () => {
    chain = await RollupWithCheckpoints.start(2);
    const manifest = await deployRelayForTests(chain.client, { rollup: chain.rollupAddress });
    ({ proofForwarder: forwarder = EthAddress.ZERO } = await deployProofForwarder(
      chain.client,
      manifest,
      TEST_RELEASE,
    ));
    await chain.cheatCodes.setBalance(EthAddress.fromString(account.address), parseEther('10'));
    l1Client = createExtendedL1Client([chain.rpcUrl], key, foundry);
    publisher = new ProverNodePublisher(getProverNodeConfigFromEnv(), {
      rollupContract: chain.rollup,
      l1TxUtils: createL1TxUtils(l1Client, chain),
      relayProofForwarder: { check: () => Promise.resolve({ forwarder }) },
    });
  });

  afterAll(() => chain?.stop());

  beforeEach(async () => {
    snapshot = await chain.cheatCodes.rpcCall('evm_snapshot', []);
    ({ proposal, forget } = await chain.signProposal());
    const { number, hash, timestamp } = await chain.client.getBlock();
    target = { number: number + 1n, timestamp: timestamp + SLOT_SECONDS, parent: { number, hash } };
  });

  afterEach(async () => {
    forget();
    await chain.cheatCodes.setAutomine(true, { silent: true });
    await chain.cheatCodes.rpcCall('evm_revert', [snapshot]);
  });

  const makeProof = async () => ({
    ...(await chain.makeProof(3, EthAddress.random())),
    pendingProposal: { proposal, isPending: () => Promise.resolve(true) },
    discretionary: { approveCost: () => Promise.resolve({ minimumNew: 3 }), isAbandoned: () => false },
  });

  const prepare = async (block = target) => publisher.prepareEpochProof(await makeProof(), block);

  it('works in the block of the proposal as it was prepared', async () => {
    const prepared = await prepare();
    if (prepared === 'already-submitted') {
      throw new Error('There is no proof yet');
    }
    expect(prepared).toMatchObject({ to: forwarder.toString(), recordsProof: true, minimumNew: 3 });

    const { cheatCodes, rpcUrl, rollup } = chain;
    const { to, data, gasLimit } = prepared;
    const fees = { maxFeePerGas: proposal.maxFeePerGas, maxPriorityFeePerGas: proposal.maxPriorityFeePerGas / 2n };
    const proof = await signBundleTransaction(account, { nonce: 0, to, data, gas: gasLimit, ...fees });
    const client = getPublicClient({ l1RpcUrls: [rpcUrl], l1ChainId: foundry.id });
    const builder = await FakeBundleBuilder.start({ client, cheatCodes });
    await cheatCodes.setAutomine(false, { silent: true });
    await cheatCodes.setNextBlockTimestamp(Number(target.timestamp));
    await expect(builder.mine(proposal.serializedTransaction, proof.serializedTransaction)).resolves.toEqual([
      'success',
      'success',
    ]);
    await builder.stop();
    await expect(rollup.getProvenCheckpointNumber()).resolves.toEqual(CheckpointNumber(3));
  });

  it('has a gas limit with all that the forwarder keeps, after two simulations of the proof', async () => {
    const request = jest.spyOn(l1Client, 'request');
    const prepared = await prepare();
    const simulated = request.mock.calls
      .map(call => JSON.stringify(call))
      .filter(call => call.includes('eth_simulateV1') && call.includes(`"to":"${forwarder}"`));
    request.mockRestore();
    expect(simulated).toHaveLength(2);
    if (prepared === 'already-submitted') {
      throw new Error('There is no proof yet');
    }

    const { to, data } = prepared;
    const after = createClientAfterProposal(chain.client, proposal, target);
    const tooLittle = after.call({ account: account.address, to, data, gas: FORWARDER_RESERVED_GAS });
    const error = await tooLittle.then(
      () => undefined,
      err => decodeErrorResult({ abi: RELAY_PROOF_FORWARDER_ABI, data: getNestedErrorData(err)! }),
    );
    expect(error).toMatchObject({
      errorName: 'RelayProofForwarder__NotEnoughGas',
      args: [expect.anything(), FORWARDER_RESERVED_GAS],
    });
  });

  it('is not prepared if it needs a higher limit than that', async () => {
    await chain.cheatCodes.etch(await chain.getVerifier(), NEEDS_MUCH_GAS);
    await expect(prepare()).rejects.toThrow(L1TxNotApprovedError);
  });

  it('cannot be prepared without the proposal', async () => {
    const { pendingProposal: _, ...proof } = await makeProof();
    await expect(publisher.prepareEpochProof(proof, target)).rejects.toThrow('proposed checkpoint is 2');
  });

  it('never goes the ordinary way', async () => {
    await expect(publisher.submitEpochProof(await makeProof())).rejects.toThrow('private bundle');
  });

  it('is only for a proof that the prover does not have to send', async () => {
    const { discretionary: _, ...mandatory } = await makeProof();
    await expect(publisher.prepareEpochProof(mandatory, target)).rejects.toThrow('discretionary');
  });

  it('is not prepared if the rollup rejects it', async () => {
    await expect(prepare()).resolves.toMatchObject({ minimumNew: 3 });
    await chain.cheatCodes.etch(await chain.getVerifier(), RETURN_FALSE);
    await expect(prepare()).rejects.toThrow(L1TxNotApprovedError);
  });

  it('is not prepared if the proposal does not work in the target block', async () => {
    const { slotDuration } = await chain.rollup.getRollupConstants();
    const late = { ...target, timestamp: target.timestamp + BigInt(slotDuration) };
    await expect(prepare(late)).rejects.toThrow('it fails in the next block');
  });

  it('is not prepared if L1 has another block than the one that both follow', async () => {
    const { number } = target.parent;
    const { hash } = await chain.client.getBlock({ blockNumber: number - 1n });
    const replaced = { ...target, parent: { number, hash } };
    await expect(prepare(replaced)).rejects.toThrow('was replaced');
  });

  it('cannot take anything else from the state before the proposal', async () => {
    const { client, rollup, rollupAddress } = chain;
    const after = createClientAfterProposal(client, proposal, target);
    await expect(after.getBalance({ address: rollup.address })).rejects.toThrow('after a pending proposal');
    await expect(after.getBlock()).rejects.toThrow('after a pending proposal');
    const call = { to: rollupAddress.toString(), blockNumber: target.parent.number };
    await expect(after.call(call)).rejects.toThrow('after a pending proposal');
  });
});
