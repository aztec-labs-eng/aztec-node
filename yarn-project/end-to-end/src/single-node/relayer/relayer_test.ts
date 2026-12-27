import { TestERC20Abi } from '@aztec-foundation/l1-artifacts';

import { type AztecNodeConfig, AztecNodeService, registerAztecNodeRpcHandlers } from '@aztec-labs/aztec-node';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { L1TokenManager } from '@aztec-labs/aztec.js/ethereum';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { Logger } from '@aztec-labs/aztec.js/log';
import { waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import type { TxHash, TxReceipt } from '@aztec-labs/aztec.js/tx';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import type { DeployAztecL1ContractsReturnType } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { sum } from '@aztec-labs/foundation/collection';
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
  RelayVaultAbi,
} from '@aztec-labs/l1-contracts.js';
import { ethPrivateKeySchema } from '@aztec-labs/node-keystore/schemas';
import type { RelayLedgerContract } from '@aztec-labs/noir-contracts.js/RelayLedger';
import { RelayAppTestContract } from '@aztec-labs/noir-test-contracts.js/RelayAppTest';
import { registerPhantomGossipPeer } from '@aztec-labs/p2p/test-helpers';
import { deployRelayLedger, getRelayRelease } from '@aztec-labs/relay-deployment/ledger';
import { deployRelayForTests } from '@aztec-labs/relay-deployment/test';
import {
  type IssuedRelayRequest,
  type OverheadParams,
  type RelayDeployment,
  type RelayManifest,
  type RelayTerms,
  computeMaxTotalGasLimit,
  findIssuedRequests,
  relayTermsToNoir,
  toRelayDeployment,
} from '@aztec-labs/relay-lib';
import {
  type ContractInstanceWithAddress,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';
import { type RelayerApi, RelayerApiSchema, type RelayerStatus } from '@aztec-labs/stdlib/interfaces/server';
import { join } from 'path';
import { type Hex, type TransactionReceipt, encodeFunctionData, parseEventLogs } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';

import { L1_DIRECT_WRITE_ACCOUNT_INDEX, MNEMONIC, PIPELINING_SETUP_OPTS } from '../../fixtures/fixtures.js';
import { getPrivateKeyFromIndex } from '../../fixtures/utils.js';
import { NO_REORG_SUBMISSION_EPOCHS } from '../setup.js';
import { SingleNodeTestContext, type SingleNodeTestOpts } from '../single_node_test_context.js';

/** Far from the first ones, which the context gives to the nodes in order. */
const RELAYER_ACCOUNT_INDEXES = [10, 11];

/** Longest time between the block that a transaction is built on and the deadline of its relay request. */
const MAX_EXECUTION_WINDOW_S = 7n * 24n * 3600n;

/** More than what fits in the balance of an app. */
const TEST_TOKENS = 2n ** 130n;

/** A credit that the vault sent to an app, ready to be delivered. */
export type RelayCredit = { app: AztecAddress; amount: bigint; leafIndex: Fr };

/** Share of the relay tips that goes to the protocol, in basis points. */
export const RELAY_FEE_BPS = 1000n;

/**
 * A sequencer without a relayer, the relay contracts on both chains, and an app with a balance to pay for requests.
 * Tests start the relayer in a second node, which also proves the epochs, and can stop it and start it again on the
 * same data. That node gets the transactions from the gossip of the first, as any full node does.
 *
 * L1 contracts and the first deposit are in place before the first node starts.
 */
export class RelayerTest extends SingleNodeTestContext {
  public deployment!: RelayDeployment;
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

  /** L1 address that receives what the relayer earns. */
  public readonly payee = EthAddress.random();
  /** L1 address that receives the protocol fee. */
  public readonly feeRecipient = EthAddress.random();

  private readonly relayerKeys = RELAYER_ACCOUNT_INDEXES.map(index =>
    ethPrivateKeySchema.parse(bufferToHex(getPrivateKeyFromIndex(index)!)),
  );
  private relayerDataDirectory!: string;
  private manifest!: RelayManifest;
  private appInstance!: ContractInstanceWithAddress;
  private depositReceipt!: TransactionReceipt;
  /** Timestamp of the first L2 block on which a request with the last deadline possible pays the protocol fee. */
  private feeAppliesFrom!: bigint;

  /** L1 accounts of the relayer. */
  public get relayerAccounts(): EthAddress[] {
    return this.relayerKeys.map(key => EthAddress.fromString(privateKeyToAddress(key)));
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
    this.relayerDataDirectory = join(config.dataDirectory!, `relayer-${randomBytes(8).toString('hex')}`);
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

  /** Starts the node with the relayer, or starts it again if it was stopped, and waits until the relayer runs. */
  public async startRelayer(overrides: Partial<AztecNodeConfig> = {}): Promise<AztecNodeService> {
    const node = await this.createProverNode({
      dataDirectory: this.relayerDataDirectory,
      relayerEnabled: true,
      relayerVaultAddress: this.deployment.vault,
      relayerPayeeAddress: this.payee,
      relayerPublisherPrivateKeys: this.relayerKeys.map(key => new SecretValue(key)),
      relayerExecutionRoute: 'ordinary',
      relayerMinProfitWei: 10n ** 12n,
      ...overrides,
    });
    await retryUntil(async () => (await node.getRelayer()!.getStatus()).state === 'running', 'relayer runs', 60, 0.5);
    return node;
  }

  /** Stops the node with the relayer. The next prover node takes its L1 account and prover ID. */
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

  /** Returns the timestamp of the last block that a new transaction can be built on. */
  public async getAnchorTimestamp(): Promise<bigint> {
    const block = await this.context.aztecNode.getBlockData('checkpointed');
    return block?.header.globalVariables.timestamp ?? 0n;
  }

  /**
   * Returns terms that pay for a call at up to four times the current L1 fees. Their deadline is the last one that the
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
      relayTip: 10n ** 19n,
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

  /** Returns how many L1 transactions the accounts of the relayer have in the chain, including those that reverted. */
  public async getRelayerTxCount(): Promise<number> {
    const counts = await Promise.all(
      this.relayerAccounts.map(account => this.l1Client.getTransactionCount({ address: account.toString() })),
    );
    return sum(counts);
  }

  /** Returns the executions of a request on L1. */
  public getExecutions({ id }: IssuedRelayRequest) {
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
  public getSettlements({ id }: IssuedRelayRequest) {
    return this.l1Client.getContractEvents({
      address: this.deployment.vault.toString(),
      abi: RelayVaultAbi,
      eventName: 'RequestSettled',
      args: { requestId: id.toString() },
      fromBlock: 0n,
      strict: true,
    });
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

  /** Deploys the relay contracts and the portal of the app, schedules the protocol fee, and deposits for the app. */
  private async setupL1(
    l1Client: ExtendedViemWalletClient,
    { l1ContractAddresses, rollupVersion }: DeployAztecL1ContractsReturnType,
    logger: Logger,
  ): Promise<void> {
    const { rollupAddress, outboxAddress, feeJuiceAddress, feeAssetHandlerAddress } = l1ContractAddresses;
    const owner = l1Client.account.address;
    this.manifest = await deployRelayForTests(l1Client, { rollup: rollupAddress }, await getRelayRelease());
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
    const data = encodeFunctionData({ abi: TestERC20Abi, functionName: 'mint', args: [anyone, TEST_TOKENS] });
    await this.waitForSuccess(l1Client, await l1Client.sendTransaction({ to: feeJuiceAddress.toString(), data }));

    const tokens = new L1TokenManager(feeJuiceAddress, feeAssetHandlerAddress, l1Client, logger);
    this.deposited = await tokens.getMintAmount();
    await tokens.mint(owner);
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
