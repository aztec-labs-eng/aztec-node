import { BBApiException } from '@aztec-foundation/bb.js';
import { abiEncode } from '@aztec-foundation/noir-noirc_abi';
import type { InputMap } from '@aztec-foundation/noir-types';

import {
  AVM_V2_PROOF_LENGTH_IN_FIELDS,
  NESTED_RECURSIVE_PROOF_LENGTH,
  NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
  PAIRING_POINTS_SIZE,
  RECURSIVE_PROOF_LENGTH,
  ULTRA_KECCAK_PROOF_LENGTH,
} from '@aztec-labs/constants';
import { LruMap } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { isRetryableError, isSystemError } from '@aztec-labs/foundation/error';
import { runInDirectory } from '@aztec-labs/foundation/fs';
import { gunzip } from '@aztec-labs/foundation/gzip';
import { createLogger } from '@aztec-labs/foundation/log';
import { hexToBuffer } from '@aztec-labs/foundation/string';
import {
  type ServerProtocolArtifact,
  convertBlockMergeRollupPrivateInputsToNoir,
  convertBlockRootNoTxsRollupPrivateInputsToNoir,
  convertBlockRootRollupPrivateInputsToNoir,
  convertBlockRootSingleTxRollupPrivateInputsToNoir,
  convertCheckpointMergeRollupPrivateInputsToNoir,
  convertCheckpointPaddingRollupPrivateInputsToNoir,
  convertCheckpointRootRollupPrivateInputsToNoir,
  convertCheckpointRootSingleBlockRollupPrivateInputsToNoir,
  convertInboxParityPrivateInputsToNoir,
  convertPrivateTxBaseRollupPrivateInputsToNoir,
  convertPublicChonkVerifierPrivateInputsToNoir,
  convertPublicTxBaseRollupPrivateInputsToNoir,
  convertRootRollupPrivateInputsToNoir,
  convertTxMergeRollupPrivateInputsToNoir,
  getServerCircuitArtifact,
  inboxParityArtifactForSize,
  mapBlockRollupPublicInputsFromNoir,
  mapCheckpointRollupPublicInputsFromNoir,
  mapParityPublicInputsFromNoir,
  mapPublicChonkVerifierPublicInputsFromNoir,
  mapRootRollupPublicInputsFromNoir,
  mapTxRollupPublicInputsFromNoir,
} from '@aztec-labs/noir-protocol-circuits-types/server';
import { ServerCircuitVks } from '@aztec-labs/noir-protocol-circuits-types/server/vks';
import { mapProtocolArtifactNameToCircuitName } from '@aztec-labs/noir-protocol-circuits-types/types';
import { NativeACVMSimulator, type ProtocolCircuitResult } from '@aztec-labs/simulator/server';
import type { AvmCircuitInputs, AvmCircuitPublicInputs } from '@aztec-labs/stdlib/avm';
import { ProvingError } from '@aztec-labs/stdlib/errors';
import {
  type PublicInputsAndRecursiveProof,
  type ServerCircuitProver,
  makePublicInputsAndRecursiveProof,
} from '@aztec-labs/stdlib/interfaces/server';
import type { InboxParityPrivateInputs, ParityPublicInputs } from '@aztec-labs/stdlib/parity';
import { Proof, RecursiveProof, makeRecursiveProofFromBinary } from '@aztec-labs/stdlib/proofs';
import {
  BlockMergeRollupPrivateInputs,
  BlockRollupPublicInputs,
  BlockRootNoTxsRollupPrivateInputs,
  BlockRootRollupPrivateInputs,
  BlockRootSingleTxRollupPrivateInputs,
  CheckpointMergeRollupPrivateInputs,
  CheckpointPaddingRollupPrivateInputs,
  CheckpointRollupPublicInputs,
  CheckpointRootRollupPrivateInputs,
  CheckpointRootSingleBlockRollupPrivateInputs,
  type PrivateTxBaseRollupPrivateInputs,
  PublicChonkVerifierPrivateInputs,
  PublicChonkVerifierPublicInputs,
  PublicTxBaseRollupPrivateInputs,
  type RootRollupPrivateInputs,
  type RootRollupPublicInputs,
  type TxMergeRollupPrivateInputs,
  type TxRollupPublicInputs,
} from '@aztec-labs/stdlib/rollup';
import type { CircuitName, CircuitProvingStats, CircuitWitnessGenerationStats } from '@aztec-labs/stdlib/stats';
import { VerificationKeyData } from '@aztec-labs/stdlib/vks';
import { Attributes, type TelemetryClient, getTelemetryClient, trackSpan } from '@aztec-labs/telemetry-client';
import { Buffer } from 'buffer';
import { promises as fs } from 'fs';
import { createHash } from 'node:crypto';
import * as path from 'path';

