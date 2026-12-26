import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { type BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { hexToBuffer } from '@aztec-labs/foundation/string';
import { MembershipWitness } from '@aztec-labs/foundation/trees';
import {
  OxidePortalMockAbi,
  OxidePortalMockBytecode,
  OxideTeeRegistryMockAbi,
  OxideTeeRegistryMockBytecode,
  OxideWithdrawalAdapterBytecode,
} from '@aztec-labs/l1-contracts.js';
import {
  type ChainDataSource,
  type EnclaveKeys,
  type PortalDomain,
  computeWithdrawMessageHash,
  toK1NoteSignature,
} from '@aztec-labs/oxide-relay';
import { FakeEnclave, makeOperationLogs } from '@aztec-labs/oxide-relay/test';
import {
  type ExecutionPayload,
  OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
  type OxideWithdrawal,
  RelayFlag,
  RelayPayloadType,
  encodeOxideWithdrawal,
  splitTargetCalldata,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { BlockHash } from '@aztec-labs/stdlib/block';
import { BlockHeader, type TxHash, computeTxEffectMembershipWitness } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import type { RequestListener } from 'http';
import { type Abi, type Hex, concat, zeroHash } from 'viem';

import type { FakeAppServer } from './fake_app_server.js';
import type { TestL2Chain } from './l2_chain.js';
import { type RelayL1, setArchiveRoot } from './relay_l1.js';

const DETERMINISTIC_DEPLOYMENT_PROXY = '0x4e59b44847b379578588920ca78fbf26c0b4956c';

/** Deploys the adapter of the relayers to its address on every chain. */
export async function deployOxideAdapter({ client, cheatCodes }: RelayL1): Promise<void> {
  const data = concat([zeroHash, OxideWithdrawalAdapterBytecode]);
  const hash = await client.sendTransaction({ to: DETERMINISTIC_DEPLOYMENT_PROXY, data });
  await cheatCodes.evmMine();
  await client.waitForTransactionReceipt({ hash });
}

/**
 * A portal with a registry of its own, whose fleet has only an enclave. The portal checks all that a real one checks, but
 * only logs what it pays, and the registry takes any keys.
 */
export class TestOxideDeployment {
  private constructor(
    private readonly l1: RelayL1,
    public readonly domain: PortalDomain,
    public readonly enclave: FakeEnclave,
  ) {}

  /** @param overrides - What the portal says that is not true. */
  public static async deploy(
    l1: RelayL1,
    overrides: { rollup?: EthAddress; rollupVersion?: bigint; outbox?: EthAddress } = {},
  ): Promise<TestOxideDeployment> {
    const { contracts, deployment } = l1;
    const { rollup, rollupVersion, outbox } = {
      ...contracts,
      rollupVersion: BigInt(deployment.rollupVersion),
      ...overrides,
    };
    const l2Token = await AztecAddress.random();
    const teeRegistry = await deployContract(l1, OxideTeeRegistryMockAbi, OxideTeeRegistryMockBytecode, []);
    const args = [rollup, rollupVersion, outbox, l2Token, teeRegistry].map(arg =>
      typeof arg === 'bigint' ? arg : arg.toString(),
    );
    const l1Portal = await deployContract(l1, OxidePortalMockAbi, OxidePortalMockBytecode, args);
    const domain = { l1ChainId: BigInt(deployment.l1ChainId), rollupVersion, l1Portal, l2Token, teeRegistry };
    const result = new TestOxideDeployment(l1, domain, await FakeEnclave.create());
    await result.register(result.enclave.keys);
    return result;
  }

  public async register({ publicKeyX, publicKeyY, encPubKeyX, encPubKeyY }: EnclaveKeys, isActive = true) {
    const { client, publicClient } = this.l1;
    const keys = {
      pubKeyX: publicKeyX.toString(),
      pubKeyY: publicKeyY.toString(),
      encPubKeyX: encPubKeyX.toString(),
      encPubKeyY: encPubKeyY.toString(),
    };
    const hash = await client.writeContract({
      address: this.domain.teeRegistry.toString(),
      abi: OxideTeeRegistryMockAbi,
      functionName: 'register',
      args: [keys, { key: isActive ? Fr.random().toString() : zeroHash, index: 0n }],
    });
    await this.l1.cheatCodes.evmMine();
    await publicClient.waitForTransactionReceipt({ hash });
  }

  public async freeze(checkpoint: number, epoch: bigint, checkpointCount: bigint): Promise<void> {
    const { client, publicClient } = this.l1;
    const hash = await client.writeContract({
      address: this.domain.l1Portal.toString(),
      abi: OxidePortalMockAbi,
      functionName: 'freeze',
      args: [BigInt(checkpoint), epoch, checkpointCount],
    });
    await this.l1.cheatCodes.evmMine();
    await publicClient.waitForTransactionReceipt({ hash });
  }

  /** Returns the hash of the message of a withdrawal, and the payload of a request that finalizes it. */
  public makeWithdrawal(
    fleetUrl: string,
    overrides: Partial<OxideWithdrawal> = {},
  ): { messageHash: Fr; payload: ExecutionPayload } {
    const withdrawal: OxideWithdrawal = {
      portal: this.domain.l1Portal,
      executor: EthAddress.random(),
      amount: 1000n,
      proverTip: 10n,
      randomness: Fr.random(),
      signature: { r: Buffer32.random(), s: Buffer32.random() },
      userPayload: Buffer.from('user payload'),
      relayerPayload: Buffer.from('relayer payload'),
      ...overrides,
    };
    const { signature, ...data } = withdrawal;
    const messageHash = computeWithdrawMessageHash(this.domain, {
      ...data,
      withdrawalSignature: toK1NoteSignature(signature),
    });
    return { messageHash, payload: makeOxidePayload(withdrawal, messageHash, fleetUrl) };
  }

  /** Authorizes some withdrawals in a transaction that sends their messages. */
  public async authorize(chain: TestL2Chain, txHash: TxHash, ...messageHashes: Fr[]): Promise<void> {
    const { data } = (await chain.getTxEffect(txHash))!;
    data.privateLogs = await makeOperationLogs(this.domain.l2Token, messageHashes);
  }

  /** Answers as the only enclave of the fleet does. */
  public createResponder(server: FakeAppServer, enclave = this.enclave): RequestListener {
    return (_, res) =>
      void enclave.handle(server.requests.at(-1)!.bytes).then(
        body => res.end(body),
        () => res.destroy(),
      );
  }
}

/** The trees of an L2 chain of a test. Only the one of the effects of a transaction is true. */
export class TestOxideChain implements ChainDataSource {
  /** The archives whose trees the node has. */
  public readonly archives: Fr[] = [];

  constructor(private readonly chain: TestL2Chain) {}

  /** Proves all the blocks, and gives them an archive. */
  public async prove(l1: RelayL1, archive = Fr.random()): Promise<Fr> {
    const rollup = new RollupContract(l1.publicClient, l1.contracts.rollup.toString());
    await this.chain.proveAs(EthAddress.random(), l1.rollupCheatCodes, rollup);
    await this.replaceArchive(l1, archive);
    return archive;
  }

  /** Changes the archive after the last block. */
  public async replaceArchive(l1: RelayL1, archive = Fr.random()): Promise<Fr> {
    this.archives.push(archive);
    await setArchiveRoot(l1, CheckpointNumber(this.chain.length), archive);
    await l1.cheatCodes.evmMine();
    return archive;
  }

  public getTxEffect(txHash: TxHash) {
    return this.chain.getTxEffect(txHash);
  }

  public async getTxEffectMembershipWitness(txHash: TxHash) {
    const effect = await this.chain.getTxEffect(txHash);
    return effect && this.getWitness(effect.l2BlockNumber);
  }

  public async getBlockHeader(blockNumber: BlockNumber) {
    const { root } = await this.getWitness(blockNumber);
    return BlockHeader.empty({ txEffectsTreeRoot: root });
  }

  public getBlockHashMembershipWitness(archiveRoot: Fr, _blockHash: BlockHash) {
    return this.archives.some(archive => archive.equals(archiveRoot))
      ? Promise.resolve(MembershipWitness.random(ARCHIVE_HEIGHT))
      : Promise.reject(new Error(`The node does not have archive ${archiveRoot}`));
  }

  public getL1ToL2MessageMembershipWitness(_messageHash: Fr, _blockHash?: BlockHash) {
    return Promise.resolve(MembershipWitness.random(L1_TO_L2_MSG_TREE_HEIGHT));
  }

  public getL1ToL2MessageHash(_leafIndex: bigint) {
    return Promise.resolve(undefined);
  }

  private async getWitness(blockNumber: BlockNumber) {
    const { data } = this.chain.getTx(blockNumber);
    return { ...(await computeTxEffectMembershipWitness([data], 0)), blockNumber };
  }
}

function makeOxidePayload(withdrawal: OxideWithdrawal, messageHash: Fr, fleetUrl: string): ExecutionPayload {
  const flags = RelayFlag.WITNESSES | RelayFlag.RESOLVED_ARGS;
  return {
    payloadType: RelayPayloadType.OXIDE_WITHDRAWAL,
    target: OXIDE_WITHDRAWAL_ADAPTER_ADDRESS,
    ...splitTargetCalldata(flags, hexToBuffer(encodeOxideWithdrawal(withdrawal))),
    flags,
    messages: [{ hash: messageHash }],
    handlerData: Buffer.from(fleetUrl),
  };
}

async function deployContract({ client, cheatCodes }: RelayL1, abi: Abi, bytecode: Hex, args: unknown[]) {
  const hash = await client.deployContract({ abi, bytecode, args });
  await cheatCodes.evmMine();
  const { contractAddress } = await client.waitForTransactionReceipt({ hash });
  return EthAddress.fromString(contractAddress!);
}
