import { RollupAbi } from '@aztec-foundation/l1-artifacts';

import {
  BatchedBlobAccumulator,
  Blob,
  computeBlobsHashFromBlobs,
  getBlobsPerL1Block,
  getEthBlobEvaluationInputs,
  getPrefixedEthBlobCommitments,
} from '@aztec-labs/blob-lib';
import { MAX_CHECKPOINTS_PER_EPOCH } from '@aztec-labs/constants';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { DefaultL1ContractsConfig } from '@aztec-labs/ethereum/config';
import { RollupContract } from '@aztec-labs/ethereum/contracts';
import { deployAztecL1Contracts } from '@aztec-labs/ethereum/deploy-aztec-l1-contracts';
import { type Anvil, EthCheatCodes, startAnvil } from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { makeTuple } from '@aztec-labs/foundation/array';
import { CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { TestDateProvider } from '@aztec-labs/foundation/timer';
import { CommitteeAttestationsAndSigners, Signature } from '@aztec-labs/stdlib/block';
import { GasFees } from '@aztec-labs/stdlib/gas';
import { Proof } from '@aztec-labs/stdlib/proofs';
import { CheckpointHeader, EpochConstantData, FeeRecipient, RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';
import { type Hex, encodeFunctionData, parseGwei } from 'viem';
import { foundry } from 'viem/chains';

const DEPLOYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

/** A real rollup on anvil, whose first epoch has checkpoints with empty blobs, and whose verifier accepts any proof. */
export class RollupWithCheckpoints {
  private readonly headers: CheckpointHeader[] = [];
  /** The root after each checkpoint, starting with the one of genesis. */
  private readonly archives: Fr[] = [];
  private readonly blobFields: Fr[][] = [];
  private readonly attestations = CommitteeAttestationsAndSigners.packAttestations([]);

  private constructor(
    public readonly anvil: Anvil,
    public readonly rpcUrl: string,
    public readonly cheatCodes: EthCheatCodes,
    public readonly dateProvider: TestDateProvider,
    /** Client of the account that deployed the contracts. */
    public readonly client: ExtendedViemWalletClient,
    public readonly rollup: RollupContract,
    private readonly constants: EpochConstantData,
  ) {}

  public static async start(numCheckpoints: number): Promise<RollupWithCheckpoints> {
    const { anvil, rpcUrl } = await startAnvil({ port: 0 });
    const dateProvider = new TestDateProvider();
    const cheatCodes = new EthCheatCodes([rpcUrl], dateProvider);
    const vkTreeRoot = Fr.random();
    const protocolContractsHash = Fr.random();
    const genesisArchiveRoot = Fr.random();
    const { l1ContractAddresses, rollupVersion } = await deployAztecL1Contracts(rpcUrl, DEPLOYER_KEY, foundry.id, {
      ...DefaultL1ContractsConfig,
      aztecTargetCommitteeSize: 0,
      slasherEnabled: false,
      vkTreeRoot,
      protocolContractsHash,
      genesisArchiveRoot,
      realVerifier: false,
    });
    const constants = new EpochConstantData(
      new Fr(foundry.id),
      new Fr(rollupVersion),
      vkTreeRoot,
      protocolContractsHash,
      Fr.ZERO,
    );
    const client = createExtendedL1Client([rpcUrl], DEPLOYER_KEY, foundry, 100);
    const rollup = new RollupContract(client, l1ContractAddresses.rollupAddress);
    const chain = new RollupWithCheckpoints(anvil, rpcUrl, cheatCodes, dateProvider, client, rollup, constants);
    chain.archives.push(genesisArchiveRoot);
    for (let i = 0; i < numCheckpoints; i++) {
      await chain.propose();
    }
    return chain;
  }

  public async stop(): Promise<void> {
    await this.anvil.stop();
  }

  public get rollupAddress(): EthAddress {
    return EthAddress.fromString(this.rollup.address);
  }

  public async getVerifier(): Promise<EthAddress> {
    const { address } = this.rollup;
    return EthAddress.fromString(
      await this.client.readContract({ address, abi: RollupAbi, functionName: 'getEpochProofVerifier' }),
    );
  }

  /** Waits for a transaction that has to work. */
  public async waitFor(hash: Hex) {
    const receipt = await this.client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toEqual('success');
    return receipt;
  }

  /** Makes the arguments of a proof of the first checkpoints. */
  public async makeProof(length: number, proverId: EthAddress) {
    const batchedBlobInputs = await BatchedBlobAccumulator.batch(this.blobFields.slice(0, length));
    const proven = this.headers.slice(0, length);
    const publicInputs = new RootRollupPublicInputs(
      this.archives[0],
      this.archives[length],
      proven.at(-1)!.epochOutHash,
      Fr.ZERO,
      Fr.ZERO,
      makeTuple(MAX_CHECKPOINTS_PER_EPOCH, i => proven[i]?.hash() ?? Fr.ZERO),
      makeTuple(MAX_CHECKPOINTS_PER_EPOCH, i =>
        proven[i] ? new FeeRecipient(proven[i].coinbase, proven[i].accumulatedFees) : FeeRecipient.empty(),
      ),
      EpochConstantData.from({ ...this.constants, proverId: proverId.toField() }),
      batchedBlobInputs.toFinalBlobAccumulator(),
    );
    return {
      epochNumber: EpochNumber(0),
      fromCheckpoint: CheckpointNumber(1),
      toCheckpoint: CheckpointNumber(length),
      publicInputs,
      proof: Proof.empty(),
      batchedBlobInputs,
      attestations: this.attestations,
      headers: proven,
      kind: 'partial' as const,
    };
  }

  /** Returns the data to submit a proof of another prover. */
  public async encodeProofOfOthers(length: number): Promise<Hex> {
    const { publicInputs, batchedBlobInputs, headers } = await this.makeProof(length, EthAddress.random());
    return encodeFunctionData({
      abi: RollupAbi,
      functionName: 'submitEpochRootProof',
      args: [
        {
          start: 1n,
          end: BigInt(length),
          args: {
            previousArchive: publicInputs.previousArchiveRoot.toString(),
            endArchive: publicInputs.endArchiveRoot.toString(),
            outHash: publicInputs.outHash.toString(),
            previousInboxRollingHash: Fr.ZERO.toString(),
            endInboxRollingHash: Fr.ZERO.toString(),
            proverId: EthAddress.fromField(publicInputs.constants.proverId).toString(),
          },
          provenCheckpointFees: [],
          headers: headers.map(header => header.toViem()),
          attestations: this.attestations,
          blobInputs: getEthBlobEvaluationInputs(batchedBlobInputs),
          proof: '0x',
        },
      ],
    });
  }

  /**
   * Adds a checkpoint in the next slot, and moves L1 to it.
   * @param epochOutHash - The root of the messages of the epoch until then.
   */
  public async propose({ epochOutHash = Fr.random(), archive = Fr.random() } = {}): Promise<void> {
    const { rollup, headers, archives } = this;
    const slot = SlotNumber((headers.at(-1)?.slotNumber ?? (await rollup.getSlotNumber())) + 1);
    const timestamp = await rollup.getTimestampForSlot(slot);
    await this.cheatCodes.warp(Number(timestamp), { silent: true });
    const fields = [new Fr(headers.length + 1)];
    const blobs = await getBlobsPerL1Block(fields);
    const header = CheckpointHeader.empty({
      lastArchiveRoot: archives.at(-1)!,
      blobsHash: computeBlobsHashFromBlobs(blobs),
      epochOutHash,
      slotNumber: slot,
      timestamp,
      coinbase: EthAddress.random(),
      gasFees: new GasFees(0, await rollup.getManaMinFeeAt(timestamp, true)),
    });
    const data = encodeFunctionData({
      abi: RollupAbi,
      functionName: 'propose',
      args: [
        {
          archive: archive.toString(),
          oracleInput: { feeAssetPriceModifier: 0n },
          header: header.toViem(),
          bucketHint: 0n,
        },
        this.attestations,
        [],
        Signature.empty().toViemSignature(),
        getPrefixedEthBlobCommitments(blobs),
      ],
    });
    const hash = await this.client.sendTransaction({
      to: rollup.address,
      data,
      blobs: blobs.map(blob => blob.data),
      kzg: Blob.getViemKzgInstance(),
      maxFeePerBlobGas: parseGwei('10'),
    });
    await this.waitFor(hash);
    headers.push(header);
    archives.push(archive);
    this.blobFields.push(fields);
  }
}
