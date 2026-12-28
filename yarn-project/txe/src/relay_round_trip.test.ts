import { FeeAssetHandlerAbi } from '@aztec-foundation/l1-artifacts/FeeAssetHandlerAbi';
import { TestERC20Abi } from '@aztec-foundation/l1-artifacts/TestERC20Abi';

import { AztecNodeService } from '@aztec-labs/aztec-node';
import { MAX_PROCESSABLE_DA_GAS_PER_CHECKPOINT, MAX_PROCESSABLE_L2_GAS } from '@aztec-labs/constants';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { InboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { type Anvil, EthCheatCodes, RollupCheatCodes, describeWithAnvil, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { BlockNumber, CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { timesAsync } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { hexToBuffer } from '@aztec-labs/foundation/string';
import { DateProvider } from '@aztec-labs/foundation/timer';
import {
  RelayExecutorAbi,
  RelayPortalMockAbi,
  RelayPortalMockBytecode,
  RelayResolverMockAbi,
  RelayResolverMockBytecode,
  RelayTargetMockAbi,
  RelayTargetMockBytecode,
  RelayVaultAbi,
} from '@aztec-labs/l1-contracts.js';
import { RelayLedgerContractArtifact } from '@aztec-labs/noir-contracts.js/RelayLedger';
import { RelayAppTestContractArtifact } from '@aztec-labs/noir-test-contracts.js/RelayAppTest';
import { ContractStore } from '@aztec-labs/pxe/server';
import { Option } from '@aztec-labs/pxe/simulator';
import { getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import { deployRelayForTests } from '@aztec-labs/relay-deployment/test';
import {
  type BuiltRelayRequest,
  type ExecutionTerms,
  type OutboxWitness,
  RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1,
  type RelayDeployment,
  type RelayRequestContext,
  type RelayRequestFacts,
  type RelayRequestRecord,
  buildFinalizeWithdrawalRequest,
  buildProofRequest,
  buildRelayCall,
  buildResolverRequest,
  buildRetryRequest,
  buildSettlementItem,
  buildVanillaRequest,
  computeCost,
  computeMaxCost,
  computeRelayRequestId,
  computeRequiredGasLimit,
  computeReservation,
  computeWithdrawalMessage,
  createRelayRequestRecord,
  createRelayWithdrawalRecord,
  decodeRequestPayload,
  decodeResolverResult,
  encodeExecuteCalldata,
  encodeFinalizeWithdrawal,
  encodePushCredits,
  encodeResolverCalldata,
  encodeSettle,
  findDebitCalls,
  findIssuedRequests,
  findPayloadFields,
  findSentCredits,
  findSettledRequest,
  getLedgerEvents,
  getLedgerInstance,
  getOverheadParams,
  getRelayRequestState,
  getSettlementMessage,
  parseRelayRequestRecord,
  parseRelayWithdrawalRecord,
  relayTermsToNoir,
  resolveMessageReferences,
  serializeRelayRequestRecord,
  serializeRelayWithdrawalRecord,
  toOutboxWitness,
  toRelayDeployment,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { type WithdrawalNode, getWithdrawalStatus } from '@aztec-labs/relay-lib/client';
import { PublicProcessor } from '@aztec-labs/simulator/server';
import { type ContractArtifact, FunctionSelector, encodeArguments, getAllFunctionAbis } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type BlockData, BlockHash } from '@aztec-labs/stdlib/block';
import { type NodeInfo, getContractInstanceFromInstantiationParams } from '@aztec-labs/stdlib/contract';
import { Gas, GasFees, GasSettings } from '@aztec-labs/stdlib/gas';
import { computeL2ToL1MessageHash, computeVarArgsHash } from '@aztec-labs/stdlib/hash';
import { computeEpochOutHash, computeL2ToL1MembershipWitnessFromMessagesInEpoch } from '@aztec-labs/stdlib/messaging';
import {
  MinedTxReceipt,
  type Tx,
  type TxEffect,
  TxExecutionResult,
  type TxHash,
  TxStatus,
} from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import { mock } from 'jest-mock-extended';
import {
  type Abi,
  type Hex,
  type TransactionReceipt,
  concat,
  createPublicClient,
  decodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  numberToHex,
  parseAbiParameters,
  parseEventLogs,
  slice,
  toFunctionSelector,
  zeroAddress,
} from 'viem';
import { foundry } from 'viem/chains';

import { buildSharedContractStore } from './dispatcher_pool.js';
import { TXEOracleTopLevelContext } from './oracle/txe_oracle_top_level_context.js';
import { TXESession } from './txe_session.js';
import { TXEArtifactResolver } from './utils/txe_artifact_resolver.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const HOUR = 3600n;
const DAY = 24n * HOUR;
const FEE_BPS = 1000n;

const GAS_SETTINGS = GasSettings.fallback({
  gasLimits: new Gas(MAX_PROCESSABLE_DA_GAS_PER_CHECKPOINT, MAX_PROCESSABLE_L2_GAS),
  maxFeesPerGas: GasFees.empty(),
});

/** What anyone can read from a transaction of the simulated L2. */
type L2Tx = {
  txHash: TxHash;
  blockNumber: BlockNumber;
  tx: Tx;
  effects: TxEffect;
  messages: Fr[];
};

/** An epoch that L1 takes as proven. The simulated L2 has one block per checkpoint, and one transaction per block. */
type ProvenEpoch = { epochNumber: EpochNumber; firstCheckpoint: number; messages: Fr[][][][] };

type ProvenTx = { epoch: ProvenEpoch; tx: L2Tx };

/**
 * Takes relay requests from the ledger on a simulated L2 to the relay contracts on anvil, and the credits back. Each side
 * only gets what the other one emitted: L1 takes the calldata, logs and messages of the L2 transactions, and L2 takes the
 * messages in the Inbox. There are no proofs: their results are written to the storage of the rollup and its Outbox.
 */
describeWithAnvil('relay round trip', () => {
  const feeRecipient = EthAddress.random();
  const processTxs = jest.spyOn(PublicProcessor.prototype, 'process');

  let anvil: Anvil;
  let rpcUrl: string;
  let client: ExtendedViemWalletClient;
  let rollup: RollupContract;
  let cheatCodes: EthCheatCodes;
  let rollupCheatCodes: RollupCheatCodes;
  let inbox: InboxContract;
  let feeAssetHandler: Hex;
  let token: Hex;
  let vault: Hex;
  let executor: Hex;

  let contracts: Awaited<ReturnType<typeof buildSharedContractStore>>;
  let contractStore: ContractStore;
  let session: TXESession;
  let l2: TXEOracleTopLevelContext;
  let ledger: AztecAddress;
  let deployment: RelayDeployment;

  let lastSyncedL1Block: bigint;
  let lastProvenBlock = 0;

  let app: AztecAddress;
  let payee: EthAddress;
  let prover: EthAddress;
  let balancesBefore: { vault: bigint; feeRecipient: bigint };

  const waitForSuccess = async (hash: Hex): Promise<TransactionReceipt> => {
    const receipt = await client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toEqual('success');
    return receipt;
  };

  const sendToL1 = async (to: Hex, data: Hex, gas?: bigint) =>
    waitForSuccess(await client.sendTransaction({ to, data, gas }));

  /** Checks that a call fails with a custom error. */
  const expectL1Error = async (to: Hex, data: Hex, error: string, gas?: bigint) => {
    // The transport of the other client hides what the node answers.
    const plainClient = createPublicClient({ chain: foundry, transport: http(rpcUrl) });
    await expect(plainClient.call({ to, data, gas })).rejects.toThrow(toFunctionSelector(error));
  };

  const expectVaultError = (data: Hex, error: string) => expectL1Error(vault, data, error);

  const getL1Time = async () => (await client.getBlock()).timestamp;

  const getTokens = (owner: EthAddress) =>
    client.readContract({ address: token, abi: TestERC20Abi, functionName: 'balanceOf', args: [owner.toString()] });

  const warpTo = (timestamp: bigint) => cheatCodes.warp(timestamp, { silent: true, resetBlockInterval: true });

  /** Deposits what the handler of the fee asset mints. */
  const deposit = async () => {
    const owner = EthAddress.fromString(client.account.address);
    const balance = await getTokens(owner);
    const mint = encodeFunctionData({ abi: FeeAssetHandlerAbi, functionName: 'mint', args: [owner.toString()] });
    await sendToL1(feeAssetHandler, mint);
    const amount = (await getTokens(owner)) - balance;
    await sendToL1(token, encodeFunctionData({ abi: TestERC20Abi, functionName: 'approve', args: [vault, amount] }));
    const args = [app.toString(), amount] as const;
    const receipt = await sendToL1(vault, encodeFunctionData({ abi: RelayVaultAbi, functionName: 'deposit', args }));
    return { amount, receipt };
  };

  const registerContract = async (artifact: ContractArtifact, immutablesHash?: Fr) => {
    const instance = await getContractInstanceFromInstantiationParams(artifact, { salt: Fr.random(), immutablesHash });
    await contractStore.addContractArtifact(artifact);
    await contractStore.addContractInstance(instance);
    return instance.address;
  };

  /** Brings the messages of the Inbox and the time of L1 to L2, in a new block that later transactions can build on. */
  const syncL2 = async () => {
    const { number: toBlock, timestamp } = await client.getBlock();
    if (toBlock === lastSyncedL1Block) {
      return;
    }
    const events = await inbox.getMessageSentEvents(lastSyncedL1Block + 1n, toBlock);
    l2.advanceTimestampBy(timestamp - (await l2.getNextBlockTimestamp()));
    await l2.mineBlock({ l1ToL2Messages: events.map(event => event.args.leaf) });
    lastSyncedL1Block = toBlock;
  };

  const getLastL2Tx = async (): Promise<L2Tx> => {
    const blockNumber = await session['stateMachine'].archiver.getBlockNumber();
    const block = await session['stateMachine'].archiver.getBlock({ number: blockNumber });
    const [effects] = block!.body.txEffects;
    const [tx] = processTxs.mock.lastCall![0] as Tx[];
    return { txHash: effects.txHash, blockNumber, tx, effects, messages: effects.l2ToL1Msgs };
  };

  const getFunction = async (artifact: ContractArtifact, name: string) => {
    const abi = getAllFunctionAbis(artifact).find(fn => fn.name === name)!;
    return { abi, selector: await FunctionSelector.fromNameAndParameters(abi) };
  };

  const callPrivate = async (artifact: ContractArtifact, address: AztecAddress, name: string, args: unknown[]) => {
    const { abi, selector } = await getFunction(artifact, name);
    const fields = encodeArguments(abi, args);
    const argsHash = await computeVarArgsHash(fields);
    await session.executePrivateCall(Option.none(), address, selector, fields, argsHash, false, [], [], GAS_SETTINGS);
    return getLastL2Tx();
  };

  const callApp = async (name: string, ...args: unknown[]) => {
    await syncL2();
    return callPrivate(RelayAppTestContractArtifact, app, name, [ledger, ...args]);
  };

  const callLedgerInPublic = async (
    from: AztecAddress | undefined,
    isStatic: boolean,
    name: string,
    args: unknown[],
  ) => {
    const { abi, selector } = await getFunction(RelayLedgerContractArtifact, name);
    const calldata = [selector.toField(), ...encodeArguments(abi, args)];
    const sender = from ? Option.some(from) : Option.none<AztecAddress>();
    return session.executePublicCall(sender, ledger, calldata, isStatic, GAS_SETTINGS);
  };

  const getAppBalance = async () => {
    const [balance] = await callLedgerInPublic(undefined, true, 'balance_of', [app]);
    return balance.toBigInt();
  };

  /** Delivers the credit that a transaction of the vault sent, as anyone who sees its event can. */
  const deliverCredit = async (receipt: TransactionReceipt, mode: 'private' | 'public') => {
    const [{ amount, leafIndex }] = findSentCredits(receipt.logs, app, deployment);
    await syncL2();
    const call = [app, amount, leafIndex];
    if (mode === 'private') {
      await callPrivate(RelayLedgerContractArtifact, ledger, 'credit_private', call);
    } else {
      await callLedgerInPublic(undefined, false, 'credit_public', call);
    }
  };

  /** Deposits for the app, and returns the amount once it is in its balance. */
  const fundApp = async (mode: 'private' | 'public') => {
    const { amount, receipt } = await deposit();
    await deliverCredit(receipt, mode);
    expect(await getAppBalance()).toEqual(amount);
    return amount;
  };

  /** Proves on L1 all L2 blocks since the last call, as an epoch. */
  const proveEpoch = async (): Promise<ProvenEpoch> => {
    const firstCheckpoint = lastProvenBlock + 1;
    lastProvenBlock = await session['stateMachine'].archiver.getBlockNumber();
    const messages = await timesAsync(lastProvenBlock - firstCheckpoint + 1, async i => {
      const block = await session['stateMachine'].archiver.getBlock({ number: BlockNumber(firstCheckpoint + i) });
      return [block!.body.txEffects.map(txEffect => txEffect.l2ToL1Msgs)];
    });

    const ethPerFeeAsset = await rollup.getEthPerFeeAsset();
    const feeHeader = { excessMana: 0n, manaUsed: 0n, ethPerFeeAsset, protocolFee: 0n, proverCost: 0n };
    await rollupCheatCodes.advanceToNextEpoch();
    const [epochNumber, firstSlot] = await Promise.all([rollupCheatCodes.getEpoch(), rollupCheatCodes.getSlot()]);
    for (let i = 0; i < messages.length; i++) {
      const slot = SlotNumber(firstSlot + i);
      await rollupCheatCodes.setPendingCheckpoint(CheckpointNumber(firstCheckpoint + i), slot, feeHeader);
    }
    await rollupCheatCodes.insertOutbox(epochNumber, messages.length, computeEpochOutHash(messages).toBigInt());
    await rollupCheatCodes.setFirstProvenBy(CheckpointNumber(lastProvenBlock), prover);
    await rollupCheatCodes.markAsProven(CheckpointNumber(lastProvenBlock));
    return { epochNumber, firstCheckpoint, messages };
  };

  const getWitness = (
    epoch: ProvenEpoch,
    tx: Pick<L2Tx, 'blockNumber'>,
    message: Fr,
    index?: number,
  ): OutboxWitness => {
    const { epochNumber, firstCheckpoint, messages } = epoch;
    const checkpointIndex = tx.blockNumber - firstCheckpoint;
    return toOutboxWitness({
      epochNumber,
      numCheckpointsInEpoch: messages.length,
      ...computeL2ToL1MembershipWitnessFromMessagesInEpoch(messages, message, checkpointIndex, 0, 0, index),
    });
  };

  /** Makes a node that only knows of a transaction, and of the epoch that proves it if there is one. */
  const makeNodeOf = ({ txHash, blockNumber, effects }: L2Tx, epoch: ProvenEpoch | undefined): WithdrawalNode => {
    const { l1ChainId, rollupVersion } = deployment;
    const l1ContractAddresses = { rollupAddress: EthAddress.fromString(rollup.address) };
    // Assigned after, since the mock replaces the methods of an address that it is created with.
    const nodeInfo = Object.assign(mock<NodeInfo>(), { l1ChainId, rollupVersion, l1ContractAddresses });
    const blockData = mock<BlockData>({ checkpointNumber: CheckpointNumber.fromBlockNumber(blockNumber) });
    const receipt = MinedTxReceipt.from({
      txHash,
      status: epoch ? TxStatus.PROVEN : TxStatus.CHECKPOINTED,
      executionResult: TxExecutionResult.SUCCESS,
      transactionFee: 0n,
      blockHash: BlockHash.random(),
      blockNumber,
      slotNumber: SlotNumber(1),
      txIndexInBlock: 0,
      epochNumber: epoch?.epochNumber ?? EpochNumber(0),
      txEffect: effects,
      debugLogs: undefined,
    });
    return mock<WithdrawalNode>({
      getNodeInfo: () => Promise.resolve(nodeInfo),
      getTxReceipt: () => Promise.resolve(receipt),
      getBlockData: () => Promise.resolve(blockData),
      getSyncedL1Timestamp: getL1Time,
      getL2ToL1MembershipWitness: (_txHash: TxHash, message: Fr) =>
        Promise.resolve(
          epoch && {
            epochNumber: epoch.epochNumber,
            numCheckpointsInEpoch: epoch.messages.length,
            ...computeL2ToL1MembershipWitnessFromMessagesInEpoch(
              epoch.messages,
              message,
              blockNumber - epoch.firstCheckpoint,
              0,
              0,
            ),
          },
        ),
    });
  };

  /** Finds the only request of a transaction in the event of the ledger and its message. */
  const findRequest = async ({ effects }: L2Tx) => {
    const { requests, rejected } = await findIssuedRequests(effects, deployment);
    expect(requests).toHaveLength(1);
    expect(rejected).toEqual([]);
    return requests[0];
  };

  /** Reads the only request of a transaction from the call that pays for it. */
  const readRequest = async (l2Tx: L2Tx) => {
    const { tx, effects } = l2Tx;
    const request = await findRequest(l2Tx);
    const debitCalls = findDebitCalls(tx, effects, ledger);
    expect(debitCalls.map(({ core }) => core)).toEqual([request.core]);
    const payload = decodeRequestPayload(request.core, findPayloadFields(request, tx, effects, deployment));
    return { core: request.core, reservation: debitCalls[0].reservation, payload };
  };

  /**
   * Encodes the execution of the only request of a transaction, with the gas that it needs.
   * @param sources - The transactions that have the messages of the request.
   */
  const encodeExecution = async (tx: L2Tx, sources: ProvenTx[]) => {
    const { core, payload } = await readRequest(tx);
    const references = resolveMessageReferences(
      payload!.messages,
      tx.txHash,
      sources.map(source => source.tx),
    );
    const witnesses = references.map(({ hash, index, txHash }) => {
      const source = sources.find(({ tx }) => tx.txHash.equals(txHash))!;
      return getWitness(source.epoch, source.tx, hash, index);
    });
    const { maxArgsLen, maxTotalGasLimit } = unpackRelayTerms(core);
    const gas = computeRequiredGasLimit(getOverheadParams(payload!, maxArgsLen), maxTotalGasLimit);
    return { gas, calldata: encodeExecuteCalldata(buildRelayCall(core, payload!, { witnesses }), payee) };
  };

  /** Executes the only request of a transaction, and returns the events and what the executor charged. */
  const execute = async (epoch: ProvenEpoch, tx: L2Tx, sources: ProvenTx[] = [{ epoch, tx }]) => {
    const { calldata, gas } = await encodeExecution(tx, sources);
    const { logs } = await sendToL1(executor, calldata, gas);
    const [{ args }] = parseEventLogs({ abi: RelayExecutorAbi, logs, eventName: 'CallExecuted' });
    expect(args.gasPayment).toBeGreaterThan(0n);
    return { logs, charged: args.gasPayment };
  };

  /** Checks that the execution of the only request of a transaction fails with an error of the executor. */
  const expectExecutionError = async (tx: L2Tx, sources: ProvenTx[], error: string) => {
    const { calldata, gas } = await encodeExecution(tx, sources);
    await expectL1Error(executor, calldata, error, gas);
    const receipt = await client.waitForTransactionReceipt({
      hash: await client.sendTransaction({ to: executor, data: calldata, gas }),
    });
    expect(receipt.status).toEqual('reverted');
  };

  /** Settles the only request of a transaction with what the event of the ledger tells. */
  const encodeSettlement = async (epoch: ProvenEpoch, tx: L2Tx) => {
    const { core, messageHash, messageIndex } = await findRequest(tx);
    return encodeSettle([{ core, witness: getWitness(epoch, tx, messageHash, messageIndex) }]);
  };

  const sendSettlement = async (calldata: Hex) => {
    const receipt = await sendToL1(vault, calldata);
    const [{ args }] = parseEventLogs({ abi: RelayVaultAbi, logs: receipt.logs, eventName: 'RequestSettled' });
    const settled = findSettledRequest(receipt.logs, Fr.fromHexString(args.requestId), deployment)!;
    return { ...args, settled };
  };

  const settle = async (epoch: ProvenEpoch, tx: L2Tx) => sendSettlement(await encodeSettlement(epoch, tx));

  /** Encodes the settlement of a saved record. Of its transaction, it only needs the effects that all nodes keep. */
  const encodeSettlementOfRecord = async (epoch: ProvenEpoch, saved: string) => {
    const record = parseRelayRequestRecord(saved);
    const { txHash, messageHash } = getSettlementMessage(record);
    const { l2BlockNumber } = (await session['stateMachine'].archiver.getTxEffect(txHash))!;
    return encodeSettle([buildSettlementItem(record, getWitness(epoch, { blockNumber: l2BlockNumber }, messageHash))]);
  };

  /** Reads from L1 how a request is, given its settlement if there was one. */
  const getState = async ({ core, deployment }: RelayRequestRecord, settlement?: RelayRequestFacts['settlement']) => {
    const terms = unpackRelayTerms(core);
    const authority = await client.readContract({
      address: vault,
      abi: RelayVaultAbi,
      functionName: 'getExecutionAuthority',
      args: [terms.executionAuthorityId],
    });
    const [receiptPayee] =
      authority === zeroAddress
        ? [zeroAddress]
        : await client.readContract({
            address: authority,
            abi: RelayExecutorAbi,
            functionName: 'getReceipt',
            args: [computeRelayRequestId(core, deployment).toString()],
          });
    const isExecuted = receiptPayee !== zeroAddress;
    return getRelayRequestState(terms, { timestamp: await getL1Time(), isExecuted, settlement });
  };

  const collect = async (beneficiary: EthAddress) => {
    const args = [beneficiary.toString()] as const;
    await sendToL1(vault, encodeFunctionData({ abi: RelayVaultAbi, functionName: 'collect', args }));
  };

  const pushCredits = () => sendToL1(vault, encodePushCredits(app));

  /** Reads the only withdrawal of a transaction from the event of the ledger, and encodes the call that finalizes it. */
  const encodeFinalization = async (epoch: ProvenEpoch, tx: L2Tx) => {
    const [fields, ...others] = await getLedgerEvents(
      tx.effects.publicLogs,
      ledger,
      RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1,
    );
    expect(others).toEqual([]);
    const [appField, salt, amount, recipientField] = fields;
    const withdrawal = {
      app: AztecAddress.fromFieldUnsafe(appField),
      salt,
      amount: amount.toBigInt(),
      recipient: EthAddress.fromField(recipientField),
    };
    const leaf = computeWithdrawalMessage(withdrawal, deployment);
    return encodeFinalizeWithdrawal(withdrawal, [getWitness(epoch, tx, leaf)]);
  };

  /** Terms of a request that has enough gas for its target, and pays more per gas than what it costs. */
  const makeTerms = async (overrides: Partial<ExecutionTerms> = {}): Promise<ExecutionTerms> => {
    const { maxFeePerGas } = await client.estimateFeesPerGas();
    const maxAztecPerGas = (4n * maxFeePerGas * 10n ** 12n) / (await rollup.getEthPerFeeAsset());
    return {
      targetGas: 300_000,
      maxAztecPerGas,
      maxPriorityAztecPerGas: maxAztecPerGas,
      relayTip: 5000n,
      deadline: (await getL1Time()) + 6n * HOUR,
      ...overrides,
    };
  };

  /** What tells a request apart, for a transaction built on the last L2 block. */
  const makeContext = async (): Promise<RelayRequestContext> => {
    await syncL2();
    return { deployment, app, salt: Fr.random(), anchorTimestamp: await getL1Time() };
  };

  /** Asks the app for a request that was built out of it, which has to be the one that the ledger issues. */
  const issue = async (request: BuiltRelayRequest, name: string, ...args: unknown[]) => {
    const tx = await callApp(name, relayTermsToNoir(request.terms), request.core.salt, ...args);
    expect(await readRequest(tx)).toEqual({
      core: request.core,
      payload: request.payload,
      reservation: computeMaxCost(request.terms).total,
    });
    return tx;
  };

  const buildCall = async (target: EthAddress, arg: Fr, terms: ExecutionTerms) =>
    buildVanillaRequest(await makeContext(), { target, calldata: concat(['0x11223344', arg.toString()]) }, terms);

  const deployPortal = async () => {
    const { outboxAddress } = await rollup.getRollupAddresses();
    const { contractAddress } = await waitForSuccess(
      await client.deployContract({
        abi: RelayPortalMockAbi,
        bytecode: RelayPortalMockBytecode,
        args: [outboxAddress.toString(), BigInt(deployment.rollupVersion), app.toString()],
      }),
    );
    return EthAddress.fromString(contractAddress!);
  };

  const buildExit = async (portal: EthAddress, contents: [Fr, Fr], terms: ExecutionTerms) => {
    const words = contents.map(content => content.toString());
    const { rollupVersion, l1ChainId } = deployment;
    const messages = contents.map(content => ({
      hash: computeL2ToL1MessageHash({
        l2Sender: app,
        l1Recipient: portal,
        content,
        rollupVersion: new Fr(rollupVersion),
        chainId: new Fr(l1ChainId),
      }),
    }));
    const calldata = encodeFunctionData({
      abi: RelayPortalMockAbi,
      functionName: 'finalizeExit',
      args: [[words[0], words[1]], []],
    });
    return buildVanillaRequest(await makeContext(), { target: portal, calldata, messages }, terms);
  };

  /** Requests an exit, and then again with what was saved of the first request, whose messages it does not send again. */
  const requestExitTwice = async () => {
    const portal = await deployPortal();
    const contents: [Fr, Fr] = [Fr.random(), Fr.random()];
    const first = await buildExit(portal, contents, await makeTerms());
    const firstTx = await issue(first, 'exit_and_request_relay', portal, contents);
    const firstRecord = serializeRelayRequestRecord(createRelayRequestRecord(deployment, first, firstTx.txHash));
    const firstEpoch = await proveEpoch();

    const requestAgain = async () => {
      const { salt, anchorTimestamp } = await makeContext();
      const record = parseRelayRequestRecord(firstRecord);
      const retry = buildRetryRequest(record, { salt, anchorTimestamp }, await makeTerms({ relayTip: 6000n }));
      const retryTx = await issue(retry, 'request_relay_of_exit', portal, contents, record.txHash.hash);
      const retryRecord = serializeRelayRequestRecord(createRelayRequestRecord(deployment, retry, retryTx.txHash));
      const retryEpoch = await proveEpoch();
      return { request: retry, tx: retryTx, record: retryRecord, epoch: retryEpoch };
    };
    const getExits = async () => {
      const logs = await client.getLogs({ address: portal.toString(), fromBlock: 0n });
      return parseEventLogs({ abi: RelayPortalMockAbi, logs }).map(({ args }) => args.contents);
    };
    return {
      contents: contents.map(content => content.toString()),
      first: { request: first, tx: firstTx, record: firstRecord, epoch: firstEpoch },
      requestAgain,
      getExits,
    };
  };

  /** Checks that the vault holds exactly what it owes. `reserved` is what the ledger took for requests not settled yet. */
  const expectBacked = async (reserved = 0n) => {
    const claims = await Promise.all([
      getAppBalance(),
      client.readContract({
        address: vault,
        abi: RelayVaultAbi,
        functionName: 'pendingCredits',
        args: [app.toString()],
      }),
      ...[prover, feeRecipient].map(beneficiary =>
        client.readContract({
          address: vault,
          abi: RelayVaultAbi,
          functionName: 'claimable',
          args: [beneficiary.toString()],
        }),
      ),
    ]);
    expect((await getTokens(deployment.vault)) - balancesBefore.vault).toEqual(sumBigint([...claims, reserved]));
  };

  beforeAll(async () => {
    ({ anvil, rpcUrl } = await startAnvil({ port: 0 }));
    cheatCodes = new EthCheatCodes([rpcUrl], new DateProvider());
    const deployed = await deployAztecL1Contracts(rpcUrl, PRIVATE_KEY, foundry.id, {
      ...DefaultL1ContractsConfig,
      vkTreeRoot: Fr.random(),
      protocolContractsHash: Fr.random(),
      genesisArchiveRoot: Fr.random(),
      realVerifier: false,
    });
    client = deployed.l1Client;
    const { rollupAddress, feeJuiceAddress, feeAssetHandlerAddress } = deployed.l1ContractAddresses;
    rollup = new RollupContract(client, rollupAddress);
    rollupCheatCodes = new RollupCheatCodes(cheatCodes, deployed.l1ContractAddresses);
    inbox = InboxContract.getFromL1ContractsValues(deployed);
    token = feeJuiceAddress.toString();
    feeAssetHandler = feeAssetHandlerAddress!.toString();
    lastSyncedL1Block = 0n;

    jest.spyOn(AztecNodeService.prototype, 'getChainId').mockResolvedValue(foundry.id);
    jest.spyOn(AztecNodeService.prototype, 'getVersion').mockResolvedValue(deployed.rollupVersion);
    contracts = await buildSharedContractStore();
    contractStore = new ContractStore(contracts.kvStore);
    const artifactResolver = new TXEArtifactResolver(contractStore, Fr.fromString(contracts.schnorrClassId));
    session = await TXESession.init(contractStore, artifactResolver, '', '');
    l2 = session['oracleHandler'] as TXEOracleTopLevelContext;

    const manifest = await deployRelayForTests(client, { rollup: rollupAddress }, await getRelayRelease());
    ledger = manifest.ledger;
    await contractStore.addContractArtifact(RelayLedgerContractArtifact);
    await contractStore.addContractInstance(getLedgerInstance(manifest));
    await l2.mineDeploymentNullifiers([ledger]);
    vault = manifest.vault.toString();
    executor = manifest.executors[0].address.toString();
    deployment = toRelayDeployment(manifest);

    const effectiveAt = (await getL1Time()) + 8n * DAY;
    await sendToL1(
      vault,
      encodeFunctionData({
        abi: RelayVaultAbi,
        functionName: 'scheduleFeePolicy',
        args: [Number(effectiveAt), Number(FEE_BPS), feeRecipient.toString()],
      }),
    );
    await warpTo(effectiveAt);
  });

  beforeEach(async () => {
    app = await registerContract(RelayAppTestContractArtifact);
    await l2.mineDeploymentNullifiers([app]);
    payee = EthAddress.random();
    prover = EthAddress.random();
    // So that nothing that the vault owes to it comes from another test.
    await collect(feeRecipient);
    balancesBefore = { vault: await getTokens(deployment.vault), feeRecipient: await getTokens(feeRecipient) };
  });

  afterAll(async () => {
    await session?.dispose();
    await contracts?.kvStore.delete();
    await anvil?.stop();
    jest.restoreAllMocks();
  });

  it('executes a call, pays for it and returns the rest to the app', async () => {
    const deposited = await fundApp('public');
    const { contractAddress: target } = await waitForSuccess(
      await client.deployContract({ abi: RelayTargetMockAbi, bytecode: RelayTargetMockBytecode }),
    );
    const executionTerms = await makeTerms({
      latencyTip: 3000n,
      latencyDeadline: (await getL1Time()) + 6n * HOUR,
    });
    const arg = Fr.random();
    const targetAddress = EthAddress.fromString(target!);
    const request = await buildCall(targetAddress, arg, executionTerms);
    const reservation = computeReservation(request.terms);
    const tx = await issue(request, 'call_l1', targetAddress, arg);
    expect(await getAppBalance()).toEqual(deposited - reservation);
    await expectBacked(reservation);

    const epoch = await proveEpoch();
    const { logs, charged } = await execute(epoch, tx);
    const [call] = parseEventLogs({ abi: RelayTargetMockAbi, logs });
    expect(call.args).toMatchObject({ sender: getAddress(executor), data: concat(['0x11223344', arg.toString()]) });

    const { gasPayment, settled } = await settle(epoch, tx);
    expect(gasPayment).toEqual(charged);
    expect(computeCost(request.terms, settled)).toMatchObject({
      total: gasPayment + 8000n,
      credit: settled.credit,
    });
    expect(await getTokens(payee)).toEqual(gasPayment + 4500n);
    await expectBacked();

    await collect(prover);
    await collect(feeRecipient);
    expect(await getTokens(prover)).toEqual(2700n);
    expect((await getTokens(feeRecipient)) - balancesBefore.feeRecipient).toEqual(800n);
    await expectBacked();

    await deliverCredit(await pushCredits(), 'private');
    expect(await getAppBalance()).toEqual(deposited - gasPayment - 8000n);
    await expectBacked();
  });

  it('executes a call with an argument from an L1 contract, and pays for it', async () => {
    await fundApp('public');
    const deploy = async (contract: { abi: Abi; bytecode: Hex }) => {
      const { contractAddress } = await waitForSuccess(await client.deployContract(contract));
      return EthAddress.fromString(contractAddress!);
    };
    const target = await deploy({ abi: RelayTargetMockAbi, bytecode: RelayTargetMockBytecode });
    const resolver = await deploy({ abi: RelayResolverMockAbi, bytecode: RelayResolverMockBytecode });
    // An offset, and an argument without bytes.
    const calldata = concat(['0x11223344', numberToHex(32, { size: 32 }), numberToHex(0, { size: 32 })]);
    const terms = { ...(await makeTerms({ targetGas: 400_000 })), maxArgsLen: 1024 };
    const request = buildResolverRequest(await makeContext(), { target, calldata, resolver }, terms);
    const tx = await issue(request, 'call_l1_with_resolver', target, resolver);
    const epoch = await proveEpoch();

    const { core, payload } = await readRequest(tx);
    const block = (await session['stateMachine'].archiver.getBlock({ number: tx.blockNumber }))!;
    const requestTx = {
      txHash: tx.txHash,
      txIndexInBlock: 0,
      blockHash: await block.hash(),
      blockNumber: tx.blockNumber,
      checkpointNumber: tx.blockNumber,
      slot: BigInt(block.header.getSlot()),
      epoch: BigInt(epoch.epochNumber),
    };
    const context = {
      relayRequestId: request.id,
      app,
      salt: core.salt,
      deadline: request.terms.deadline,
      maxArgsLen: request.terms.maxArgsLen,
      l1ChainId: BigInt(deployment.l1ChainId),
      rollup: EthAddress.fromString(rollup.address),
      rollupVersion: deployment.rollupVersion,
      executor: EthAddress.fromString(executor),
      requestTx,
    };
    const inputs = { payload: payload!, context, messages: [] };
    const { data } = await client.call({ to: resolver.toString(), data: encodeResolverCalldata(inputs) });
    const relayerResolvedArgs = decodeResolverResult(hexToBuffer(data!));

    const call = buildRelayCall(core, payload!, { witnesses: [], relayerResolvedArgs });
    const params = getOverheadParams(payload!, request.terms.maxArgsLen);
    const gas = computeRequiredGasLimit(params, request.terms.maxTotalGasLimit);
    const { logs } = await sendToL1(executor, encodeExecuteCalldata(call, payee), gas);
    const [{ args }] = parseEventLogs({ abi: RelayTargetMockAbi, logs });
    const [resolved] = decodeAbiParameters(parseAbiParameters('bytes'), slice(args.data, 4));
    const types = parseAbiParameters('uint256, bytes32 requestId, bytes32 blockHash, bytes, uint256');
    const [, requestId, blockHash] = decodeAbiParameters(types, resolved);
    expect([requestId, blockHash]).toEqual([request.id.toString(), requestTx.blockHash.toString()]);

    const { gasPayment } = await settle(epoch, tx);
    expect(await getTokens(payee)).toBeGreaterThan(gasPayment);
    await expectBacked();
  });

  it('returns all to the app if nobody executes the call before its deadline', async () => {
    const deposited = await fundApp('private');
    const [target, arg] = [EthAddress.random(), Fr.random()];
    const request = await buildCall(target, arg, await makeTerms());
    const { terms } = request;
    const tx = await issue(request, 'call_l1', target, arg);

    const epoch = await proveEpoch();
    await expectVaultError(await encodeSettlement(epoch, tx), 'RelayVault__OutcomePending(bytes32,uint40)');
    await warpTo(terms.deadline + 1n);
    expect(await settle(epoch, tx)).toMatchObject({ payee: zeroAddress, sponsorCredit: computeReservation(terms) });
    await expectBacked();

    await deliverCredit(await pushCredits(), 'public');
    expect(await getAppBalance()).toEqual(deposited);
    await expectBacked();
  });

  it('pays for a fast proof without any call', async () => {
    const deposited = await fundApp('public');
    const latencyDeadline = (await getL1Time()) + 6n * HOUR;
    const tx = await callApp('request_fast_proof', Fr.random(), 3000n, latencyDeadline);
    await expect(readRequest(tx)).resolves.toMatchObject({ reservation: 3000n, payload: undefined });
    expect(await getAppBalance()).toEqual(deposited - 3000n);

    const epoch = await proveEpoch();
    await sendToL1(vault, encodeFunctionData({ abi: RelayVaultAbi, functionName: 'recordProvenCheckpoint' }));
    // The time of the record counts, and not the one of the settlement.
    await warpTo(latencyDeadline + 1n);
    expect(await settle(epoch, tx)).toMatchObject({ payee: zeroAddress, gasPayment: 0n, sponsorCredit: 0n });
    await expectBacked();

    await collect(prover);
    await collect(feeRecipient);
    expect(await getTokens(prover)).toEqual(2700n);
    expect((await getTokens(feeRecipient)) - balancesBefore.feeRecipient).toEqual(300n);
    await expectBacked();
  });

  it('returns the tip for a fast proof to the app if nobody records the proof in time', async () => {
    const deposited = await fundApp('private');
    const context = await makeContext();
    const latencyDeadline = context.anchorTimestamp + 6n * HOUR;
    const { core } = buildProofRequest(context, { latencyTip: 3000n, latencyDeadline });
    const tx = await callApp('request_fast_proof', context.salt, 3000n, latencyDeadline);
    expect(await readRequest(tx)).toEqual({ core, payload: undefined, reservation: 3000n });

    const epoch = await proveEpoch();
    await warpTo(latencyDeadline + 1n);
    await sendToL1(vault, encodeFunctionData({ abi: RelayVaultAbi, functionName: 'recordProvenCheckpoint' }));
    expect(await settle(epoch, tx)).toMatchObject({ payee: zeroAddress, gasPayment: 0n, sponsorCredit: 3000n });
    await expectBacked();

    await deliverCredit(await pushCredits(), 'public');
    expect(await getAppBalance()).toEqual(deposited);
    await expectBacked();
  });

  it('executes an exit that consumes two messages of its transaction', async () => {
    const deposited = await fundApp('public');
    const portal = await deployPortal();
    const contents: [Fr, Fr] = [Fr.random(), Fr.random()];
    const request = await buildExit(portal, contents, await makeTerms());
    const tx = await issue(request, 'exit_and_request_relay', portal, contents);

    const epoch = await proveEpoch();
    const { logs, charged } = await execute(epoch, tx);
    const [exit] = parseEventLogs({ abi: RelayPortalMockAbi, logs });
    expect(exit.args).toEqual({ caller: getAddress(executor), contents: contents.map(content => content.toString()) });

    const { gasPayment } = await settle(epoch, tx);
    expect(gasPayment).toEqual(charged);
    expect(await getTokens(payee)).toEqual(gasPayment + 4500n);
    await deliverCredit(await pushCredits(), 'public');
    expect(await getAppBalance()).toEqual(deposited - gasPayment - 5000n);
    await expectBacked();
  });

  it('finalizes a withdrawal', async () => {
    const deposited = await fundApp('public');
    const recipient = EthAddress.random();
    await callLedgerInPublic(app, false, 'withdraw', [deposited, recipient, Fr.random()]);
    const tx = await getLastL2Tx();
    await expect(findIssuedRequests(tx.effects, deployment)).resolves.toEqual({ requests: [], rejected: [] });
    expect(await getAppBalance()).toEqual(0n);

    await sendToL1(vault, await encodeFinalization(await proveEpoch(), tx));
    expect(await getTokens(recipient)).toEqual(deposited);
    await expectBacked();
  });

  it('finalizes a withdrawal of the whole balance from its record', async () => {
    const amount = await fundApp('public');
    const withdrawal = { app, salt: Fr.random(), amount, recipient: EthAddress.random() };
    await callLedgerInPublic(app, false, 'withdraw', [amount, withdrawal.recipient, withdrawal.salt]);
    const tx = await getLastL2Tx();
    const saved = serializeRelayWithdrawalRecord(createRelayWithdrawalRecord(deployment, withdrawal, tx.txHash));
    expect(await getAppBalance()).toEqual(0n);

    const readStatus = (epoch?: ProvenEpoch) =>
      getWithdrawalStatus(parseRelayWithdrawalRecord(saved), { l1: client, node: makeNodeOf(tx, epoch) });
    expect(await readStatus()).toMatchObject({ status: 'waiting', reason: 'not-proven' });

    const epoch = await proveEpoch();
    const ready = await readStatus(epoch);
    if (ready.status !== 'ready') {
      throw new Error(`The withdrawal is ${ready.status}`);
    }
    await sendToL1(ready.call.to, ready.call.data);
    expect(await getTokens(withdrawal.recipient)).toEqual(amount);
    expect(await readStatus(epoch)).toMatchObject({ status: 'finalized' });
    await expectBacked();
  });

  it('finalizes a withdrawal with a request of the same transaction', async () => {
    const deposited = await fundApp('public');
    const recipient = EthAddress.random();
    const withdrawn = deposited / 2n;
    const context = await makeContext();
    const withdrawal = { app, salt: context.salt, amount: withdrawn, recipient };
    const request = buildFinalizeWithdrawalRequest(context, withdrawal, await makeTerms());
    const tx = await callApp(
      'withdraw_and_request_relay',
      deployment.vault,
      relayTermsToNoir(request.terms),
      context.salt,
      withdrawn,
      recipient,
    );
    expect(await readRequest(tx)).toMatchObject({ core: request.core, payload: request.payload });
    expect(await getAppBalance()).toEqual(deposited - withdrawn - computeReservation(request.terms));

    const epoch = await proveEpoch();
    const { charged } = await execute(epoch, tx);
    expect(await getTokens(recipient)).toEqual(withdrawn);
    // The event tells of the same withdrawal that the request finalized.
    await expectVaultError(await encodeFinalization(epoch, tx), 'Outbox__AlreadyNullified(uint256,uint256)');

    const { gasPayment } = await settle(epoch, tx);
    expect(gasPayment).toEqual(charged);
    expect(await getTokens(payee)).toEqual(gasPayment + 4500n);
    await deliverCredit(await pushCredits(), 'public');
    expect(await getAppBalance()).toEqual(deposited - withdrawn - gasPayment - 5000n);
    await expectBacked();
  });

  it('releases an exit once if nobody executed it before it was requested again', async () => {
    const deposited = await fundApp('public');
    const { first, requestAgain, getExits, contents } = await requestExitTwice();
    await warpTo(first.request.terms.deadline + 1n);
    expect(await getState(parseRelayRequestRecord(first.record))).toMatchObject({
      execution: 'expired',
      settlement: 'open',
    });

    const retry = await requestAgain();
    await expectExecutionError(first.tx, [first], 'RelayExecutor__DeadlinePassed(uint40)');
    await execute(retry.epoch, retry.tx, [first, retry]);
    await expectExecutionError(first.tx, [first], 'RelayExecutor__DeadlinePassed(uint40)');
    expect(await getExits()).toEqual([contents]);
    expect(await getState(parseRelayRequestRecord(retry.record))).toMatchObject({ execution: 'executed' });

    const firstSettled = await sendSettlement(await encodeSettlementOfRecord(first.epoch, first.record));
    expect(firstSettled).toMatchObject({ payee: zeroAddress, sponsorCredit: computeReservation(first.request.terms) });
    const { gasPayment } = await sendSettlement(await encodeSettlementOfRecord(retry.epoch, retry.record));
    await deliverCredit(await pushCredits(), 'public');
    const { total } = computeCost(retry.request.terms, { gasPayment, isLatencyTipEarned: false });
    expect(await getAppBalance()).toEqual(deposited - total);
    await expectBacked();
  });

  it.each(['first', 'second'])(
    'releases an exit once if the %s of two open requests executes before the other',
    async winnerName => {
      const deposited = await fundApp('public');
      const { first, requestAgain, getExits, contents } = await requestExitTwice();
      const retry = await requestAgain();
      const [winner, loser] = winnerName === 'first' ? [first, retry] : [retry, first];

      await execute(winner.epoch, winner.tx, [first, retry]);
      await expectExecutionError(loser.tx, [first, retry], 'TargetCallFailed(bytes)');
      expect(await getExits()).toEqual([contents]);
      const encodeSettlements = () =>
        Promise.all([winner, loser].map(({ epoch, record }) => encodeSettlementOfRecord(epoch, record)));
      const [settleWinner, settleLoser] = await encodeSettlements();
      const { gasPayment } = await sendSettlement(settleWinner);
      await expectVaultError(settleLoser, 'RelayVault__OutcomePending(bytes32,uint40)');

      await warpTo(loser.request.terms.deadline + 1n);
      expect(await sendSettlement(settleLoser)).toMatchObject({
        payee: zeroAddress,
        sponsorCredit: computeReservation(loser.request.terms),
      });
      await deliverCredit(await pushCredits(), 'private');
      const { total } = computeCost(winner.request.terms, { gasPayment, isLatencyTipEarned: false });
      expect(await getAppBalance()).toEqual(deposited - total);
      expect(await getExits()).toEqual([contents]);
      await expectBacked();
    },
  );

  it('refunds a request for an unknown executor with nothing but its record', async () => {
    const deposited = await fundApp('private');
    const [target, arg] = [EthAddress.random(), Fr.random()];
    const { maxAztecPerGas, maxPriorityAztecPerGas, relayTip, deadline } = await makeTerms();
    const prices = { maxAztecPerGas, maxPriorityAztecPerGas, relayTip, deadline };
    const terms = { ...prices, maxTotalGasLimit: 500_000, executionAuthorityId: 7 };
    const request = await buildCall(target, arg, terms);
    const { txHash } = await issue(request, 'call_l1', target, arg);
    const saved = serializeRelayRequestRecord(createRelayRequestRecord(deployment, request, txHash));
    // Anything else that was in memory about the transaction is gone.
    processTxs.mockClear();

    const record = parseRelayRequestRecord(saved);
    const epoch = await proveEpoch();
    const settlement = await encodeSettlementOfRecord(epoch, saved);
    await expectVaultError(settlement, 'RelayVault__OutcomePending(bytes32,uint40)');
    expect(await getState(record)).toEqual({ execution: 'pending', latency: 'none', settlement: 'open' });

    await warpTo(terms.deadline + 1n);
    expect(await getState(record)).toMatchObject({ execution: 'expired', settlement: 'open' });
    const { settled } = await sendSettlement(settlement);
    expect(settled).toEqual({ isLatencyTipEarned: false, credit: deposited - (await getAppBalance()) });
    expect(await getState(record, { ...settled, isCreditSent: false, isCreditDelivered: false })).toEqual({
      execution: 'expired',
      latency: 'none',
      settlement: 'credit-pending',
    });

    await deliverCredit(await pushCredits(), 'public');
    expect(await getAppBalance()).toEqual(deposited);
    await expectBacked();
  });
});
