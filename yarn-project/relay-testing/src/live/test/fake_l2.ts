import { ContractInitializationStatus, type Wallet } from '@aztec-labs/aztec.js/wallet';
import { BlockNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { CREDIT_SECRET, type RelayManifest, computeCreditContent, getLedgerInstance } from '@aztec-labs/relay-lib';
import type { FunctionCall } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { BlockData } from '@aztec-labs/stdlib/block';
import type { ContractInstanceWithAddress, NodeInfo } from '@aztec-labs/stdlib/contract';
import { computeSecretHash, siloNullifier } from '@aztec-labs/stdlib/hash';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import { L1Actor, L1ToL2Message, L2Actor, computeFeeJuiceMessageNullifier } from '@aztec-labs/stdlib/messaging';
import { mockTx } from '@aztec-labs/stdlib/testing';
import {
  BlockHeader,
  DroppedTxReceipt,
  GlobalVariables,
  MinedTxReceipt,
  type Tx,
  TxExecutionResult,
  TxStatus,
} from '@aztec-labs/stdlib/tx';
import { type MockProxy, mock } from 'jest-mock-extended';

import type { LiveWallet } from '../wallet.js';

/**
 * An L2 chain that knows what the calls of the setup do, each of which fails if it cannot happen twice. It has every
 * message from L1, and includes each transaction as soon as it gets it.
 */
export class FakeL2 {
  public readonly node: MockProxy<AztecNode> = mock<AztecNode>();
  public feeJuice = 1n;
  public initializationStatus = ContractInitializationStatus.INITIALIZED;
  /** Contracts that somebody published without calling their constructors. */
  public readonly uninitialized = new Set<string>();
  /** Whether somebody else consumes each message before anyone here. */
  public areMessagesConsumed = false;
  /** The names of the calls that had an effect, in order. */
  public readonly effects: string[] = [];
  public readonly balances = new Map<string, bigint>();
  /** Runs when the node gets a transaction, before that changes anything, and can fail. */
  public beforeSend: (txHash: string) => void = () => {};
  /** Runs after a transaction is in the chain, and can fail. */
  public afterSend: (txHash: string) => void = () => {};

  private readonly calls = new Map<string, FunctionCall[]>();
  private readonly deployed = new Set<string>();
  private readonly registered = new Map<string, ContractInstanceWithAddress>();
  /** What can only happen once. */
  private readonly nullifiers = new Set<string>();
  /** Nullifiers of the credits that were delivered. */
  private readonly credits: Promise<Fr>[] = [];
  private readonly included = new Set<string>();
  private readonly minters = new Set<string>();
  private readonly anchor = BlockHeader.random();
  private tokenAdmin: AztecAddress | undefined;
  private seed = 1;

  constructor(
    private readonly manifest: RelayManifest,
    public readonly account: AztecAddress,
  ) {
    const { node } = this;
    node.getNodeInfo.mockResolvedValue({
      l1ChainId: manifest.l1ChainId,
      rollupVersion: manifest.rollupVersion,
      l1ContractAddresses: { rollupAddress: manifest.rollup },
    } as NodeInfo);
    node.getContract.mockImplementation(address => {
      const instance = address.equals(manifest.ledger)
        ? getLedgerInstance(manifest)
        : this.registered.get(address.toString());
      const isDeployed = address.equals(manifest.ledger) || this.deployed.has(address.toString());
      return Promise.resolve(isDeployed ? instance : undefined);
    });
    node.getPublicStorageAt.mockImplementation(() => Promise.resolve(new Fr(this.feeJuice)));
    node.getBlockData.mockImplementation(query => {
      const globalVariables = GlobalVariables.empty({ timestamp: 1n });
      const header = query === 'checkpointed' ? BlockHeader.empty({ globalVariables }) : this.anchor;
      return Promise.resolve({ header } as BlockData);
    });
    node.getTxReceipt.mockImplementation(async hash => {
      if (!this.included.has(hash.toString())) {
        return new DroppedTxReceipt(hash);
      }
      const block = [await this.anchor.hash(), BlockNumber(6), SlotNumber(1), 0, EpochNumber(1), undefined] as const;
      return new MinedTxReceipt(hash, TxStatus.CHECKPOINTED, TxExecutionResult.SUCCESS, 1n, ...block) as never;
    });
    node.sendTx.mockImplementation(tx => Promise.resolve().then(() => this.include(tx)));
    node.isValidTx.mockResolvedValue({ result: 'valid' });
    node.getL1ToL2MessageMembershipWitness.mockResolvedValue([0n, undefined as never]);
    node.findLeavesIndexes.mockImplementation(async (_tip, _tree, leaves) => {
      const consumed = await Promise.all(this.credits);
      return leaves.map(leaf =>
        this.areMessagesConsumed || consumed.some(nullifier => nullifier.equals(leaf)) ? ({} as never) : undefined,
      );
    });
  }

  /** Opens a wallet that sends its transactions through a node. */
  public openWallet(node: AztecNode): Promise<LiveWallet> {
    const wallet = mock<Wallet>();
    const { l1ChainId, rollupVersion } = this.manifest;
    wallet.getChainInfo.mockResolvedValue({ chainId: new Fr(l1ChainId), version: new Fr(rollupVersion) });
    wallet.registerContract.mockImplementation(instance => {
      const full = instance as ContractInstanceWithAddress;
      this.registered.set(full.address.toString(), full);
      return Promise.resolve();
    });
    wallet.getContractMetadata.mockImplementation(address =>
      Promise.resolve({
        instance: { ...getLedgerInstance(this.manifest), address, initializationHash: new Fr(1) } as never,
        initializationStatus: this.uninitialized.has(address.toString())
          ? ContractInitializationStatus.UNINITIALIZED
          : this.initializationStatus,
        isContractPublished: false,
        isContractUpdated: false,
      }),
    );
    // As if somebody had published all the classes.
    wallet.getContractClassMetadata.mockResolvedValue({
      isArtifactRegistered: true,
      isContractClassPubliclyRegistered: true,
    });
    wallet.simulateTx.mockImplementation(({ calls: [call] }) => {
      const values = [this.view(call)];
      return Promise.resolve({
        getPublicReturnValues: () => [{ values }],
        offchainEffects: [],
        publicInputs: { constants: { anchorBlockHeader: this.anchor } },
      } as never);
    });
    wallet.sendTx.mockImplementation((async ({ calls }: { calls: FunctionCall[] }) => {
      const tx = await mockTx(this.seed++, { anchorBlockHeader: this.anchor });
      this.calls.set(tx.getTxHash().toString(), calls);
      await node.sendTx(tx);
      return { txHash: tx.getTxHash() };
    }) as never);
    return Promise.resolve({ wallet, account: this.account, stop: () => Promise.resolve() });
  }

  /** Whether an account can create tokens on L2, or decide who can. */
  public canMint(account: AztecAddress): boolean {
    return this.minters.has(account.toString()) || (this.tokenAdmin?.equals(account) ?? false);
  }

  private include(tx: Tx): void {
    const hash = tx.getTxHash().toString();
    this.beforeSend(hash);
    if (!this.included.has(hash)) {
      for (const call of this.calls.get(hash)!) {
        this.execute(call);
      }
      this.included.add(hash);
    }
    this.afterSend(hash);
  }

  private execute({ name, to, args }: FunctionCall): void {
    const consume = (nullifier: string) => {
      expect(this.nullifiers).not.toContain(nullifier);
      this.nullifiers.add(nullifier);
    };
    const credit = (owner: string, amount: Fr) =>
      this.balances.set(owner, (this.balances.get(owner) ?? 0n) + amount.toBigInt());
    switch (name) {
      case 'constructor':
        consume(`constructor ${to}`);
        this.deployed.add(to.toString());
        // Only the token has its admin as its first argument, who can also create tokens.
        if (this.tokenAdmin === undefined) {
          this.tokenAdmin = AztecAddress.fromFieldUnsafe(args[0]);
          this.minters.add(this.tokenAdmin.toString());
        }
        break;
      case 'set_minter':
        expect(this.tokenAdmin).toEqual(this.account);
        this.minters[args[1].isZero() ? 'delete' : 'add'](args[0].toString());
        break;
      case 'set_admin':
        expect(this.tokenAdmin).toEqual(this.account);
        this.tokenAdmin = AztecAddress.fromFieldUnsafe(args[0]);
        break;
      case 'credit_public':
        consume(`credit ${args[2]}`);
        this.credits.push(this.computeCreditNullifier(args));
        credit(args[0].toString(), args[1]);
        break;
      case 'claim':
        consume(`claim ${args[1]}`);
        credit('tokens', args[0]);
        break;
      default:
        return;
    }
    this.effects.push(name);
  }

  private async computeCreditNullifier([app, amount, index]: Fr[]): Promise<Fr> {
    const { l1ChainId, rollupVersion, vault, ledger } = this.manifest;
    const message = new L1ToL2Message(
      new L1Actor(vault, l1ChainId),
      new L2Actor(ledger, rollupVersion),
      computeCreditContent(AztecAddress.fromFieldUnsafe(app), amount.toBigInt()),
      await computeSecretHash(CREDIT_SECRET),
      index,
    );
    return await siloNullifier(ledger, await computeFeeJuiceMessageNullifier(message.hash(), CREDIT_SECRET));
  }

  private view({ name, args }: FunctionCall): Fr {
    switch (name) {
      case 'is_minter':
        return new Fr(this.minters.has(args[0].toString()) ? 1n : 0n);
      case 'get_admin':
        return this.tokenAdmin?.toField() ?? Fr.ZERO;
      default:
        throw new Error(`The chain of the test cannot answer ${name}`);
    }
  }
}