import { BBJsFactory, type BBJsProofResult } from '../../bb/bb_js_backend.js';
import type { ACVMConfig, BBConfig } from '../../config.js';
import { getUltraHonkFlavorForCircuit } from '../../honk.js';
import { ProverInstrumentation } from '../../instrumentation.js';
import { constructRecursiveProofFromBuffers } from '../proof_utils.js';

const logger = createLogger('bb-prover');

/** Stable bb rejected the proof, rather than failing to run the verifier. */
class InvalidProofError extends ProvingError {}

export interface BBProverConfig extends BBConfig, ACVMConfig {
  /** Optional boosted bb for proof generation only. Verification always uses bbBinaryPath. */
  bbBoostedBinaryPath?: string;
  /** Enable GPU proving mode (pools long-lived boosted bb processes to keep CUDA context and SRS resident). */
  bbUseGpu?: boolean;
  /** Optional pool size for long-lived boosted bb processes. Defaults to 1 when bbUseGpu is enabled. */
  bbBoostedPoolSize?: number;
  /** Threads for each bb process that generates a proof. Defaults to bb.js's min(16, CPUs). */
  bbProverThreads?: number;
  // list of circuits supported by this prover. defaults to all circuits if empty
  circuitFilter?: ServerProtocolArtifact[];
}

/**
 * Prover implementation that uses barretenberg native proving
 */
export class BBNativeRollupProver implements ServerCircuitProver {
  private instrumentation: ProverInstrumentation;
  private readonly boostedFactory?: BBJsFactory;
  private readonly stableFactory: BBJsFactory;

  constructor(
    private config: BBProverConfig,
    telemetry: TelemetryClient,
  ) {
    if (
      config.bbProverThreads !== undefined &&
      (!Number.isSafeInteger(config.bbProverThreads) || config.bbProverThreads < 1)
    ) {
      throw new Error(`bbProverThreads must be a positive integer, got ${config.bbProverThreads}`);
    }
    if (
      config.bbBoostedPoolSize !== undefined &&
      (!Number.isSafeInteger(config.bbBoostedPoolSize) || config.bbBoostedPoolSize < 1)
    ) {
      throw new Error(`bbBoostedPoolSize must be a positive integer, got ${config.bbBoostedPoolSize}`);
    }
    this.instrumentation = new ProverInstrumentation(telemetry, 'BBNativeRollupProver');
    const options = { logger, debugDir: config.bbDebugOutputDir, threads: config.bbProverThreads };
    this.stableFactory = new BBJsFactory(config.bbBinaryPath, options);
    if (config.bbBoostedBinaryPath) {
      const poolSize = config.bbBoostedPoolSize ?? (config.bbUseGpu ? 1 : undefined);
      const boostedOptions = poolSize !== undefined ? { ...options, poolSize, respawn: true } : options;
      this.boostedFactory = new BBJsFactory(config.bbBoostedBinaryPath, boostedOptions);
    }
  }

  get tracer() {
    return this.instrumentation.tracer;
  }

  /** Destroys the underlying bb.js factories and any pooled bb processes. */
  public async stop(): Promise<void> {
    await Promise.all([this.stableFactory.destroy(), this.boostedFactory?.destroy()]);
  }

