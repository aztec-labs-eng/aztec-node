import { MockL2BlockSource } from '@aztec-labs/archiver/test';
import { OutboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';
import { sumBigint } from '@aztec-labs/foundation/bigint';
import { BlockNumber, CheckpointNumber, type EpochNumber } from '@aztec-labs/foundation/branded-types';
import { times, timesAsync } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { ManualDateProvider } from '@aztec-labs/foundation/timer';
import { RelayExecutorAbi, RelayVaultAbi } from '@aztec-labs/l1-contracts.js';
import type { EthPrivateKey } from '@aztec-labs/node-keystore';
import {
  type ExecutionPayload,
  type OutboxWitness,
  type RelayCore,
  RelayFlag,
  type RelayTerms,
  computeLedgerMessageLeaf,
  computeMaxGasPayment,
  computeMaxTotalGasLimit,
  computeRelayRequestId,
  computeReservation,
  encodeExecutionPayload,
  encodeSettle,
  findDebitCalls,
  toOutboxWitness,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { makeRelayTx } from '@aztec-labs/relay-lib/test';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { Body, L2Block } from '@aztec-labs/stdlib/block';
import { BlockHeader, type Tx, type TxEffect, type TxHash } from '@aztec-labs/stdlib/tx';
import { type Hex, bytesToHex, parseGwei } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

import type { PendingTxSource } from '../pending-requests.js';
import { type FakeAppServer, createTestConnector } from './fake_app_server.js';
import { TestL2Chain } from './l2_chain.js';
import { TestOperator, type TestOperatorOptions } from './operator.js';
import { TestOxideChain } from './oxide_deployment.js';
import { deployRecordingForwarder, encodeProofSubmission } from './proof_forwarder.js';
import {
  type RelayL1,
  addRelayToL1,
  deployRelayTarget,
  getTokens,
  setArchiveRoot,
  setVaultFunds,
  startRelayL1,
} from './relay_l1.js';
import { makeExecutionPayload, makeRelayCore } from './requests.js';

const MNEMONIC = 'test test test test test test test test test test test junk';
const ACCOUNTS_PER_OPERATOR = 2;
const SLOT_S = 12;
const L2_SLOT_S = 72;
const HOUR_S = 3600;
const DAY_S = 24 * HOUR_S;
const AZTEC = 10n ** 18n;
/** Share of each tip that the protocol gets. */
const FEE_BPS = 1000;

/** A request that is in the L2 chain of a network. */
export type TestRequest = { id: Fr; core: RelayCore; messageHash: Fr; txHash: TxHash; payload?: ExecutionPayload };

/** How a settlement splits what a request reserved. */
export type TestShares = {
  /** The share of the protocol in the relay tip. */
  fee: bigint;
  /** What the one that executed it gets. */
  payment: bigint;
  /** What is left. */
  credit: bigint;
};

/** Where the AZTEC of a network is. */
export type TestBalances = {
  /** What each party has or can collect, by its name. Without the ones that have nothing. */
  earned: Record<string, bigint>;
  /** What goes back to each app, by its name. Without the ones that get nothing. */
  credits: Record<string, bigint>;
  /** What the vault has for the requests that are not settled. */
  reserved: bigint;
};

/** The L1 of a test file, which has only a network at a time. The protocol gets a share of all the tips. */
export class TestNetworkL1 {
  private network: TestRelayNetwork | undefined;

  private constructor(
    /** The same L1 with each of the vaults of the rollup. */
    public readonly vaults: [RelayL1, ...RelayL1[]],
    private readonly dateProvider: ManualDateProvider,
    private readonly target: EthAddress,
    private readonly feeRecipient: EthAddress,
    private snapshot: Hex,
  ) {}

  /** @param opts.vaultCount - How many relay vaults the rollup has. A network starts with the first one. */
  public static async start({ vaultCount = 1 } = {}): Promise<TestNetworkL1> {
    const dateProvider = new ManualDateProvider();
    const l1 = await startRelayL1({ dateProvider });
    try {
      const { client, cheatCodes } = l1;
      const { rollup, outbox } = l1.contracts;
      const others = await timesAsync(vaultCount - 1, () =>
        addRelayToL1(l1, { rollupAddress: rollup, outboxAddress: outbox }),
      );
      const vaults: [RelayL1, ...RelayL1[]] = [l1, ...others];
      const target = await deployRelayTarget(client);

      const feeRecipient = EthAddress.random();
      const start = (await cheatCodes.lastBlockTimestamp()) + 8 * DAY_S;
      for (const { contracts } of vaults) {
        const feeHash = await client.writeContract({
          address: contracts.vault.toString(),
          abi: RelayVaultAbi,
          functionName: 'scheduleFeePolicy',
          args: [start, FEE_BPS, feeRecipient.toString()],
        });
        await client.waitForTransactionReceipt({ hash: feeHash });
      }
      await cheatCodes.setAutomine(false);
      await cheatCodes.warp(start, { silent: true });
      await cheatCodes.mine(3);
      const snapshot = await cheatCodes.rpcCall<Hex>('evm_snapshot', []);
      return new TestNetworkL1(vaults, dateProvider, target, feeRecipient, snapshot);
    } catch (err) {
      await l1.anvil.stop();
      throw err;
    }
  }

  public async createNetwork(): Promise<TestRelayNetwork> {
    const [l1] = this.vaults;
    this.dateProvider.setTime((await l1.cheatCodes.lastBlockTimestamp()) * 1000);
    this.network = new TestRelayNetwork(l1, this.dateProvider, this.target);
    this.network.addParty('protocol', this.feeRecipient);
    await this.network.blockSource.setInitialHeader(BlockHeader.empty());
    return this.network;
  }

  /** Stops the operators of the network, and undoes all that happened on L1 since it was created. */
  public async reset(): Promise<void> {
    await this.network?.stop();
    this.network = undefined;
    const { cheatCodes } = this.vaults[0];
    await cheatCodes.rpcCall('anvil_dropAllTransactions', []);
    await cheatCodes.rpcCall('evm_revert', [this.snapshot]);
    this.snapshot = await cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  }

  public async stop(): Promise<void> {
    await this.vaults[0].anvil.stop();
  }
}

/** Splits a tip into the share of the protocol and the rest, which is for whoever earned it. */
export function splitTip(tip: bigint): { fee: bigint; net: bigint } {
  const fee = (tip * BigInt(FEE_BPS)) / 10_000n;
  return { fee, net: tip - fee };
}

/** An L1, an L2 chain, and the operators that watch both. L1 only has a new block when the test asks for it. */
export class TestRelayNetwork {
  public readonly blockSource = new MockL2BlockSource();
  public readonly chain: TestL2Chain;
  public readonly oxideChain: TestOxideChain;
  public readonly txs = new Map<string, Tx>();
  /** The transactions that no block has, and what they do in the next one, which a test can change. */
  public readonly pendingTxs = new Map<string, { tx: Tx; effects: TxEffect }>();
  /** The transactions that the operators simulated, in order. */
  public readonly simulatedTxs: TxHash[] = [];
  public readonly pendingTxSource: PendingTxSource = {
    getPendingTxHashes: () => Promise.resolve([...this.pendingTxs.values()].map(({ tx }) => tx.txHash)),
    getTxStatus: txHash => Promise.resolve(this.getTxStatus(txHash)),
    getTxByHashFromPool: txHash => Promise.resolve(this.pendingTxs.get(txHash.toString())?.tx),
    simulate: ({ txHash }) => {
      this.simulatedTxs.push(txHash);
      const pending = this.pendingTxs.get(txHash.toString());
      return pending
        ? Promise.resolve({ revertReason: undefined, txEffect: pending.effects })
        : Promise.reject(new Error('A nullifier of the transaction is already used'));
    },
    getSlotNow: () => Math.floor(this.getTime() / L2_SLOT_S),
  };
  /** The servers that operators can reach, by their host. */
  public readonly servers: Record<string, FakeAppServer> = {};
  public readonly connect = createTestConnector(host => this.servers[host]);
  /** What the transactions that were in a block do. */
  private readonly includedEffects = new Map<string, TxEffect>();
  private readonly operators: TestOperator[] = [];
  private readonly parties = new Map<string, EthAddress>();
  private readonly apps = new Map<string, AztecAddress>();
  private readonly rollup: RollupContract;
  /** Submits proofs and records them in the vault. Deployed once a test needs it. */
  private forwarder: EthAddress | undefined;
  /** The app of the requests that do not name one. */
  public readonly app: AztecAddress;

  /**
   * @param l1 - Has the vault of the new requests, and of what this returns. A relayer works with it from its next start.
   * @param target - Contract that takes any call.
   * @param epoch - The epoch of all the L2 blocks.
   */
  constructor(
    public l1: RelayL1,
    public readonly dateProvider: ManualDateProvider,
    private readonly target: EthAddress,
    epoch?: EpochNumber,
  ) {
    this.chain = new TestL2Chain(new OutboxContract(l1.publicClient, l1.contracts.outbox), epoch);
    this.oxideChain = new TestOxideChain(this.chain);
    this.rollup = new RollupContract(l1.publicClient, l1.contracts.rollup);
    this.app = this.addApp('app');
  }

  /** Adds an operator with accounts of its own, whose relayer is running. */
  public async addOperator(
    name: string,
    { accountCount = ACCOUNTS_PER_OPERATOR, ...options }: Partial<TestOperatorOptions> & { accountCount?: number } = {},
  ): Promise<TestOperator> {
    // The first account deployed the contracts.
    const firstAccount = 1 + this.operators.length * ACCOUNTS_PER_OPERATOR;
    const accounts = times(accountCount, i => getKey(firstAccount + i));
    const operator = await TestOperator.create(this, { name, payee: this.addParty(name), accounts, ...options });
    this.operators.push(operator);
    await operator.start();
    return operator;
  }

  /** Gives a name to an address that can earn something, and returns it. */
  public addParty(name: string, address = EthAddress.random()): EthAddress {
    this.parties.set(name, address);
    return address;
  }

  /** Gives a name to an app that can make requests, and returns its address. */
  public addApp(name: string): AztecAddress {
    const app = AztecAddress.fromNumberUnsafe(100 + this.apps.size);
    this.apps.set(name, app);
    return app;
  }

  public async stop(): Promise<void> {
    for (const operator of this.operators) {
      await operator.destroy();
    }
    await Promise.all(Object.values(this.servers).map(server => server.stop()));
  }

  /**
   * Returns the core of a request, and its payload if it has one.
   * @param messages - Messages that the call consumes.
   */
  public makeRequest(
    kind: 'execution' | 'proof-only',
    terms: Partial<RelayTerms> = {},
    {
      messages = [],
      app = this.app,
      ...overrides
    }: Partial<Omit<ExecutionPayload, 'messages'>> & { messages?: Fr[] } & Partial<Pick<RelayCore, 'app'>> = {},
  ): Pick<TestRequest, 'core' | 'payload'> {
    const deadline = BigInt(this.getTime() + 12 * HOUR_S);
    if (kind === 'proof-only') {
      const core = makeRelayCore(undefined, { latencyTip: 1000n * AZTEC, latencyDeadline: deadline, ...terms });
      return { core: { ...core, app } };
    }
    const needsMessages = { flags: RelayFlag.WITNESSES, messages: messages.map(hash => ({ hash })) };
    const payload = {
      ...makeExecutionPayload(),
      target: this.target,
      ...(messages.length > 0 && needsMessages),
      ...overrides,
    };
    const { flags, fixedArgs } = payload;
    const { maxArgsLen = 4096 } = terms;
    const params = { maxArgsLen, fixedArgsLength: fixedArgs.length, flags, messageCount: messages.length };
    const core = makeRelayCore(payload, {
      maxArgsLen,
      maxTotalGasLimit: computeMaxTotalGasLimit(params, 300_000),
      maxAztecPerGas: AZTEC / 1000n,
      maxPriorityAztecPerGas: AZTEC / 1000n,
      relayTip: 1000n * AZTEC,
      deadline,
      latencyDeadline: terms.latencyTip ? deadline : 0n,
      ...terms,
    });
    return { core: { ...core, app }, payload };
  }

  /**
   * Adds an L2 block with a transaction that makes some requests, and gives the vault what they reserve. The operators
   * see it the next time that they act.
   * @param messages - Other messages of the transaction.
   */
  public async addBlock(
    requests: Pick<TestRequest, 'core' | 'payload'>[],
    messages: Fr[] = [],
  ): Promise<TestRequest[]> {
    const issued = await this.addPendingTx(requests, messages);
    await this.includeTx(issued[0].txHash);
    return issued;
  }

  /** Adds a transaction that makes some requests to the mempool of the operators. */
  public async addPendingTx(
    requests: Pick<TestRequest, 'core' | 'payload'>[],
    messages: Fr[] = [],
  ): Promise<TestRequest[]> {
    const { deployment } = this.l1;
    const timestamp = BigInt(this.getTime());
    const issued = requests.map(({ core, payload }) => {
      const id = computeRelayRequestId(core, deployment);
      return { id, core, payload, messageHash: computeLedgerMessageLeaf(id, deployment) };
    });
    const calls = requests.map(({ core, payload }) => ({
      core,
      payloadFields: payload && encodeExecutionPayload(payload),
    }));
    const l2ToL1Msgs = [...issued.map(({ messageHash }) => messageHash), ...messages];
    const anchorBlockHeader = BlockHeader.random({ timestamp });
    const { tx, effects } = await makeRelayTx(deployment, calls, { anchorBlockHeader, l2ToL1Msgs });
    this.pendingTxs.set(tx.txHash.toString(), { tx, effects });
    return issued.map(request => ({ ...request, txHash: tx.txHash }));
  }

  /** Adds an L2 block with a transaction of the mempool, and gives the vault what its requests reserve. */
  public async includeTx(txHash: TxHash): Promise<void> {
    const { tx, effects } = this.pendingTxs.get(txHash.toString())!;
    this.pendingTxs.delete(txHash.toString());
    this.txs.set(txHash.toString(), tx);
    const timestamp = BigInt(this.getTime());
    const number = BlockNumber(this.chain.length + 1);
    const previous = await this.blockSource.getBlockData({ number: BlockNumber(number - 1) });
    const { archive, header, checkpointNumber, indexWithinCheckpoint } = await L2Block.random(number, {
      txsPerBlock: 0,
      timestamp,
      lastArchive: previous?.archive,
    });
    const block = new L2Block(archive, header, new Body([effects]), checkpointNumber, indexWithinCheckpoint);
    this.blockSource.addProposedBlocks([block]);
    this.chain.addTx(effects.l2ToL1Msgs, txHash, await block.hash());

    if (this.includedEffects.has(txHash.toString())) {
      return;
    }
    this.includedEffects.set(txHash.toString(), effects);
    const cores = [...findDebitCalls(tx, effects, this.l1.deployment.ledger)].map(({ core }) => core);
    await this.fundVault(sumBigint(cores.map(core => computeReservation(unpackRelayTerms(core)))));
  }

  /** Removes the L2 blocks after one, whose transactions go back to the mempool. */
  public prune(blockNumber: number): void {
    const removed = times(this.chain.length - blockNumber, i => this.chain.getTx(BlockNumber(blockNumber + i + 1)));
    for (const { data } of removed) {
      const key = data.txHash.toString();
      this.pendingTxs.set(key, { tx: this.txs.get(key)!, effects: this.includedEffects.get(key)! });
      this.txs.delete(key);
    }
    this.chain.prune(blockNumber);
    this.blockSource.removeBlocks(removed.length);
  }

  /** Adds a transaction with only a request to the mempool. */
  public async addPendingRequest(...args: Parameters<TestRelayNetwork['makeRequest']>): Promise<TestRequest> {
    const [request] = await this.addPendingTx([this.makeRequest(...args)]);
    return request;
  }

  /** Adds an L2 block with only a request. */
  public async addRequest(...args: Parameters<TestRelayNetwork['makeRequest']>): Promise<TestRequest> {
    const [request] = await this.addBlock([this.makeRequest(...args)]);
    return request;
  }

  private getTxStatus(txHash: TxHash): 'pending' | 'mined' | undefined {
    const key = txHash.toString();
    return this.pendingTxs.has(key) ? 'pending' : this.txs.has(key) ? 'mined' : undefined;
  }

  /** Gives AZTEC to the vault, as a deposit does. */
  public async fundVault(amount: bigint): Promise<void> {
    await setVaultFunds(this.l1, (await getTokens(this.l1, this.l1.contracts.vault)) + amount);
  }

  /** Mines an L1 block with the checkpoints of all the L2 blocks, which have no proof yet. */
  public async checkpoint(): Promise<void> {
    await this.chain.checkpoint(this.l1.rollupCheatCodes, this.rollup);
    this.blockSource.setCheckpointedBlockNumber(this.chain.length);
    await this.replaceArchive(this.chain.getArchiveRoot(this.chain.length));
    await this.mineOnly();
  }

  /**
   * Proves all the L2 blocks, and mines the L1 block with the proof.
   * @param archive - The archive after the last one, which is another one by default.
   */
  public async prove(prover: EthAddress, archive?: Fr): Promise<void> {
    await this.proveInNextBlock(prover, archive);
    await this.mineOnly();
  }

  /** Proves all the L2 blocks. The next L1 block has the proof, before any of its transactions. */
  public async proveInNextBlock(prover: EthAddress, archive?: Fr): Promise<void> {
    await this.chain.proveAs(prover, this.l1.rollupCheatCodes, this.rollup);
    this.blockSource.setProvenBlockNumber(this.chain.length);
    await this.replaceArchive(archive);
  }

  /** Proves all the L2 blocks with a transaction that also records the proof in the vault. */
  public async proveWithForwarder(prover: EthAddress): Promise<void> {
    this.forwarder ??= await deployRecordingForwarder(this.l1);
    await this.proveInNextBlock(prover);
    const data = encodeProofSubmission(CheckpointNumber(this.chain.length));
    if (!(await this.sendFromOthers(this.forwarder, data))) {
      throw new Error('The transaction with the proof failed');
    }
  }

  /** Proves a later epoch, after which nobody can tell the vault that the L2 blocks here are proven. */
  public async proveLaterEpoch(): Promise<void> {
    await this.chain.proveLaterEpoch(this.l1.rollupCheatCodes, this.rollup);
    await this.mineOnly();
  }

  /** Gives the rollup another archive after the last L2 block, from the next L1 block on. */
  public async replaceArchive(archive = Fr.random()): Promise<void> {
    this.oxideChain.archives.push(archive);
    await setArchiveRoot(this.l1, CheckpointNumber(this.chain.length), archive);
  }

  /** Makes the proven L2 blocks final, after which the nodes delete their transactions. */
  public finalize(): void {
    this.chain.finalBlock = this.chain.provenBlock;
    this.blockSource.setFinalizedBlockNumber(this.chain.provenBlock);
    this.txs.clear();
  }

  /** Lets the operators that are running act in turn on the last blocks. */
  public async act(): Promise<void> {
    for (const operator of this.operators.filter(({ isRunning }) => isRunning)) {
      await operator.act();
    }
  }

  /** Mines an L1 block with what is in the mempool, before any operator acts again. */
  public async mineOnly(): Promise<void> {
    await this.warp(SLOT_S);
  }

  public async mine(count = 1): Promise<void> {
    for (let i = 0; i < count; i++) {
      await this.mineOnly();
      await this.act();
    }
  }

  /** Lets some time pass with a few blocks, so that the last ones are also old for final blocks. */
  public async passTime(seconds: number): Promise<void> {
    await this.warp(seconds);
    await this.act();
    await this.mine(4);
  }

  /** Lets the operators act on the same L1 block until something is true, such as while they wait for a server. */
  public async actUntil(isDone: () => boolean | Promise<boolean>, description: string): Promise<void> {
    await retryFastUntil(
      async () => {
        await this.act();
        return isDone();
      },
      description,
      60,
    );
  }

  /** Mines until something is true, and fails if it is not after some blocks. */
  public async mineUntil(isDone: () => boolean | Promise<boolean>, description: string, maxBlocks = 40): Promise<void> {
    for (let i = 0; i < maxBlocks; i++) {
      if (await isDone()) {
        return;
      }
      await this.mine();
    }
    throw new Error(`Gave up after ${maxBlocks} L1 blocks: ${description}`);
  }

  /** Sends a transaction from an account that is not of any operator, and mines it. Returns whether it worked. */
  public async sendFromOthers(to: EthAddress, data: Hex): Promise<boolean> {
    const { client, publicClient } = this.l1;
    const hash = await client.sendTransaction({
      to: to.toString(),
      data,
      gas: 5_000_000n,
      maxFeePerGas: parseGwei('200'),
    });
    await this.mineOnly();
    return (await publicClient.getTransactionReceipt({ hash })).status === 'success';
  }

  /** Settles some requests from an account that is not of any operator. Returns whether the vault takes them. */
  public async settle(...requests: Omit<TestRequest, 'id'>[]): Promise<boolean> {
    const items = await Promise.all(requests.map(async r => ({ core: r.core, witness: await this.getWitness(r) })));
    return this.sendFromOthers(this.l1.contracts.vault, encodeSettle(items));
  }

  /** Returns the witness of a message of a transaction. */
  public async getWitness({
    txHash,
    messageHash,
  }: Pick<TestRequest, 'txHash' | 'messageHash'>): Promise<OutboxWitness> {
    return toOutboxWitness((await this.chain.getL2ToL1MembershipWitness(txHash, messageHash))!);
  }

  /** Returns who L1 says that executed a request, once per execution, and what each one is paid for gas. */
  public async getExecutions({ id }: Pick<TestRequest, 'id'>): Promise<{ payee: EthAddress; gasPayment: bigint }[]> {
    const events = await this.l1.publicClient.getContractEvents({
      address: this.l1.executor,
      abi: RelayExecutorAbi,
      eventName: 'CallExecuted',
      args: { requestId: id.toString() },
      fromBlock: 0n,
    });
    return events.map(({ args }) => ({ payee: EthAddress.fromString(args.payee!), gasPayment: args.gasPayment! }));
  }

  public async isExecuted(request: Pick<TestRequest, 'id'>): Promise<boolean> {
    return (await this.getExecutions(request)).length > 0;
  }

  /**
   * Returns how a settlement has to split what a request reserved, if it was executed. The credit includes the latency
   * tip, which only goes back to the app if nobody won it.
   */
  public async getShares({ id, core }: TestRequest): Promise<TestShares> {
    const [execution, ...others] = await this.getExecutions({ id });
    if (!execution || others.length > 0) {
      throw new Error(`Request ${id} was executed ${others.length + (execution ? 1 : 0)} times`);
    }
    const terms = unpackRelayTerms(core);
    const maxGasPayment = computeMaxGasPayment(terms);
    if (execution.gasPayment <= 0n || execution.gasPayment > maxGasPayment) {
      throw new Error(`Request ${id} pays ${execution.gasPayment} for gas, and it reserved ${maxGasPayment}`);
    }
    const { fee, net } = splitTip(terms.relayTip);
    const spent = execution.gasPayment + terms.relayTip;
    return { fee, payment: execution.gasPayment + net, credit: computeReservation(terms) - spent };
  }

  /** Returns the shares of some requests together. */
  public async getTotalShares(requests: TestRequest[]): Promise<TestShares> {
    const shares = await Promise.all(requests.map(request => this.getShares(request)));
    return {
      fee: sumBigint(shares.map(({ fee }) => fee)),
      payment: sumBigint(shares.map(({ payment }) => payment)),
      credit: sumBigint(shares.map(({ credit }) => credit)),
    };
  }

  public async isSettled({ id }: Pick<TestRequest, 'id'>): Promise<boolean> {
    const events = await this.l1.publicClient.getContractEvents({
      address: this.l1.contracts.vault.toString(),
      abi: RelayVaultAbi,
      eventName: 'RequestSettled',
      args: { requestId: id.toString() },
      fromBlock: 0n,
    });
    return events.length > 0;
  }

  /** Returns what each party ended up with, and what is left in the vault. */
  public async getBalances(): Promise<TestBalances> {
    const { l1 } = this;
    const { vault } = l1.contracts;
    const earned: Record<string, bigint> = {};
    let reserved = await getTokens(l1, vault);
    for (const [name, address] of this.parties) {
      const claimable = await this.getClaimable(address);
      reserved -= claimable;
      const total = (await getTokens(l1, address)) + claimable;
      if (total > 0n) {
        earned[name] = total;
      }
    }
    const credits: Record<string, bigint> = {};
    for (const [name, app] of this.apps) {
      const credit = await this.getCredit(app);
      reserved -= credit;
      if (credit > 0n) {
        credits[name] = credit;
      }
    }
    return { earned, credits, reserved };
  }

  /** Returns what a party still has to collect. */
  public getClaimable(address: EthAddress): Promise<bigint> {
    return this.l1.publicClient.readContract({
      address: this.l1.contracts.vault.toString(),
      abi: RelayVaultAbi,
      functionName: 'claimable',
      args: [address.toString()],
    });
  }

  /** Mines a block some time after the last one, which other fixtures may have mined. */
  private async warp(seconds: number): Promise<void> {
    const { cheatCodes } = this.l1;
    await cheatCodes.warp((await cheatCodes.lastBlockTimestamp()) + seconds, { silent: true });
  }

  private getCredit(app: AztecAddress): Promise<bigint> {
    return this.l1.publicClient.readContract({
      address: this.l1.contracts.vault.toString(),
      abi: RelayVaultAbi,
      functionName: 'pendingCredits',
      args: [app.toString()],
    });
  }

  /** The time of the last L1 block, in seconds. */
  public getTime(): number {
    return Math.floor(this.dateProvider.now() / 1000);
  }
}

function getKey(addressIndex: number): EthPrivateKey {
  return bytesToHex(mnemonicToAccount(MNEMONIC, { addressIndex }).getHdKey().privateKey!) as EthPrivateKey;
}
