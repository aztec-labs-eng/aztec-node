import { OutboxContract } from '@aztec-labs/ethereum/contracts';
import { BlockNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import {
  CREDIT_SECRET,
  RELAY_LEDGER_BALANCES_SLOT,
  type RelayCore,
  computeRelayRequestId,
  computeReservation,
  unpackRelayTerms,
} from '@aztec-labs/relay-lib';
import { makeRequestEffects } from '@aztec-labs/relay-lib/test';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash, Body } from '@aztec-labs/stdlib/block';
import { deriveStorageSlotInMap, siloNullifier } from '@aztec-labs/stdlib/hash';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { computeFeeJuiceMessageNullifier } from '@aztec-labs/stdlib/messaging';
import {
  BlockHeader,
  DroppedTxReceipt,
  GlobalVariables,
  MinedTxReceipt,
  PendingTxReceipt,
  TxExecutionResult,
  TxHash,
  TxStatus,
} from '@aztec-labs/stdlib/tx';
import { mock } from 'jest-mock-extended';

import { TestL2Chain } from './l2_chain.js';
import type { RelayL1 } from './relay_l1.js';

/** An L2 chain with the ledger of a deployment, and the node that apps read it with. It has no other contracts. */
export class TestAppL2 {
  public readonly chain: TestL2Chain;
  public readonly node = mock<AztecNode>();
  /** Transactions that are in the mempool. */
  public readonly pending = new Set<string>();
  /** Whether L2 has the messages that L1 sent. */
  public hasMessages = true;
  private readonly balances = new Map<string, bigint>();
  /** Block with each siloed nullifier. */
  private readonly nullifiers = new Map<string, BlockNumber>();

  constructor(private readonly l1: RelayL1) {
    const { publicClient, contracts, deployment } = l1;
    this.chain = new TestL2Chain(new OutboxContract(publicClient, contracts.outbox));
    this.chain.addTx([]);
    const { node, chain } = this;
    node.getNodeInfo.mockResolvedValue({
      ...deployment,
      l1ContractAddresses: { rollupAddress: contracts.rollup },
    } as never);
    node.getSyncedL1Timestamp.mockImplementation(() => this.getTimestamp());
    node.getTxReceipt.mockImplementation(async txHash => {
      const tx = await chain.getTxEffect(txHash);
      if (!tx) {
        return (
          this.pending.has(txHash.toString()) ? new PendingTxReceipt(txHash, undefined) : new DroppedTxReceipt(txHash)
        ) as never;
      }
      const isProven = chain.provenBlock >= tx.l2BlockNumber;
      return new MinedTxReceipt(
        txHash,
        isProven ? TxStatus.PROVEN : TxStatus.CHECKPOINTED,
        tx.data.revertCode.isOK() ? TxExecutionResult.SUCCESS : TxExecutionResult.REVERTED,
        1n,
        tx.l2BlockHash,
        tx.l2BlockNumber,
        SlotNumber(1),
        0,
        EpochNumber(3),
        tx.data,
      ) as never;
    });
    node.getBlockData.mockImplementation(async query => {
      const block =
        query instanceof BlockHash
          ? { hash: query }
          : typeof query === 'object' && 'hash' in query
            ? { hash: query.hash }
            : { number: BlockNumber(typeof query === 'number' ? query : chain.length) };
      const data = await chain.getBlockData(block);
      const globalVariables = GlobalVariables.empty({ timestamp: await this.getTimestamp() });
      return data && { ...data, header: BlockHeader.empty({ globalVariables }) };
    });
    node.getBlock.mockImplementation((async query => {
      const { hash } = query as { hash: BlockHash };
      const block = await chain.getBlockData({ hash });
      if (!block) {
        return undefined;
      }
      for (let number = BlockNumber(1); ; number++) {
        const { data, l2BlockHash } = chain.getTx(BlockNumber(number));
        if (l2BlockHash.equals(hash)) {
          return { ...block, hash, number: BlockNumber(number), body: new Body([data]) };
        }
      }
    }) as AztecNode['getBlock']);
    node.getL2ToL1MembershipWitness.mockImplementation((...args) => chain.getL2ToL1MembershipWitness(...args));
    node.getL1ToL2MessageMembershipWitness.mockImplementation(() =>
      Promise.resolve(this.hasMessages ? [0n, undefined as never] : undefined),
    );
    node.findLeavesIndexes.mockImplementation((_tip, _tree, leaves) =>
      Promise.resolve(
        leaves.map(leaf => {
          const l2BlockNumber = this.nullifiers.get(leaf.toString());
          return l2BlockNumber && { data: 1n, l2BlockNumber, l2BlockHash: chain.getTx(l2BlockNumber).l2BlockHash };
        }),
      ),
    );
    node.getPublicStorageAt.mockImplementation((_tip, contract, slot) =>
      Promise.resolve(new Fr(contract.equals(deployment.ledger) ? (this.balances.get(slot.toString()) ?? 0n) : 0n)),
    );
  }

  /** Returns what an app can spend. */
  public async getBalance(app: AztecAddress): Promise<bigint> {
    return this.balances.get((await deriveStorageSlotInMap(RELAY_LEDGER_BALANCES_SLOT, app)).toString()) ?? 0n;
  }

  public async addBalance(app: AztecAddress, amount: bigint): Promise<void> {
    const balance = (await this.getBalance(app)) + amount;
    if (balance < 0n) {
      throw new Error('Insufficient balance for the request');
    }
    this.balances.set((await deriveStorageSlotInMap(RELAY_LEDGER_BALANCES_SLOT, app)).toString(), balance);
  }

  /** Adds a block with a transaction that issues some requests, as the ledger does. */
  public async issue(cores: RelayCore[], txHash = TxHash.random()): Promise<TxHash> {
    const { deployment } = this.l1;
    const effects = await Promise.all(cores.map(core => makeRequestEffects(core, deployment)));
    for (const core of cores) {
      await this.addBalance(core.app, -computeReservation(unpackRelayTerms(core)));
    }
    const { data } = this.chain.addTx(
      effects.map(({ message }) => message),
      txHash,
    );
    data.publicLogs.push(...effects.map(({ log }) => log));
    for (const core of cores) {
      data.nullifiers.push(await this.addNullifier(computeRelayRequestId(core, deployment)));
    }
    this.pending.delete(txHash.toString());
    return txHash;
  }

  /** Adds a block with a transaction that delivers a credit. Fails if somebody did it before, as the ledger does. */
  public async credit(app: AztecAddress, amount: bigint, messageHash: Fr): Promise<void> {
    if (!this.hasMessages) {
      throw new Error('Tried to consume nonexistent L1-to-L2 message');
    }
    const nullifier = await computeFeeJuiceMessageNullifier(messageHash, CREDIT_SECRET);
    if (this.nullifiers.has((await siloNullifier(this.l1.deployment.ledger, nullifier)).toString())) {
      throw new Error('L1-to-L2 message is already nullified');
    }
    this.chain.addTx([]);
    await this.addNullifier(nullifier);
    await this.addBalance(app, amount);
  }

  private async addNullifier(nullifier: Fr): Promise<Fr> {
    const siloed = await siloNullifier(this.l1.deployment.ledger, nullifier);
    this.nullifiers.set(siloed.toString(), BlockNumber(this.chain.length));
    return siloed;
  }

  private async getTimestamp(): Promise<bigint> {
    return (await this.l1.publicClient.getBlock()).timestamp;
  }
}