  static async new(config: BBProverConfig, telemetry: TelemetryClient = getTelemetryClient()) {
    await fs.access(config.noirExecuteBinaryPath, fs.constants.R_OK);
    await fs.mkdir(config.noirExecuteWorkingDirectory, { recursive: true });
    await fs.access(config.bbBinaryPath, fs.constants.R_OK);
    await fs.mkdir(config.bbWorkingDirectory, { recursive: true });
    logger.info(`Using bb.js API with binary at ${config.bbBinaryPath}`);
    if (config.bbBoostedBinaryPath) {
      await fs.access(config.bbBoostedBinaryPath, fs.constants.X_OK);
      const poolSize = config.bbBoostedPoolSize ?? (config.bbUseGpu ? 1 : undefined);
      logger.info(`Using boosted bb at ${config.bbBoostedBinaryPath} for proof generation only`, {
        bbBoostedBinaryPath: config.bbBoostedBinaryPath,
        bbUseGpu: Boolean(config.bbUseGpu),
        bbBoostedPoolSize: poolSize,
      });
    }
    logger.info(`Using noir-execute at ${config.noirExecuteBinaryPath}`, {
      noirExecuteBinaryPath: config.noirExecuteBinaryPath,
      noirExecuteWorkingDirectory: config.noirExecuteWorkingDirectory,
    });

    return new BBNativeRollupProver(config, telemetry);
  }

  /**
   * Simulates the base parity circuit from its inputs.
   * @param inputs - Inputs to the circuit.
   * @returns The public inputs of the parity circuit.
   */
  @trackSpan('BBNativeRollupProver.getInboxParityProof', { [Attributes.PROTOCOL_CIRCUIT_NAME]: 'inbox-parity' })
  public getInboxParityProof(
    inputs: InboxParityPrivateInputs,
  ): Promise<PublicInputsAndRecursiveProof<ParityPublicInputs, typeof RECURSIVE_PROOF_LENGTH>> {
    return this.createRecursiveProofAndVerify(
      inputs,
      inboxParityArtifactForSize(inputs.size),
      RECURSIVE_PROOF_LENGTH,
      convertInboxParityPrivateInputsToNoir,
      mapParityPublicInputsFromNoir,
    );
  }

  /**
   * Creates an AVM proof and verifies it.
   * @param inputs - The inputs to the AVM circuit.
   * @returns The proof.
   */
  @trackSpan('BBNativeRollupProver.getAvmProof', inputs => ({
    [Attributes.APP_CIRCUIT_NAME]: inputs.hints.tx.hash,
  }))
  public getAvmProof(inputs: AvmCircuitInputs): Promise<RecursiveProof<typeof AVM_V2_PROOF_LENGTH_IN_FIELDS>> {
    return this.proveWithFallback(
      'avm-circuit',
      factory => this.createAvmProof(inputs, factory),
      proof => this.verifyAvmProof(proof.binaryProof, inputs.publicInputs),
    );
  }

  public getPublicChonkVerifierProof(
    inputs: PublicChonkVerifierPrivateInputs,
  ): Promise<
    PublicInputsAndRecursiveProof<PublicChonkVerifierPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>
  > {
    return this.createRecursiveProofAndVerify(
      inputs,
      'PublicChonkVerifier',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertPublicChonkVerifierPrivateInputsToNoir,
      mapPublicChonkVerifierPublicInputsFromNoir,
    );
  }

