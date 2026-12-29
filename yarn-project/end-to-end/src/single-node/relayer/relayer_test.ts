import { TestERC20Abi } from '@aztec-foundation/l1-artifacts';

import { type AztecNodeConfig, AztecNodeService, registerAztecNodeRpcHandlers } from '@aztec-labs/aztec-node';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { type ContractFunctionInteraction, NO_WAIT } from '@aztec-labs/aztec.js/contracts';
import { L1TokenManager } from '@aztec-labs/aztec.js/ethereum';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { Logger } from '@aztec-labs/aztec.js/log';
import { waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { waitForTx } from '@aztec-labs/aztec.js/node';
import type { TxHash, TxReceipt } from '@aztec-labs/aztec.js/tx';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import type { DeployAztecL1ContractsReturnType } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { asyncPool } from '@aztec-labs/foundation/async-pool';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { type BlockNumber, type CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { sum, times } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { randomBytes } from '@aztec-labs/foundation/crypto/random';
import { createSafeJsonRpcClient, makeFetch } from '@aztec-labs/foundation/json-rpc/client';
import {
  type NamespacedApiHandlers,
  createNamespacedSafeJsonRpcServer,
  startHttpRpcServer,
} from '@aztec-labs/foundation/json-rpc/server';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { bufferToHex } from '@aztec-labs/foundation/string';
import {
  RelayExecutorAbi,
  RelayPortalMockAbi,
  RelayPortalMockBytecode,
  RelayTargetMockAbi,
  RelayTargetMockBytecode,
  RelayVaultAbi,
} from '@aztec-labs/l1-contracts.js';
import { ethPrivateKeySchema } from '@aztec-labs/node-keystore/schemas';
import type { RelayLedgerContract } from '@aztec-labs/noir-contracts.js/RelayLedger';
import { RelayAppTestContract } from '@aztec-labs/noir-test-contracts.js/RelayAppTest';
import { registerPhantomGossipPeer } from '@aztec-labs/p2p/test-helpers';
import { deployProofForwarder } from '@aztec-labs/relay-deployment';
import { deployRelayLedger, getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import { deployRelayForTests } from '@aztec-labs/relay-deployment/test';
import {
  type IssuedRelayRequest,
  type OverheadParams,
  type RelayDeployment,
  type RelayManifest,
  type RelayTerms,
  computeMaxTotalGasLimit,
  computeRelayRequestId,
  findDebitCalls,
  findIssuedRequests,
  relayTermsToNoir,
  toRelayDeployment,
} from '@aztec-labs/relay-lib';
import type { SequencerClient } from '@aztec-labs/sequencer-client';
import { RevertCode } from '@aztec-labs/stdlib/avm';
import {
  type ContractInstanceWithAddress,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';
import { getEpochAtSlot } from '@aztec-labs/stdlib/epoch-helpers';
import { type RelayerApi, RelayerApiSchema, type RelayerStatus } from '@aztec-labs/stdlib/interfaces/server';
import { join } from 'path';
import { type Hex, type TransactionReceipt, encodeFunctionData, parseEventLogs } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { L1_DIRECT_WRITE_ACCOUNT_INDEX, MNEMONIC, PIPELINING_SETUP_OPTS } from '../../fixtures/fixtures.js';
import { getPrivateKeyFromIndex } from '../../fixtures/utils.js';
import { waitForProvenBlock } from '../../fixtures/wait_helpers.js';
import { NO_REORG_SUBMISSION_EPOCHS } from '../setup.js';
import {
  type ProverNodeTestOpts,
  SingleNodeTestContext,
  type SingleNodeTestOpts,
} from '../single_node_test_context.js';

/** Index of the first account of a relayer. Far from the first ones, which the context gives to the nodes in order. */
const FIRST_RELAYER_ACCOUNT_INDEX = 10;

const ACCOUNTS_PER_RELAYER = 2;

/** Longest time between the block that a transaction is built on and the deadline of its relay request. */
const MAX_EXECUTION_WINDOW_S = 7n * 24n * 3600n;

/** More than what fits in the balance of an app. */
const TEST_TOKENS = 2n ** 130n;

/** Enough for all the requests of a test file, whatever L1 gas costs. */
const APP_DEPOSIT = 100_000n * 10n ** 18n;

/** Who runs a relayer. */
export type RelayerOperator = {
  /** Private keys of the L1 accounts of the relayer. */
  readonly keys: Hex[];
  /** L1 address that receives what the relayer earns for its executions. */
  readonly payee: EthAddress;
  /** ID of the prover in the same node, which is also the L1 address that receives its latency tips. */
  readonly proverId: EthAddress;
  readonly dataDirectory: string;
};

/** A relay request, whether or not a block has it. */
type RequestId = Pick<IssuedRelayRequest, 'id'>;

/** A credit that the vault sent to an app, ready to be delivered. */
export type RelayCredit = { app: AztecAddress; amount: bigint; leafIndex: Fr };

/** Share of the relay tips that goes to the protocol, in basis points. */
export const RELAY_FEE_BPS = 1000n;

/**
 * A sequencer without a relayer, the relay contracts on both chains, and an app with a balance to pay for requests.
 * Tests start the relayer in a second node, which also proves the epochs, and can stop it and start it again on the
 * same data. That node gets the transactions from the gossip of the first, as any full node does. There can be more
 * relayers, each in its own node.
 *
 * L1 contracts and the first deposit are in place before the first node starts.
 */
export class RelayerTest extends SingleNodeTestContext {
  public deployment!: RelayDeployment;
  public manifest!: RelayManifest;
  public executor!: EthAddress;
  /** L1 side of the app. */
  public portal!: EthAddress;
  public tokens!: L1TokenManager;
  /** What was deposited in the vault for the app, all of which is in its balance in the ledger after the setup. */
  public deposited!: bigint;

  public ledger!: RelayLedgerContract;
  public app!: RelayAppTestContract;
  /** Account that sends the L2 transactions. */
  public user!: AztecAddress;
  /** Sends L1 transactions that anyone could send. No node uses its account, which has enough AZTEC for any deposit. */
  public anyone!: ExtendedViemWalletClient;

  /** L1 address that receives the protocol fee. */
  public readonly feeRecipient = EthAddress.random();

  /** The first one is there after the setup. */
  private readonly operators: RelayerOperator[] = [];
  private appInstance!: ContractInstanceWithAddress;
  private depositReceipt!: TransactionReceipt;
  /** Timestamp of the first L2 block on which a request with the last deadline possible pays the protocol fee. */
  private feeAppliesFrom!: bigint;

  /** Who runs the relayer, if a test does not say otherwise. */
  public get operator(): RelayerOperator {
    return this.operators[0];
  }

  /** L1 address that receives what the relayer earns. */
  public get payee(): EthAddress {
    return this.operator.payee;
  }

  /** L1 accounts of the relayer. */
  public get relayerAccounts(): EthAddress[] {
    return getAccounts(this.operator);
  }

  /** The only sequencer. Tests can pause it, so that no block has the transactions that they send. */
  public get sequencer(): SequencerClient {
    return this.getSequencers([this.context.aztecNodeService])[0];
  }

  public override async setup(opts: SingleNodeTestOpts = {}) {
    await super.setup({
      ...PIPELINING_SETUP_OPTS,
      numberOfAccounts: 1,
      aztecEpochDuration: 4,
      // The only prover is the node of the relayer, which tests stop.
      startProverNode: false,
      aztecProofSubmissionEpochs: NO_REORG_SUBMISSION_EPOCHS,
      mockGossipSubNetwork: true,
      // The nodes would otherwise raise the priority fee over their own last transactions each time, until the relayer
      // finds gas too expensive.
      priorityFeeBumpPercentage: 0,
      ...opts,
      deployExtraL1Contracts: ({ l1Client, deployL1ContractsValues, logger }) =>
        this.setupL1(l1Client, deployL1ContractsValues, logger),
    });
    const { wallet, accounts, config, deployL1ContractsValues } = this.context;
    // The sequencer does not take transactions or propose without peers, and it has none while the relayer is stopped.
    await registerPhantomGossipPeer(this.context.mockGossipSubNetwork!);
    this.user = accounts[0];
    this.addOperator();
    this.anyone = createExtendedL1Client(
      config.l1RpcUrls,
      MNEMONIC,
      undefined,
      undefined,
      L1_DIRECT_WRITE_ACCOUNT_INDEX,
    );
    const { feeJuiceAddress, feeAssetHandlerAddress } = deployL1ContractsValues.l1ContractAddresses;
    this.tokens = new L1TokenManager(feeJuiceAddress, feeAssetHandlerAddress, this.anyone, this.logger);

    this.app = await this.registerApp(this.appInstance);
    this.ledger = await deployRelayLedger(wallet, this.context.aztecNode, this.manifest, { from: this.user });
    await this.deliverCredit(this.depositReceipt);
  }

  /** Adds an app to the wallet. It only has private functions, so it does not have to be deployed. */
  public async registerApp(instance?: ContractInstanceWithAddress): Promise<RelayAppTestContract> {
    const { wallet } = this.context;
    const app = instance ?? (await createAppInstance());
    await wallet.registerContract(app, RelayAppTestContract.artifact);
    return RelayAppTestContract.at(app.address, wallet);
  }

  /** Returns someone else who can run a relayer, with other accounts. Anvil only gives ETH to the first 20 by default. */
  public addOperator(accounts = ACCOUNTS_PER_RELAYER): RelayerOperator {
    const firstIndex = FIRST_RELAYER_ACCOUNT_INDEX + sum(this.operators.map(({ keys }) => keys.length));
    const operator: RelayerOperator = {
      keys: times(accounts, i => bufferToHex(getPrivateKeyFromIndex(firstIndex + i)!)),
      payee: EthAddress.random(),
      proverId: EthAddress.random(),
      dataDirectory: join(this.context.config.dataDirectory!, `relayer-${randomBytes(8).toString('hex')}`),
    };
    this.operators.push(operator);
    return operator;
  }

  /** Starts a node with a relayer, or starts it again if it was stopped, and waits until the relayer runs. */
  public async startRelayer(overrides: ProverNodeTestOpts = {}, operator = this.operator): Promise<AztecNodeService> {
    const { dataDirectory, proverId } = operator;
    const config = { ...this.getRelayerConfig(operator), dataDirectory, proverId };
    return await waitUntilRelayerRuns(await this.createProverNode({ ...config, ...overrides }));
  }

  /** Starts a node with a relayer and without a prover, and waits until the relayer runs. It cannot start again. */
  public async startStandaloneRelayer(overrides: Partial<AztecNodeConfig> = {}): Promise<AztecNodeService> {
    const config = this.getRelayerConfig(this.operator);
    return await waitUntilRelayerRuns(await this.createNonValidatorNode({ ...config, ...overrides }));
  }

  /**
   * Stops the node with a relayer. If it was the last one created, the next prover node takes the L1 account of its
   * prover. Otherwise do not create more, since they would take the account of another.
   */
  public async stopRelayer(node: AztecNodeService): Promise<void> {
    await node.stop();
    this.proverNodes = this.proverNodes.filter(other => other !== node);
  }

  /** Asks the admin API of a node for the status of its relayer, over HTTP. */
  public async getRelayerStatus(node: AztecNodeService): Promise<RelayerStatus> {
    const adminServices: NamespacedApiHandlers = {};
    registerAztecNodeRpcHandlers(node, {}, adminServices);
    const server = await startHttpRpcServer(createNamespacedSafeJsonRpcServer(adminServices), { host: '127.0.0.1' });
    using resources = new DisposableStack();
    resources.defer(() => server.close());
    const client = createSafeJsonRpcClient<RelayerApi>(`http://127.0.0.1:${server.port}`, RelayerApiSchema, {
      namespaceMethods: 'relayer',
      fetch: makeFetch([], true),
    });
    return await client.getStatus();
  }

  /**
   * Pauses the sequencer, and waits until all blocks have a checkpoint and their state is in some other nodes, which
   * would otherwise reject the transactions built on them.
   * @returns The last block.
   */
  public async pauseSequencer(nodes: AztecNodeService[] = []): Promise<BlockNumber> {
    const { aztecNode, aztecNodeService } = this.context;
    await this.sequencer.pause();
    const last = await retryUntil(
      async () => {
        // The node drops a block whose checkpoint is late, and gets it back once it sees that checkpoint on L1.
        const onL1 = await this.rollup.getCheckpointNumber();
        const [proposed, checkpointed, checkpoint] = await Promise.all([
          aztecNode.getBlockNumber(),
          aztecNode.getBlockNumber('checkpointed'),
          aztecNode.getCheckpointNumber('checkpointed'),
        ]);
        return proposed === checkpointed && checkpoint === onL1 ? checkpointed : undefined;
      },
      'node has all the checkpoints',
      120,
      0.25,
    );
    await this.waitForLastBlock([aztecNodeService, ...nodes], last);
    return last;
  }

  /** Waits until a block is the last one in the state of some nodes, whether they have to go forward or back to it. */
  public async waitForLastBlock(nodes: AztecNodeService[], last: BlockNumber): Promise<void> {
    await retryUntil(
      async () => {
        const statuses = await Promise.all(nodes.map(node => node.getWorldStateSyncStatus()));
        return statuses.every(({ latestBlockNumber }) => latestBlockNumber === last);
      },
      `nodes are at block ${last}`,
      120,
      0.25,
    );
  }

  /**
   * Pauses the sequencer and makes L1 take all blocks as proven, without any proof. No prune can remove them any more.
   * @returns The last block.
   */
  public async skipProofs(nodes: AztecNodeService[] = []): Promise<BlockNumber> {
    const last = await this.pauseSequencer(nodes);
    await this.context.cheatCodes.rollup.markAsProven();
    await Promise.all([this.context.aztecNode, ...nodes].map(node => waitForProvenBlock(node, last)));
    return last;
  }

  /** Returns the timestamp of the last block that a new transaction can be built on. */
  public async getAnchorTimestamp(): Promise<bigint> {
    const block = await this.context.aztecNode.getBlockData('checkpointed');
    return block?.header.globalVariables.timestamp ?? 0n;
  }

  /**
   * Returns terms that pay for a call, and later for its settlement, at up to four times the current L1 fees. Their
   * deadline is the last one that the
   * ledger accepts, and waits until the protocol fee applies to it.
   */
  public async makeTerms(params: Omit<OverheadParams, 'maxArgsLen'>, targetGas: number): Promise<RelayTerms> {
    const maxArgsLen = 4096;
    const anchorTimestamp = await retryUntil(
      async () => {
        const timestamp = await this.getAnchorTimestamp();
        return timestamp >= this.feeAppliesFrom ? timestamp : undefined;
      },
      'protocol fee applies',
      this.L2_SLOT_DURATION_IN_S * 10,
      0.5,
    );
    const [{ maxFeePerGas }, ethPerFeeAsset] = await Promise.all([
      this.l1Client.estimateFeesPerGas(),
      this.rollup.getEthPerFeeAsset(),
    ]);
    const maxAztecPerGas = (4n * maxFeePerGas * 10n ** 12n) / ethPerFeeAsset;
    return {
      maxTotalGasLimit: computeMaxTotalGasLimit({ maxArgsLen, ...params }, targetGas),
      maxArgsLen,
      maxAztecPerGas,
      maxPriorityAztecPerGas: maxAztecPerGas,
      executionAuthorityId: 0,
      relayTip: 400_000n * maxAztecPerGas,
      deadline: anchorTimestamp + MAX_EXECUTION_WINDOW_S,
      latencyTip: 0n,
      latencyDeadline: 0n,
    };
  }

  /** Sends the two messages of an exit from the app to its portal, and requests the L1 call that consumes them. */
  public async exitAndRequestRelay(contents: Fr[], terms: RelayTerms): Promise<TxReceipt> {
    const { receipt } = await this.app.methods
      .exit_and_request_relay(this.ledger.address, relayTermsToNoir(terms), Fr.random(), this.portal, contents)
      .send({ from: this.user });
    return receipt;
  }

  /** Returns the only relay request of a transaction in the L2 chain. */
  public async getRequest(txHash: TxHash): Promise<IssuedRelayRequest> {
    const effect = await this.context.aztecNode.getTxEffect(txHash);
    const { requests, rejected } = await findIssuedRequests(effect!.data, this.deployment);
    if (requests.length !== 1 || rejected.length > 0) {
      throw new Error(`Found ${requests.length} requests and ${rejected.length} invalid ones in ${txHash}`);
    }
    return requests[0];
  }

  /** Returns the only relay request that a transaction in the mempool would make. */
  public async getPendingRequest(txHash: TxHash): Promise<RequestId> {
    const tx = await this.context.aztecNode.getTxByHash(txHash);
    const calls = tx ? findDebitCalls(tx, { revertCode: RevertCode.OK }, this.deployment.ledger) : [];
    if (calls.length !== 1) {
      throw new Error(`Found ${calls.length} requests in pending transaction ${txHash}`);
    }
    return { id: computeRelayRequestId(calls[0].core, this.deployment) };
  }

  /**
   * Sends a transaction at the start of an epoch, and pauses the sequencer once a checkpoint has it. No later epoch has
   * blocks until the sequencer starts again, so that no proof can come after the one of this epoch. The vault only
   * learns of a proof before the next one, so without this a latency tip would depend on how fast the nodes are.
   */
  public async sendInLastEpoch(interaction: ContractFunctionInteraction): Promise<TxReceipt> {
    const { aztecNode } = this.context;
    await this.sequencer.pause();
    const { txHash } = await interaction.send({ from: this.user, wait: NO_WAIT });
    const epoch = EpochNumber(this.epochCache.getEpochAndSlotNow().epoch + 1);
    await this.warpToEpochStart(epoch, { leadSlots: 0 });
    await this.sequencer.start();
    const receipt = await waitForTx(aztecNode, txHash);
    await this.sequencer.pause();

    const last = await aztecNode.getBlockData(await aztecNode.getBlockNumber());
    const lastEpoch = getEpochAtSlot(last!.header.globalVariables.slotNumber, this.constants);
    if (receipt.epochNumber !== lastEpoch) {
      throw new Error(`Transaction ${txHash} is in epoch ${receipt.epochNumber}, but there are blocks in ${lastEpoch}`);
    }
    return receipt;
  }

  /**
   * Skips to the end of the epoch of an L2 block, so that it can be proven.
   * @param opts - Pass `leadSlots: 0` if the sequencer is paused, since then it does not need any time before that.
   */
  public async endEpochOf(blockNumber: BlockNumber, opts?: { leadSlots?: number }): Promise<void> {
    const block = await this.context.aztecNode.getBlockData(blockNumber);
    const epoch = getEpochAtSlot(block!.header.globalVariables.slotNumber, this.constants);
    await this.warpToEpochStart(epoch + 1, opts);
  }

  /** Returns the ETH that the accounts of the relayer have. */
  public async getRelayerEth(): Promise<bigint> {
    const balances = await Promise.all(
      this.relayerAccounts.map(account => this.l1Client.getBalance({ address: account.toString() })),
    );
    return sumBigint(balances);
  }

  /** Returns the receipts of all the L1 transactions of the accounts of a relayer, including those that reverted. */
  public async getRelayerReceipts(operator: RelayerOperator): Promise<TransactionReceipt[]> {
    const accounts = getAccounts(operator);
    const numbers = times(Number(await this.l1Client.getBlockNumber()) + 1, BigInt);
    const blocks = await asyncPool(10, numbers, blockNumber =>
      this.l1Client.getBlock({ blockNumber, includeTransactions: true }),
    );
    const sent = blocks
      .flatMap(({ transactions }) => transactions)
      .filter(({ from }) => accounts.some(account => account.equals(EthAddress.fromString(from))));
    return await Promise.all(sent.map(({ hash }) => this.l1Client.getTransactionReceipt({ hash })));
  }

  /** Returns how many L1 transactions the accounts of the relayer have in the chain, including those that reverted. */
  public async getRelayerTxCount(): Promise<number> {
    const counts = await Promise.all(
      this.relayerAccounts.map(account => this.l1Client.getTransactionCount({ address: account.toString() })),
    );
    return sum(counts);
  }

  /** Returns the executions of a request on L1. */
  public getExecutions({ id }: RequestId) {
    return this.l1Client.getContractEvents({
      address: this.executor.toString(),
      abi: RelayExecutorAbi,
      eventName: 'CallExecuted',
      args: { requestId: id.toString() },
      fromBlock: 0n,
      strict: true,
    });
  }

  /** Returns the settlements of a request on L1. */
  public getSettlements({ id }: RequestId) {
    return this.l1Client.getContractEvents({
      address: this.deployment.vault.toString(),
      abi: RelayVaultAbi,
      eventName: 'RequestSettled',
      args: { requestId: id.toString() },
      fromBlock: 0n,
      strict: true,
    });
  }

  /** The contract that submits the proofs of provers and records them in the vault. */
  public get proofForwarder(): EthAddress {
    return this.manifest.proofForwarder!;
  }

  /** Waits until the vault learns that a checkpoint is proven, and returns the event. */
  public waitForProofObservation(checkpoint: CheckpointNumber) {
    return retryUntil(
      async () => {
        const events = await this.l1Client.getContractEvents({
          address: this.deployment.vault.toString(),
          abi: RelayVaultAbi,
          eventName: 'ProofObserved',
          fromBlock: 0n,
          strict: true,
        });
        return events.find(({ args }) => args.firstNewCheckpoint <= checkpoint && checkpoint <= args.lastNewCheckpoint);
      },
      `proof of checkpoint ${checkpoint} is observed`,
      300,
      0.5,
    );
  }

  /** Waits until a request is executed on L1, and returns the event. */
  public waitForExecution(request: RequestId) {
    return retryUntil(async () => (await this.getExecutions(request)).at(0), 'request is executed', 240, 0.5);
  }

  /** Waits until a request is settled on L1, and returns the event. */
  public waitForSettlement(request: RequestId) {
    return retryUntil(async () => (await this.getSettlements(request)).at(0), 'request is settled', 240, 0.5);
  }

  /** Deploys an L1 contract that accepts any call, and logs it. */
  public async deployTarget(): Promise<EthAddress> {
    return (await deployL1Contract(this.anyone, RelayTargetMockAbi, RelayTargetMockBytecode)).address;
  }

  /** Calls the vault from an account that has nothing to do with the app or the relayer. */
  public async callVault(
    functionName: 'pushCredits' | 'collect',
    address: AztecAddress | EthAddress,
  ): Promise<TransactionReceipt> {
    const to = this.deployment.vault.toString();
    const data = encodeFunctionData({ abi: RelayVaultAbi, functionName, args: [address.toString()] });
    return this.waitForSuccess(this.anyone, await this.anyone.sendTransaction({ to, data }));
  }

  /** Deposits AZTEC in the vault for an app, from an account that has nothing to do with it. */
  public async deposit(app: AztecAddress, amount: bigint): Promise<TransactionReceipt> {
    const to = this.deployment.vault.toString();
    await this.tokens.approve(amount, to, 'relay vault');
    const data = encodeFunctionData({ abi: RelayVaultAbi, functionName: 'deposit', args: [app.toString(), amount] });
    return this.waitForSuccess(this.anyone, await this.anyone.sendTransaction({ to, data }));
  }

  /** Waits until L2 transactions can consume the credit that a transaction of the vault sent. */
  public async waitForCredit(receipt: TransactionReceipt): Promise<RelayCredit> {
    const [{ args }] = parseEventLogs({ abi: RelayVaultAbi, logs: receipt.logs, eventName: 'CreditSent' });
    await waitForL1ToL2MessageReady(this.context.aztecNode, Fr.fromHexString(args.messageHash), {
      timeoutSeconds: this.L2_SLOT_DURATION_IN_S * 10,
      chainTip: 'checkpointed',
    });
    return {
      app: AztecAddress.fromStringUnsafe(args.app),
      amount: args.amount,
      leafIndex: new Fr(args.messageIndex),
    };
  }

  /** Delivers on L2 the credit that a transaction of the vault sent, as anyone who sees its event can. */
  public async deliverCredit(receipt: TransactionReceipt): Promise<bigint> {
    const { app, amount, leafIndex } = await this.waitForCredit(receipt);
    await this.ledger.methods.credit_public(app, amount, leafIndex).send({ from: this.user });
    return amount;
  }

  /** Returns what an app can spend, according to the ledger. */
  public async getAppBalance(app = this.app.address): Promise<bigint> {
    const { result } = await this.ledger.methods.balance_of(app).simulate({ from: this.user });
    return result;
  }

  /** Returns the AZTEC of an L1 address, apart from what it can collect. */
  public getTokens(owner: EthAddress): Promise<bigint> {
    return this.tokens.getL1TokenBalance(owner.toString());
  }

  private getRelayerConfig({ keys, payee }: RelayerOperator): Partial<AztecNodeConfig> {
    return {
      relayerEnabled: true,
      relayerVaultAddress: this.deployment.vault,
      relayerPayeeAddress: payee,
      relayerPublisherPrivateKeys: keys.map(key => new SecretValue(ethPrivateKeySchema.parse(key))),
      relayerExecutionRoute: 'ordinary',
      relayerMinProfitWei: 10n ** 12n,
    };
  }

  /** Deploys the relay contracts and the portal of the app, schedules the protocol fee, and deposits for the app. */
  private async setupL1(
    l1Client: ExtendedViemWalletClient,
    { l1ContractAddresses, rollupVersion }: DeployAztecL1ContractsReturnType,
    logger: Logger,
  ): Promise<void> {
    const { rollupAddress, outboxAddress, feeJuiceAddress, feeAssetHandlerAddress } = l1ContractAddresses;
    const owner = l1Client.account.address;
    const release = await getRelayRelease();
    const manifest = await deployRelayForTests(l1Client, { rollup: rollupAddress }, release);
    // Provers that know the vault find it by themselves.
    this.manifest = await deployProofForwarder(l1Client, manifest, release);
    this.deployment = toRelayDeployment(this.manifest);
    this.executor = this.manifest.executors[0].address;
    const { vault } = this.deployment;
    this.appInstance = await createAppInstance();
    const { address: app } = this.appInstance;
    ({ address: this.portal } = await deployL1Contract(l1Client, RelayPortalMockAbi, RelayPortalMockBytecode, [
      outboxAddress.toString(),
      BigInt(rollupVersion),
      app.toString(),
    ]));

    const callVault = async (data: Hex) =>
      this.waitForSuccess(l1Client, await l1Client.sendTransaction({ to: vault.toString(), data }));
    // Fees need a notice of a bit more than the longest time that a request can last.
    this.feeAppliesFrom = (await l1Client.getBlock()).timestamp + 30n;
    const effectiveAt = this.feeAppliesFrom + MAX_EXECUTION_WINDOW_S;
    await callVault(
      encodeFunctionData({
        abi: RelayVaultAbi,
        functionName: 'scheduleFeePolicy',
        args: [Number(effectiveAt), Number(RELAY_FEE_BPS), this.feeRecipient.toString()],
      }),
    );

    // The deployer of the token can still mint any amount.
    const anyone = privateKeyToAddress(bufferToHex(getPrivateKeyFromIndex(L1_DIRECT_WRITE_ACCOUNT_INDEX)!));
    this.deposited = APP_DEPOSIT;
    for (const [to, amount] of [
      [anyone, TEST_TOKENS],
      [owner, this.deposited],
    ] as const) {
      const data = encodeFunctionData({ abi: TestERC20Abi, functionName: 'mint', args: [to, amount] });
      await this.waitForSuccess(l1Client, await l1Client.sendTransaction({ to: feeJuiceAddress.toString(), data }));
    }

    const tokens = new L1TokenManager(feeJuiceAddress, feeAssetHandlerAddress, l1Client, logger);
    await tokens.approve(this.deposited, vault.toString(), 'relay vault');
    this.depositReceipt = await callVault(
      encodeFunctionData({ abi: RelayVaultAbi, functionName: 'deposit', args: [app.toString(), this.deposited] }),
    );
  }

  private async waitForSuccess(client: ExtendedViemWalletClient, hash: Hex): Promise<TransactionReceipt> {
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') {
      throw new Error(`L1 transaction ${hash} failed`);
    }
    return receipt;
  }
}

function createAppInstance(): Promise<ContractInstanceWithAddress> {
  return getContractInstanceFromInstantiationParams(RelayAppTestContract.artifact, { salt: Fr.random() });
}

function getAccounts({ keys }: RelayerOperator): EthAddress[] {
  return keys.map(key => EthAddress.fromString(privateKeyToAddress(key)));
}

async function waitUntilRelayerRuns(node: AztecNodeService): Promise<AztecNodeService> {
  await retryUntil(async () => (await node.getRelayer()!.getStatus()).state === 'running', 'relayer runs', 60, 0.5);
  return node;
}
