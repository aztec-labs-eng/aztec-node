import { FeeAssetHandlerAbi } from '@aztec-foundation/l1-artifacts/FeeAssetHandlerAbi';
import { TestERC20Abi } from '@aztec-foundation/l1-artifacts/TestERC20Abi';

import { AztecNodeService } from '@aztec-labs/aztec-node';
import { DomainSeparator, MAX_PROCESSABLE_DA_GAS_PER_CHECKPOINT, MAX_PROCESSABLE_L2_GAS } from '@aztec-labs/constants';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { InboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { type Anvil, EthCheatCodes, RollupCheatCodes, describeWithAnvil, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { BlockNumber, CheckpointNumber, type EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { timesAsync } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DateProvider } from '@aztec-labs/foundation/timer';
import {
  RelayDeployerAbi,
  RelayDeployerBytecode,
  RelayExecutorAbi,
  RelayPortalMockAbi,
  RelayPortalMockBytecode,
  RelayTargetMockAbi,
  RelayTargetMockBytecode,
  RelayVaultAbi,
} from '@aztec-labs/l1-contracts.js';
import { RelayLedgerContractArtifact } from '@aztec-labs/noir-contracts.js/RelayLedger';
import { RelayAppTestContractArtifact } from '@aztec-labs/noir-test-contracts.js/RelayAppTest';
import { ContractStore } from '@aztec-labs/pxe/server';
import { Option } from '@aztec-labs/pxe/simulator';
import {
  type OutboxWitness,
  RELAY_DEBIT_SELECTOR_V1,
  RELAY_REQUESTED_EVENT_SELECTOR_V1,
  RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1,
  type RelayDeployment,
  RelayFlag,
  type RelayTerms,
  buildRelayCall,
  computeLedgerMessageLeaf,
  computeMaxTotalGasLimit,
  computeRelayContractAddresses,
  computeRelayRequestId,
  computeRequiredGasLimit,
  computeReservation,
  computeWithdrawalId,
  decodeDebitCalldata,
  decodeRequestPayload,
  encodeExecuteCalldata,
  relayCoreFromFields,
  relayCoreToAbi,
  resolveMessageReferences,
  toOutboxWitness,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { PublicProcessor } from '@aztec-labs/simulator/server';
import {
  type ContractArtifact,
  type EventSelector,
  FunctionSelector,
  encodeArguments,
  getAllFunctionAbis,
} from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { getContractInstanceFromInstantiationParams } from '@aztec-labs/stdlib/contract';
import { Gas, GasFees, GasSettings } from '@aztec-labs/stdlib/gas';
import { computeLogTag, computeVarArgsHash } from '@aztec-labs/stdlib/hash';
import type { PublicLog } from '@aztec-labs/stdlib/logs';
import { computeEpochOutHash, computeL2ToL1MembershipWitnessFromMessagesInEpoch } from '@aztec-labs/stdlib/messaging';
import type { PublicCallRequestWithCalldata, Tx, TxHash } from '@aztec-labs/stdlib/tx';
import { jest } from '@jest/globals';
import {
  type Hex,
  type TransactionReceipt,
  concat,
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  parseEventLogs,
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
  publicCalls: PublicCallRequestWithCalldata[];
  publicLogs: PublicLog[];
  messages: Fr[];
};

/** An epoch that L1 takes as proven. The simulated L2 has one block per checkpoint, and one transaction per block. */
type ProvenEpoch = { epochNumber: EpochNumber; firstCheckpoint: number; messages: Fr[][][][] };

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

  /** Checks that a call to the vault fails with a custom error. */
  const expectVaultError = async (data: Hex, error: string) => {
    // The transport of the other client hides what the node answers.
    const plainClient = createPublicClient({ chain: foundry, transport: http(rpcUrl) });
    await expect(plainClient.call({ to: vault, data })).rejects.toThrow(toFunctionSelector(error));
  };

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
    const { txHash, publicLogs, l2ToL1Msgs } = block!.body.txEffects[0];
    const [tx] = processTxs.mock.lastCall![0] as Tx[];
    return {
      txHash,
      blockNumber,
      publicCalls: tx.getPublicCallRequestsWithCalldata(),
      publicLogs,
      messages: l2ToL1Msgs,
    };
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
    const [{ args }] = parseEventLogs({ abi: RelayVaultAbi, logs: receipt.logs, eventName: 'CreditSent' });
    await syncL2();
    const call = [AztecAddress.fromStringUnsafe(args.app), args.amount, new Fr(args.messageIndex)];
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

  const getWitness = (epoch: ProvenEpoch, tx: L2Tx, message: Fr, index?: number): OutboxWitness => {
    const { epochNumber, firstCheckpoint, messages } = epoch;
    const checkpointIndex = tx.blockNumber - firstCheckpoint;
    return toOutboxWitness({
      epochNumber,
      numCheckpointsInEpoch: messages.length,
      ...computeL2ToL1MembershipWitnessFromMessagesInEpoch(messages, message, checkpointIndex, 0, 0, index),
    });
  };

  const getLedgerEvents = async (tx: L2Tx, selector: EventSelector) => {
    const tag = await computeLogTag(selector.toField(), DomainSeparator.EVENT_LOG_TAG);
    return tx.publicLogs
      .filter(log => log.contractAddress.equals(ledger) && log.fields[0].equals(tag))
      .map(log => log.fields.slice(1));
  };

  /** Reads the only request of a transaction from the call that pays for it. */
  const readRequest = (tx: L2Tx) => {
    const debitCalls = tx.publicCalls.filter(
      ({ request, calldata }) =>
        request.msgSender.equals(ledger) &&
        request.contractAddress.equals(ledger) &&
        calldata[0].equals(RELAY_DEBIT_SELECTOR_V1.toField()),
    );
    expect(debitCalls).toHaveLength(1);
    const { core, reservation, payloadFields } = decodeDebitCalldata(RELAY_DEBIT_SELECTOR_V1, debitCalls[0].calldata);
    return { core, reservation, payload: decodeRequestPayload(core, payloadFields) };
  };

  /** Executes the only request of a transaction, and returns the events and what the executor charged. */
  const execute = async (epoch: ProvenEpoch, tx: L2Tx) => {
    const { core, payload } = readRequest(tx);
    const references = resolveMessageReferences(payload!.messages, tx.txHash, [tx]);
    const witnesses = references.map(({ hash, index }) => getWitness(epoch, tx, hash, index));
    const { maxArgsLen, maxTotalGasLimit } = unpackRelayTerms(core);
    const { flags, fixedArgs, messages } = payload!;
    const gas = computeRequiredGasLimit(
      { maxArgsLen, fixedArgsLength: fixedArgs.length, flags, messageCount: messages.length },
      maxTotalGasLimit,
    );
    const calldata = encodeExecuteCalldata(buildRelayCall(core, payload!, { witnesses }), payee);
    const { logs } = await sendToL1(executor, calldata, gas);
    const [{ args }] = parseEventLogs({ abi: RelayExecutorAbi, logs, eventName: 'CallExecuted' });
    expect(args.gasPayment).toBeGreaterThan(0n);
    return { logs, charged: args.gasPayment };
  };

  /** Settles the only request of a transaction with what the event of the ledger tells. */
  const encodeSettle = async (epoch: ProvenEpoch, tx: L2Tx) => {
    const [fields, ...others] = await getLedgerEvents(tx, RELAY_REQUESTED_EVENT_SELECTOR_V1);
    expect(others).toEqual([]);
    const core = relayCoreFromFields(fields);
    const leaf = computeLedgerMessageLeaf(computeRelayRequestId(core, deployment), deployment);
    const items = [{ request: relayCoreToAbi(core), paymentWitness: getWitness(epoch, tx, leaf) }];
    return encodeFunctionData({ abi: RelayVaultAbi, functionName: 'settle', args: [items] });
  };

  const settle = async (epoch: ProvenEpoch, tx: L2Tx) => {
    const receipt = await sendToL1(vault, await encodeSettle(epoch, tx));
    const [{ args }] = parseEventLogs({ abi: RelayVaultAbi, logs: receipt.logs, eventName: 'RequestSettled' });
    return args;
  };

  const collect = async (beneficiary: EthAddress) => {
    const args = [beneficiary.toString()] as const;
    await sendToL1(vault, encodeFunctionData({ abi: RelayVaultAbi, functionName: 'collect', args }));
  };

  const pushCredits = () =>
    sendToL1(vault, encodeFunctionData({ abi: RelayVaultAbi, functionName: 'pushCredits', args: [app.toString()] }));

  /** Reads the only withdrawal of a transaction from the event of the ledger, and encodes the call that finalizes it. */
  const encodeFinalizeWithdrawal = async (epoch: ProvenEpoch, tx: L2Tx) => {
    const [fields, ...others] = await getLedgerEvents(tx, RELAY_WITHDRAWAL_REQUESTED_EVENT_SELECTOR_V1);
    expect(others).toEqual([]);
    const [appField, salt, amount, recipientField] = fields;
    const withdrawal = {
      app: AztecAddress.fromFieldUnsafe(appField),
      salt,
      amount: amount.toBigInt(),
      recipient: EthAddress.fromField(recipientField),
    };
    const leaf = computeLedgerMessageLeaf(computeWithdrawalId(withdrawal, deployment), deployment);
    return encodeFunctionData({
      abi: RelayVaultAbi,
      functionName: 'finalizeWithdrawal',
      args: [
        withdrawal.app.toString(),
        withdrawal.salt.toString(),
        withdrawal.amount,
        withdrawal.recipient.toString(),
        [getWitness(epoch, tx, leaf)],
      ],
    });
  };

  /** Terms of a request that has enough gas for its target, and pays more per gas than what it costs. */
  const makeTerms = async (
    params: { fixedArgsLength: number; flags: number; messageCount: number },
    overrides: Partial<RelayTerms> = {},
  ): Promise<RelayTerms> => {
    const maxArgsLen = 4096;
    const { maxFeePerGas } = await client.estimateFeesPerGas();
    const maxAztecPerGas = (4n * maxFeePerGas * 10n ** 12n) / (await rollup.getEthPerFeeAsset());
    return {
      maxTotalGasLimit: computeMaxTotalGasLimit({ maxArgsLen, ...params }, 300_000),
      maxArgsLen,
      maxAztecPerGas,
      maxPriorityAztecPerGas: maxAztecPerGas,
      executionAuthorityId: 0,
      relayTip: 5000n,
      deadline: (await getL1Time()) + 6n * HOUR,
      latencyTip: 0n,
      latencyDeadline: 0n,
      ...overrides,
    };
  };

  const encodeTerms = (terms: RelayTerms) =>
    Object.fromEntries(
      Object.entries(terms).map(([name, value]) => [name.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`), value]),
    );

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

    // The address of the ledger depends on the one of the vault, which does not exist yet.
    const deployer = client.account.address;
    const nonce = await client.getTransactionCount({ address: deployer });
    const predicted = computeRelayContractAddresses(EthAddress.fromString(deployer), nonce);
    ledger = await registerContract(RelayLedgerContractArtifact, predicted.vault.toField());
    await l2.mineDeploymentNullifiers([ledger]);
    await waitForSuccess(
      await client.deployContract({
        abi: RelayDeployerAbi,
        bytecode: RelayDeployerBytecode,
        args: [rollupAddress.toString(), ledger.toString(), deployer, predicted.vault.toString()],
      }),
    );
    vault = predicted.vault.toString();
    executor = predicted.executor.toString();
    deployment = {
      l1ChainId: foundry.id,
      rollupVersion: deployed.rollupVersion,
      ledger,
      vault: predicted.vault,
    };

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
    const terms = await makeTerms(
      { fixedArgsLength: 32, flags: 0, messageCount: 0 },
      { latencyTip: 3000n, latencyDeadline: (await getL1Time()) + 6n * HOUR },
    );
    const reservation = computeReservation(terms);
    const arg = Fr.random();
    const tx = await callApp('call_l1', encodeTerms(terms), Fr.random(), EthAddress.fromString(target!), arg);
    expect(await getAppBalance()).toEqual(deposited - reservation);
    await expectBacked(reservation);

    const epoch = await proveEpoch();
    const { logs, charged } = await execute(epoch, tx);
    const [call] = parseEventLogs({ abi: RelayTargetMockAbi, logs });
    expect(call.args).toMatchObject({ sender: getAddress(executor), data: concat(['0x11223344', arg.toString()]) });

    const { gasPayment, sponsorCredit } = await settle(epoch, tx);
    expect(gasPayment).toEqual(charged);
    expect(sponsorCredit).toEqual(reservation - gasPayment - 8000n);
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

  it('returns all to the app if nobody executes the call before its deadline', async () => {
    const deposited = await fundApp('private');
    const terms = await makeTerms({ fixedArgsLength: 32, flags: 0, messageCount: 0 });
    const tx = await callApp('call_l1', encodeTerms(terms), Fr.random(), EthAddress.random(), Fr.random());

    const epoch = await proveEpoch();
    await expectVaultError(await encodeSettle(epoch, tx), 'RelayVault__OutcomePending(bytes32,uint40)');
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
    expect(readRequest(tx)).toMatchObject({ reservation: 3000n, payload: undefined });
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

  it('executes an exit that consumes two messages of its transaction', async () => {
    const deposited = await fundApp('public');
    const outbox = (await rollup.getRollupAddresses()).outboxAddress;
    const { contractAddress: portal } = await waitForSuccess(
      await client.deployContract({
        abi: RelayPortalMockAbi,
        bytecode: RelayPortalMockBytecode,
        args: [outbox.toString(), BigInt(deployment.rollupVersion), app.toString()],
      }),
    );
    const terms = await makeTerms({ fixedArgsLength: 96, flags: RelayFlag.WITNESSES, messageCount: 2 });
    const contents = [Fr.random(), Fr.random()];
    const portalAddress = EthAddress.fromString(portal!);
    const tx = await callApp('exit_and_request_relay', encodeTerms(terms), Fr.random(), portalAddress, contents);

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
    expect(await getAppBalance()).toEqual(0n);

    await sendToL1(vault, await encodeFinalizeWithdrawal(await proveEpoch(), tx));
    expect(await getTokens(recipient)).toEqual(deposited);
    await expectBacked();
  });

  it('finalizes a withdrawal with a request of the same transaction', async () => {
    const deposited = await fundApp('public');
    const recipient = EthAddress.random();
    const terms = await makeTerms({ fixedArgsLength: 160, flags: RelayFlag.WITNESSES, messageCount: 1 });
    const withdrawn = deposited / 2n;
    const { vault: vaultAddress } = deployment;
    const tx = await callApp(
      'withdraw_and_request_relay',
      vaultAddress,
      encodeTerms(terms),
      Fr.random(),
      withdrawn,
      recipient,
    );
    expect(await getAppBalance()).toEqual(deposited - withdrawn - computeReservation(terms));

    const epoch = await proveEpoch();
    const { charged } = await execute(epoch, tx);
    expect(await getTokens(recipient)).toEqual(withdrawn);
    // The event tells of the same withdrawal that the request finalized.
    await expectVaultError(await encodeFinalizeWithdrawal(epoch, tx), 'Outbox__AlreadyNullified(uint256,uint256)');

    const { gasPayment } = await settle(epoch, tx);
    expect(gasPayment).toEqual(charged);
    expect(await getTokens(payee)).toEqual(gasPayment + 4500n);
    await deliverCredit(await pushCredits(), 'public');
    expect(await getAppBalance()).toEqual(deposited - withdrawn - gasPayment - 5000n);
    await expectBacked();
  });
});