  /**
   * Simulates the base rollup circuit from its inputs.
   * @param inputs - Inputs to the circuit.
   * @returns The public inputs as outputs of the simulation.
   */
  public getPrivateTxBaseRollupProof(
    inputs: PrivateTxBaseRollupPrivateInputs,
  ): Promise<PublicInputsAndRecursiveProof<TxRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.createRecursiveProofAndVerify(
      inputs,
      'PrivateTxBaseRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertPrivateTxBaseRollupPrivateInputsToNoir,
      mapTxRollupPublicInputsFromNoir,
    );
  }

  /**
   * Requests that the public kernel tail circuit be executed and the proof generated
   * @param kernelRequest - The object encapsulating the request for a proof
   * @returns The requested circuit's public inputs and proof
   */
  public getPublicTxBaseRollupProof(
    inputs: PublicTxBaseRollupPrivateInputs,
  ): Promise<PublicInputsAndRecursiveProof<TxRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.createRecursiveProofAndVerify(
      inputs,
      'PublicTxBaseRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertPublicTxBaseRollupPrivateInputsToNoir,
      mapTxRollupPublicInputsFromNoir,
    );
  }

  /**
   * Simulates the merge rollup circuit from its inputs.
   * @param input - Inputs to the circuit.
   * @returns The public inputs as outputs of the simulation.
   */
  public getTxMergeRollupProof(
    input: TxMergeRollupPrivateInputs,
  ): Promise<PublicInputsAndRecursiveProof<TxRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.createRecursiveProofAndVerify(
      input,
      'TxMergeRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertTxMergeRollupPrivateInputsToNoir,
      mapTxRollupPublicInputsFromNoir,
    );
  }

  public getBlockRootRollupProof(
    input: BlockRootRollupPrivateInputs,
  ): Promise<PublicInputsAndRecursiveProof<BlockRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.createRecursiveProofAndVerify(
      input,
      'BlockRootRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertBlockRootRollupPrivateInputsToNoir,
      mapBlockRollupPublicInputsFromNoir,
    );
  }

  public getBlockRootSingleTxRollupProof(
    input: BlockRootSingleTxRollupPrivateInputs,
  ): Promise<PublicInputsAndRecursiveProof<BlockRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.createRecursiveProofAndVerify(
      input,
      'BlockRootSingleTxRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertBlockRootSingleTxRollupPrivateInputsToNoir,
      mapBlockRollupPublicInputsFromNoir,
    );
  }

  public getBlockRootNoTxsRollupProof(
    input: BlockRootNoTxsRollupPrivateInputs,
  ): Promise<PublicInputsAndRecursiveProof<BlockRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.createRecursiveProofAndVerify(
      input,
      'BlockRootNoTxsRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertBlockRootNoTxsRollupPrivateInputsToNoir,
      mapBlockRollupPublicInputsFromNoir,
    );
  }

  public getBlockMergeRollupProof(
    input: BlockMergeRollupPrivateInputs,
  ): Promise<PublicInputsAndRecursiveProof<BlockRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>> {
    return this.createRecursiveProofAndVerify(
      input,
      'BlockMergeRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertBlockMergeRollupPrivateInputsToNoir,
      mapBlockRollupPublicInputsFromNoir,
    );
  }

  public getCheckpointRootRollupProof(
    input: CheckpointRootRollupPrivateInputs,
  ): Promise<
    PublicInputsAndRecursiveProof<CheckpointRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>
  > {
    return this.createRecursiveProofAndVerify(
      input,
      'CheckpointRootRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertCheckpointRootRollupPrivateInputsToNoir,
      mapCheckpointRollupPublicInputsFromNoir,
    );
  }

  public getCheckpointRootSingleBlockRollupProof(
    input: CheckpointRootSingleBlockRollupPrivateInputs,
  ): Promise<
    PublicInputsAndRecursiveProof<CheckpointRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>
  > {
    return this.createRecursiveProofAndVerify(
      input,
      'CheckpointRootSingleBlockRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertCheckpointRootSingleBlockRollupPrivateInputsToNoir,
      mapCheckpointRollupPublicInputsFromNoir,
    );
  }

  public getCheckpointPaddingRollupProof(
    input: CheckpointPaddingRollupPrivateInputs,
  ): Promise<
    PublicInputsAndRecursiveProof<CheckpointRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>
  > {
    return this.createRecursiveProofAndVerify(
      input,
      'CheckpointPaddingRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertCheckpointPaddingRollupPrivateInputsToNoir,
      mapCheckpointRollupPublicInputsFromNoir,
    );
  }

  public getCheckpointMergeRollupProof(
    input: CheckpointMergeRollupPrivateInputs,
  ): Promise<
    PublicInputsAndRecursiveProof<CheckpointRollupPublicInputs, typeof NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH>
  > {
    return this.createRecursiveProofAndVerify(
      input,
      'CheckpointMergeRollupArtifact',
      NESTED_RECURSIVE_ROLLUP_HONK_PROOF_LENGTH,
      convertCheckpointMergeRollupPrivateInputsToNoir,
      mapCheckpointRollupPublicInputsFromNoir,
    );
  }

  /**
   * Simulates the root rollup circuit from its inputs.
   * @param input - Inputs to the circuit.
   * @returns The public inputs as outputs of the simulation.
   */
  public async getRootRollupProof(
    input: RootRollupPrivateInputs,
  ): Promise<PublicInputsAndRecursiveProof<RootRollupPublicInputs, typeof NESTED_RECURSIVE_PROOF_LENGTH>> {
    const { proof, ...output } = await this.createRecursiveProofAndVerify(
      input,
      'RootRollupArtifact',
      ULTRA_KECCAK_PROOF_LENGTH,
      convertRootRollupPrivateInputsToNoir,
      mapRootRollupPublicInputsFromNoir,
    );

    const recursiveProof = makeRecursiveProofFromBinary(proof.binaryProof, NESTED_RECURSIVE_PROOF_LENGTH);
    // TODO(https://github.com/AztecProtocol/aztec-packages/issues/13188): Remove this hack.
    recursiveProof.binaryProof.numPublicInputs += PAIRING_POINTS_SIZE;

    return { ...output, proof: recursiveProof };
  }

  private async proveWithFallback<T>(
    circuitName: CircuitName,
    generate: (factory: BBJsFactory) => Promise<T>,
    verify: (result: T) => Promise<void>,
  ): Promise<T> {
    if (this.boostedFactory) {
      let stage: 'generation' | 'verification' = 'generation';
      try {
        const result = await generate(this.boostedFactory);
        stage = 'verification';
        await verify(result);
        return result;
      } catch (error) {
        if (stage === 'verification' && !(error instanceof InvalidProofError) && !(error instanceof BBApiException)) {
          throw error;
        }
        logger.error('Boosted bb failed to produce a valid proof; retrying with stable bb', error, {
          circuitName,
          stage,
          bbBoostedBinaryPath: this.config.bbBoostedBinaryPath,
        });
        this.instrumentation.recordProvingFallback(circuitName);
      }
    }

    const result = await generate(this.stableFactory);
    await verify(result);
    return result;
  }

  private async generateWitness<
    Input extends { toBuffer: () => Buffer },
    Output extends { toBuffer: () => Buffer },
    Return extends InputMap,
  >(
    input: Input,
    circuitType: ServerProtocolArtifact,
    convertInput: (input: Input) => InputMap,
    convertOutput: (returnValue: Return) => Output,
    workingDirectory: string,
  ) {
    // Have the ACVM write the partial witness here (still needs a temp directory)
    const outputWitnessFile = path.join(workingDirectory, 'partial-witness.gz');

    // Generate the partial witness using the ACVM
    const simulator = new NativeACVMSimulator(
      this.config.noirExecuteWorkingDirectory,
      this.config.noirExecuteBinaryPath,
      outputWitnessFile,
      logger,
    );

    const artifact = getServerCircuitArtifact(circuitType);

    logger.debug(`Generating witness data for ${circuitType}`);

    const foreignCallHandler = undefined;
    let witnessResult: ProtocolCircuitResult<Return>;
    let output: Output;
    let witness: Uint8Array;
    try {
      witnessResult = await simulator.executeProtocolCircuit<Return>(convertInput(input), artifact, foreignCallHandler);
      output = convertOutput(witnessResult.returnValue);
      // Read and decompress the witness for bb.js
      witness = await gunzip(await fs.readFile(outputWitnessFile));
    } catch (error) {
      // An OOM-killed or unspawnable noir-execute, or an OS error reading its witness, is retryable; a circuit that
      // cannot be solved for these inputs, or a witness that does not decode, is not.
      const retry = isRetryableError(error) || isSystemError(error);
      throw new ProvingError(`Failed to generate witness for ${circuitType}: ${error}`, error, retry);
    }

    const circuitName = mapProtocolArtifactNameToCircuitName(circuitType);
    this.instrumentation.recordDuration('witGenDuration', circuitName, witnessResult.duration);
    this.instrumentation.recordSize('witGenInputSize', circuitName, input.toBuffer().length);
    this.instrumentation.recordSize('witGenOutputSize', circuitName, output.toBuffer().length);

    logger.info(`Generated witness`, {
      circuitName,
      duration: witnessResult.duration,
      inputSize: input.toBuffer().length,
      outputSize: output.toBuffer().length,
      eventName: 'circuit-witness-generation',
    } satisfies CircuitWitnessGenerationStats);

    // Decompress bytecode for bb.js, cached per process by bytecode digest
    const bytecode = await getDecompressedBytecode(artifact.bytecode);

    // Server circuits have private arguments and a public return. Bind the proof to this job's ACVM return,
    // not to public inputs supplied by the alternate prover alongside its proof.
    const expectedPublicInputs = this.config.bbBoostedBinaryPath
      ? Array.from(abiEncode({ ...artifact.abi, parameters: [] }, {}, witnessResult.returnValue).values(), hexToBuffer)
      : undefined;
    return { output, witness, bytecode, expectedPublicInputs };
  }

  private async generateRollupProof<PROOF_LENGTH extends number>(
    factory: BBJsFactory,
    circuitType: ServerProtocolArtifact,
    bytecode: Uint8Array,
    witness: Uint8Array,
    vkData: VerificationKeyData,
    proofLength: PROOF_LENGTH,
    expectedPublicInputs?: Uint8Array[],
  ) {
    // Prove the circuit via bb.js API
    logger.debug(`Proving ${circuitType} via bb.js...`);

    let proofResult: BBJsProofResult;
    try {
      await using instance = await factory.getInstance();
      proofResult = await instance.generateProof(
        circuitType,
        bytecode,
        vkData.keyAsBytes,
        witness,
        getUltraHonkFlavorForCircuit(circuitType),
      );
    } catch (error) {
      // Preserve retryability of the underlying failure (e.g. a transient bb startup error).
      const retry = isRetryableError(error);
      throw new ProvingError(`Failed to generate proof for ${circuitType}: ${error}`, error, retry);
    }

    return {
      proof: constructRecursiveProofFromBuffers(
        proofResult.proofFields,
        expectedPublicInputs ?? proofResult.publicInputFields,
        vkData,
        proofLength,
      ),
      durationMs: proofResult.durationMs,
    };
  }

  private async createAvmProof(
    input: AvmCircuitInputs,
    factory: BBJsFactory,
  ): Promise<RecursiveProof<typeof AVM_V2_PROOF_LENGTH_IN_FIELDS>> {
    logger.info(`Proving avm-circuit for TX ${input.hints.tx.hash}...`);

    const inputsBuffer = input.serializeWithMessagePack();
    await using instance = await factory.getInstance();
    const { proof: proofFieldArrays, durationMs } = await instance.generateAvmProof(inputsBuffer);

    // Convert Uint8Array[] (32-byte field elements) to Fr[]
    const proofFields = proofFieldArrays.map(f => Fr.fromBuffer(Buffer.from(f)));

    if (proofFields.length !== AVM_V2_PROOF_LENGTH_IN_FIELDS) {
      throw new Error(`Proof has ${proofFields.length} fields, expected exactly ${AVM_V2_PROOF_LENGTH_IN_FIELDS}.`);
    }

    // Build the binary proof from the raw field data
    const rawProofBuffer = Buffer.concat(proofFieldArrays.map(f => Buffer.from(f)));
    const binaryProof = new Proof(rawProofBuffer, /*numPublicInputs=*/ 0);
    const avmProof = new RecursiveProof(proofFields, binaryProof, true, AVM_V2_PROOF_LENGTH_IN_FIELDS);

    const circuitType = 'avm-circuit' as const;
    const appCircuitName = 'unknown' as const;
    this.instrumentation.recordAvmDuration('provingDuration', appCircuitName, durationMs);
    this.instrumentation.recordAvmSize('proofSize', appCircuitName, avmProof.binaryProof.buffer.length);

    logger.info(`Generated proof for ${circuitType}(${input.hints.tx.hash}) in ${Math.ceil(durationMs)} ms`, {
      circuitName: circuitType,
      appCircuitName: input.hints.tx.hash,
      duration: durationMs,
      proofSize: avmProof.binaryProof.buffer.length,
      eventName: 'circuit-proving',
      inputSize: inputsBuffer.length,
      circuitSize: 1 << 21,
      numPublicInputs: 0,
    } satisfies CircuitProvingStats);

    return avmProof;
  }

  /**
   * Executes a circuit and returns its outputs and corresponding proof with embedded aggregation object
   * @param witnessMap - The input witness
   * @param circuitType - The type of circuit to be executed
   * @param proofLength - The length of the proof to be generated. This is a dummy parameter to aid in type checking
   * @param convertInput - Function for mapping the input object to a witness map.
   * @param convertOutput - Function for parsing the output witness to it's corresponding object
   * @returns The circuits output object and it's proof
   */
  private async createRecursiveProofAndVerify<
    PROOF_LENGTH extends number,
    CircuitInputType extends { toBuffer: () => Buffer },
    CircuitOutputType extends { toBuffer: () => Buffer },
    CircuitReturnType extends InputMap,
  >(
    input: CircuitInputType,
    circuitType: ServerProtocolArtifact,
    proofLength: PROOF_LENGTH,
    convertInput: (input: CircuitInputType) => InputMap,
    convertOutput: (returnValue: CircuitReturnType) => CircuitOutputType,
  ): Promise<PublicInputsAndRecursiveProof<CircuitOutputType, PROOF_LENGTH>> {
    // Still need runInDirectory for ACVM witness generation temp files
    const operation = async (workingDirectory: string) => {
      const { witness, bytecode, output, expectedPublicInputs } = await this.generateWitness(
        input,
        circuitType,
        convertInput,
        convertOutput,
        workingDirectory,
      );

      const vkData = this.getVerificationKeyDataForCircuit(circuitType);
      const circuitName = mapProtocolArtifactNameToCircuitName(circuitType);
      const { proof, durationMs } = await this.proveWithFallback(
        circuitName,
        factory =>
          this.generateRollupProof(factory, circuitType, bytecode, witness, vkData, proofLength, expectedPublicInputs),
        result => this.verifyProof(circuitType, result.proof.binaryProof),
      );

      this.instrumentation.recordDuration('provingDuration', circuitName, durationMs);
      this.instrumentation.recordSize('proofSize', circuitName, proof.binaryProof.buffer.length);
      this.instrumentation.recordSize('circuitPublicInputCount', circuitName, vkData.numPublicInputs);
      this.instrumentation.recordSize('circuitSize', circuitName, vkData.circuitSize);
      logger.info(
        `Generated proof for ${circuitType} in ${Math.ceil(durationMs)} ms, size: ${proof.proof.length} fields`,
        {
          circuitName,
          circuitSize: vkData.circuitSize,
          duration: durationMs,
          inputSize: output.toBuffer().length,
          proofSize: proof.binaryProof.buffer.length,
          eventName: 'circuit-proving',
          numPublicInputs: vkData.numPublicInputs,
        } satisfies CircuitProvingStats,
      );

      return makePublicInputsAndRecursiveProof(output, proof, vkData);
    };
    return await this.runInDirectory(operation);
  }

  /**
   * Verifies a proof via bb.js API (no temp files needed).
   * @param circuitType - The type of circuit whose proof is to be verified
   * @param proof - The proof to be verified
   */
  public async verifyProof(circuitType: ServerProtocolArtifact, proof: Proof) {
    const verificationKey = this.getVerificationKeyDataForCircuit(circuitType);
    const flavor = getUltraHonkFlavorForCircuit(circuitType);

    // Split proof buffer into public input fields and proof fields (32-byte each)
    const publicInputFields = splitBufferToFieldArrays(proof.buffer.subarray(0, proof.numPublicInputs * 32));
    const proofFields = splitBufferToFieldArrays(proof.buffer.subarray(proof.numPublicInputs * 32));

    let verified: boolean;
    let durationMs: number;
    try {
      await using instance = await this.stableFactory.getInstance();
      ({ verified, durationMs } = await instance.verifyProof(
        proofFields,
        verificationKey.keyAsBytes,
        publicInputFields,
        flavor,
      ));
    } catch (error) {
      // Preserve retryability of the underlying failure (e.g. a transient bb startup error).
      const retry = isRetryableError(error);
      const message = `Failed to verify proof for ${circuitType}: ${error}`;
      if (error instanceof BBApiException) {
        throw new InvalidProofError(message, error, retry);
      }
      throw new ProvingError(message, error, retry);
    }

    if (!verified) {
      throw new InvalidProofError('Failed to verify proof from key!');
    }

    logger.info(`Successfully verified proof from key in ${durationMs} ms`);
  }

  /** Verify an AVM proof via bb.js API. */
  public async verifyAvmProof(proof: Proof, publicInputs: AvmCircuitPublicInputs) {
    // For AVM proofs, numPublicInputs is 0, so the full buffer is the proof.
    const proofBuffer = proof.buffer.subarray(proof.numPublicInputs * 32);
    // Split the raw proof buffer into 32-byte field element arrays
    const proofFields: Uint8Array[] = [];
    for (let i = 0; i < proofBuffer.length; i += Fr.SIZE_IN_BYTES) {
      proofFields.push(new Uint8Array(proofBuffer.subarray(i, i + Fr.SIZE_IN_BYTES)));
    }
    const piBuffer = publicInputs.serializeWithMessagePack();

    await using instance = await this.stableFactory.getInstance();
    const { verified, durationMs } = await instance.verifyAvmProof(proofFields, piBuffer);

    if (!verified) {
      throw new InvalidProofError('Failed to verify AVM proof!');
    }

    logger.info(`Successfully verified AVM proof in ${durationMs} ms`);
  }

  /**
   * Returns the verification key data for a circuit.
   * @param circuitType - The type of circuit for which the verification key is required
   * @returns The verification key data
   */
  private getVerificationKeyDataForCircuit(circuitType: ServerProtocolArtifact): VerificationKeyData {
    const vk = ServerCircuitVks[circuitType];
    if (vk === undefined) {
      throw new Error('Could not find VK for server artifact ' + circuitType);
    }
    return vk;
  }

  private runInDirectory<T>(fn: (dir: string) => Promise<T>) {
    return runInDirectory(
      this.config.bbWorkingDirectory,
      (dir: string) =>
        fn(dir).catch(err => {
          logger.error(`Error running operation at ${dir}: ${err}`);
          throw err;
        }),
      this.config.bbSkipCleanup,
      logger,
    );
  }
}

/** Split a buffer into 32-byte Uint8Array field elements. */
function splitBufferToFieldArrays(buffer: Buffer): Uint8Array[] {
  const fields: Uint8Array[] = [];
  for (let i = 0; i < buffer.length; i += 32) {
    fields.push(new Uint8Array(buffer.subarray(i, i + 32)));
  }
  return fields;
}

const MAX_DECOMPRESSED_BYTECODE_CACHE_ENTRIES = 64;

const decompressedBytecodeCache = new LruMap<string, Promise<Uint8Array>>(MAX_DECOMPRESSED_BYTECODE_CACHE_ENTRIES);

/**
 * Returns decompressed circuit bytecode, memoized per process in a bounded LRU cache keyed by SHA-256 of the
 * base64-encoded bytecode. Evicts failed decompressions without clobbering newer entries for the same key.
 */
export function getDecompressedBytecode(
  bytecodeBase64: string,
  cache: LruMap<string, Promise<Uint8Array>> = decompressedBytecodeCache,
  decompress: (buf: Buffer) => Promise<Uint8Array> = gunzip,
): Promise<Uint8Array> {
  const key = createHash('sha256').update(bytecodeBase64).digest('hex');
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  const bytecode = (async () => await decompress(Buffer.from(bytecodeBase64, 'base64')))();
  cache.set(key, bytecode);
  void bytecode.catch(() => {
    if (cache.get(key) === bytecode) {
      cache.delete(key);
    }
  });
  return bytecode;
}
