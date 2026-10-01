import { AztecClientBackend, type BackendOptions, Barretenberg } from '@aztec-foundation/bb.js';
import { serializeWitness } from '@aztec-foundation/noir-noirc_abi';
import type { Abi, WitnessMap } from '@aztec-foundation/noir-types';

import { getEnv } from '@aztec-labs/foundation/config/env';
import { gunzip } from '@aztec-labs/foundation/gzip';
import { type LogLevel, type Logger, createLogger } from '@aztec-labs/foundation/log';
import { Timer } from '@aztec-labs/foundation/timer';
import {
  convertHidingKernelPublicInputsToWitnessMapWithAbi,
  convertHidingKernelToRollupInputsToWitnessMapWithAbi,
  convertPrivateKernelInit2InputsToWitnessMapWithAbi,
  convertPrivateKernelInit2OutputsFromWitnessMapWithAbi,
  convertPrivateKernelInit3InputsToWitnessMapWithAbi,
  convertPrivateKernelInit3OutputsFromWitnessMapWithAbi,
  convertPrivateKernelInit4InputsToWitnessMapWithAbi,
  convertPrivateKernelInit4OutputsFromWitnessMapWithAbi,
  convertPrivateKernelInit5InputsToWitnessMapWithAbi,
  convertPrivateKernelInit5OutputsFromWitnessMapWithAbi,
  convertPrivateKernelInitInputsToWitnessMapWithAbi,
  convertPrivateKernelInitOutputsFromWitnessMapWithAbi,
  convertPrivateKernelInner2InputsToWitnessMapWithAbi,
  convertPrivateKernelInner2OutputsFromWitnessMapWithAbi,
  convertPrivateKernelInner3InputsToWitnessMapWithAbi,
  convertPrivateKernelInner3OutputsFromWitnessMapWithAbi,
  convertPrivateKernelInner4InputsToWitnessMapWithAbi,
  convertPrivateKernelInner4OutputsFromWitnessMapWithAbi,
  convertPrivateKernelInner5InputsToWitnessMapWithAbi,
  convertPrivateKernelInner5OutputsFromWitnessMapWithAbi,
  convertPrivateKernelInnerInputsToWitnessMapWithAbi,
  convertPrivateKernelInnerOutputsFromWitnessMapWithAbi,
  convertPrivateKernelResetInputsToWitnessMapWithAbi,
  convertPrivateKernelResetOutputsFromWitnessMapWithAbi,
  convertPrivateKernelResetTailInputsToWitnessMapWithAbi,
  convertPrivateKernelResetTailToPublicInputsToWitnessMapWithAbi,
  convertPrivateKernelTailForPublicOutputsFromWitnessMapWithAbi,
  convertPrivateKernelTailOutputsFromWitnessMapWithAbi,
  foreignCallHandler,
  getPrivateKernelResetArtifactName,
  getPrivateKernelResetTailArtifactName,
  updateResetCircuitSampleInputs,
} from '@aztec-labs/noir-protocol-circuits-types/client';
import {
  type ArtifactProvider,
  type ClientProtocolArtifact,
  mapProtocolArtifactNameToCircuitName,
} from '@aztec-labs/noir-protocol-circuits-types/types';
import type { CircuitSimulator } from '@aztec-labs/simulator/client';
import type { PrivateKernelProver } from '@aztec-labs/stdlib/interfaces/client';
import type {
  HidingKernelToPublicPrivateInputs,
  HidingKernelToRollupPrivateInputs,
  PrivateExecutionStep,
  PrivateKernelCircuitPublicInputs,
  PrivateKernelInit2CircuitPrivateInputs,
  PrivateKernelInit3CircuitPrivateInputs,
  PrivateKernelInit4CircuitPrivateInputs,
  PrivateKernelInit5CircuitPrivateInputs,
  PrivateKernelInitCircuitPrivateInputs,
  PrivateKernelInner2CircuitPrivateInputs,
  PrivateKernelInner3CircuitPrivateInputs,
  PrivateKernelInner4CircuitPrivateInputs,
  PrivateKernelInner5CircuitPrivateInputs,
  PrivateKernelInnerCircuitPrivateInputs,
  PrivateKernelResetCircuitPrivateInputs,
  PrivateKernelResetTailCircuitPrivateInputs,
  PrivateKernelSimulateOutput,
  PrivateKernelTailCircuitPublicInputs,
} from '@aztec-labs/stdlib/kernel';
import type { NoirCompiledCircuitWithName } from '@aztec-labs/stdlib/noir';
import { ChonkProofWithPublicInputs } from '@aztec-labs/stdlib/proofs';
import type { CircuitSimulationStats, CircuitWitnessGenerationStats } from '@aztec-labs/stdlib/stats';
import { Buffer } from 'buffer';

export type BBPrivateKernelProverOptions = Omit<BackendOptions, 'logger'> & { logger?: Logger };
export abstract class BBPrivateKernelProver implements PrivateKernelProver {
  private log: Logger;

  /**
   * The bb this prover accumulates on, created on first use and kept for the life of the prover.
   *
   * Its own rather than the process-wide singleton. Accumulation is a session — chonkStart, a load
   * and an accumulate per circuit, then chonkProve — while the singleton is shared with every
   * protocol hash on a node, so a hash would queue behind a whole proof and two proofs would
   * interleave into one session and corrupt each other. Stateless callers, gate counting included,
   * stay on the singleton where they belong.
   */
  private chonkBb: Barretenberg | undefined;

  /** Serialises accumulation: bb holds one session, so two proofs cannot share a process. */
  private accumulating: Promise<unknown> = Promise.resolve();

  constructor(
    protected artifactProvider: ArtifactProvider,
    protected simulator: CircuitSimulator,
    protected options: BBPrivateKernelProverOptions = {},
  ) {
    this.log = options.logger || createLogger('bb-prover:private-kernel');
  }

  public async generateInitOutput(
    inputs: PrivateKernelInitCircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'PrivateKernelInitArtifact',
      convertPrivateKernelInitInputsToWitnessMapWithAbi,
      convertPrivateKernelInitOutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateInit(
    inputs: PrivateKernelInitCircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.simulateCircuitOutput(
      inputs,
      'PrivateKernelInitArtifact',
      convertPrivateKernelInitInputsToWitnessMapWithAbi,
      convertPrivateKernelInitOutputsFromWitnessMapWithAbi,
    );
  }

  public async generateInit2Output(
    inputs: PrivateKernelInit2CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'PrivateKernelInit2Artifact',
      convertPrivateKernelInit2InputsToWitnessMapWithAbi,
      convertPrivateKernelInit2OutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateInit2(
    inputs: PrivateKernelInit2CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.simulateCircuitOutput(
      inputs,
      'PrivateKernelInit2Artifact',
      convertPrivateKernelInit2InputsToWitnessMapWithAbi,
      convertPrivateKernelInit2OutputsFromWitnessMapWithAbi,
    );
  }

  public async generateInit3Output(
    inputs: PrivateKernelInit3CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'PrivateKernelInit3Artifact',
      convertPrivateKernelInit3InputsToWitnessMapWithAbi,
      convertPrivateKernelInit3OutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateInit3(
    inputs: PrivateKernelInit3CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.simulateCircuitOutput(
      inputs,
      'PrivateKernelInit3Artifact',
      convertPrivateKernelInit3InputsToWitnessMapWithAbi,
      convertPrivateKernelInit3OutputsFromWitnessMapWithAbi,
    );
  }

  public async generateInit4Output(
    inputs: PrivateKernelInit4CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'PrivateKernelInit4Artifact',
      convertPrivateKernelInit4InputsToWitnessMapWithAbi,
      convertPrivateKernelInit4OutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateInit4(
    inputs: PrivateKernelInit4CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.simulateCircuitOutput(
      inputs,
      'PrivateKernelInit4Artifact',
      convertPrivateKernelInit4InputsToWitnessMapWithAbi,
      convertPrivateKernelInit4OutputsFromWitnessMapWithAbi,
    );
  }

  public async generateInit5Output(
    inputs: PrivateKernelInit5CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'PrivateKernelInit5Artifact',
      convertPrivateKernelInit5InputsToWitnessMapWithAbi,
      convertPrivateKernelInit5OutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateInit5(
    inputs: PrivateKernelInit5CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.simulateCircuitOutput(
      inputs,
      'PrivateKernelInit5Artifact',
      convertPrivateKernelInit5InputsToWitnessMapWithAbi,
      convertPrivateKernelInit5OutputsFromWitnessMapWithAbi,
    );
  }

  public async generateInnerOutput(
    inputs: PrivateKernelInnerCircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'PrivateKernelInnerArtifact',
      convertPrivateKernelInnerInputsToWitnessMapWithAbi,
      convertPrivateKernelInnerOutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateInner(
    inputs: PrivateKernelInnerCircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.simulateCircuitOutput(
      inputs,
      'PrivateKernelInnerArtifact',
      convertPrivateKernelInnerInputsToWitnessMapWithAbi,
      convertPrivateKernelInnerOutputsFromWitnessMapWithAbi,
    );
  }

  public async generateInner2Output(
    inputs: PrivateKernelInner2CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'PrivateKernelInner2Artifact',
      convertPrivateKernelInner2InputsToWitnessMapWithAbi,
      convertPrivateKernelInner2OutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateInner2(
    inputs: PrivateKernelInner2CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.simulateCircuitOutput(
      inputs,
      'PrivateKernelInner2Artifact',
      convertPrivateKernelInner2InputsToWitnessMapWithAbi,
      convertPrivateKernelInner2OutputsFromWitnessMapWithAbi,
    );
  }

  public async generateInner3Output(
    inputs: PrivateKernelInner3CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'PrivateKernelInner3Artifact',
      convertPrivateKernelInner3InputsToWitnessMapWithAbi,
      convertPrivateKernelInner3OutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateInner3(
    inputs: PrivateKernelInner3CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.simulateCircuitOutput(
      inputs,
      'PrivateKernelInner3Artifact',
      convertPrivateKernelInner3InputsToWitnessMapWithAbi,
      convertPrivateKernelInner3OutputsFromWitnessMapWithAbi,
    );
  }

  public async generateInner4Output(
    inputs: PrivateKernelInner4CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'PrivateKernelInner4Artifact',
      convertPrivateKernelInner4InputsToWitnessMapWithAbi,
      convertPrivateKernelInner4OutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateInner4(
    inputs: PrivateKernelInner4CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.simulateCircuitOutput(
      inputs,
      'PrivateKernelInner4Artifact',
      convertPrivateKernelInner4InputsToWitnessMapWithAbi,
      convertPrivateKernelInner4OutputsFromWitnessMapWithAbi,
    );
  }

  public async generateInner5Output(
    inputs: PrivateKernelInner5CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'PrivateKernelInner5Artifact',
      convertPrivateKernelInner5InputsToWitnessMapWithAbi,
      convertPrivateKernelInner5OutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateInner5(
    inputs: PrivateKernelInner5CircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    return await this.simulateCircuitOutput(
      inputs,
      'PrivateKernelInner5Artifact',
      convertPrivateKernelInner5InputsToWitnessMapWithAbi,
      convertPrivateKernelInner5OutputsFromWitnessMapWithAbi,
    );
  }

  public async generateResetOutput(
    inputs: PrivateKernelResetCircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    const variantInputs = inputs.trimToSizes();
    const artifactName = getPrivateKernelResetArtifactName(inputs.dimensions);
    return await this.generateCircuitOutput(
      variantInputs,
      artifactName,
      convertPrivateKernelResetInputsToWitnessMapWithAbi,
      convertPrivateKernelResetOutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateReset(
    inputs: PrivateKernelResetCircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelCircuitPublicInputs>> {
    updateResetCircuitSampleInputs(inputs);
    const variantInputs = inputs.trimToSizes();
    const artifactName = getPrivateKernelResetArtifactName(inputs.dimensions);
    return await this.simulateCircuitOutput(
      variantInputs,
      artifactName,
      convertPrivateKernelResetInputsToWitnessMapWithAbi,
      convertPrivateKernelResetOutputsFromWitnessMapWithAbi,
    );
  }

  public async generateResetTailOutput(
    inputs: PrivateKernelResetTailCircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelTailCircuitPublicInputs>> {
    const artifactName = getPrivateKernelResetTailArtifactName(inputs.dimensions, inputs.isForPublic());
    if (!inputs.isForPublic()) {
      return await this.generateCircuitOutput(
        inputs,
        artifactName,
        convertPrivateKernelResetTailInputsToWitnessMapWithAbi,
        convertPrivateKernelTailOutputsFromWitnessMapWithAbi,
      );
    }
    return await this.generateCircuitOutput(
      inputs,
      artifactName,
      convertPrivateKernelResetTailToPublicInputsToWitnessMapWithAbi,
      convertPrivateKernelTailForPublicOutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateResetTail(
    inputs: PrivateKernelResetTailCircuitPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelTailCircuitPublicInputs>> {
    const artifactName = getPrivateKernelResetTailArtifactName(inputs.dimensions, inputs.isForPublic());
    if (!inputs.isForPublic()) {
      return await this.simulateCircuitOutput(
        inputs,
        artifactName,
        convertPrivateKernelResetTailInputsToWitnessMapWithAbi,
        convertPrivateKernelTailOutputsFromWitnessMapWithAbi,
      );
    }
    return await this.simulateCircuitOutput(
      inputs,
      artifactName,
      convertPrivateKernelResetTailToPublicInputsToWitnessMapWithAbi,
      convertPrivateKernelTailForPublicOutputsFromWitnessMapWithAbi,
    );
  }

  public async generateHidingToRollupOutput(
    inputs: HidingKernelToRollupPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelTailCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'HidingKernelToRollup',
      convertHidingKernelToRollupInputsToWitnessMapWithAbi,
      convertPrivateKernelTailOutputsFromWitnessMapWithAbi,
    );
  }

  public async generateHidingToPublicOutput(
    inputs: HidingKernelToPublicPrivateInputs,
  ): Promise<PrivateKernelSimulateOutput<PrivateKernelTailCircuitPublicInputs>> {
    return await this.generateCircuitOutput(
      inputs,
      'HidingKernelToPublic',
      convertHidingKernelPublicInputsToWitnessMapWithAbi,
      convertPrivateKernelTailForPublicOutputsFromWitnessMapWithAbi,
    );
  }

  public async simulateCircuitOutput<
    I extends { toBuffer: () => Buffer },
    O extends PrivateKernelCircuitPublicInputs | PrivateKernelTailCircuitPublicInputs,
  >(
    inputs: I,
    circuitType: ClientProtocolArtifact,
    convertInputs: (inputs: I, abi: Abi) => WitnessMap,
    convertOutputs: (outputs: WitnessMap, abi: Abi) => O,
  ): Promise<PrivateKernelSimulateOutput<O>> {
    const compiledCircuit: NoirCompiledCircuitWithName =
      await this.artifactProvider.getSimulatedClientCircuitArtifactByName(circuitType);

    const witnessMap = convertInputs(inputs, compiledCircuit.abi);

    const outputWitness = await this.simulator
      .executeProtocolCircuitToWitness(witnessMap, compiledCircuit, foreignCallHandler)
      .catch((err: Error) => {
        this.log.debug(`Failed to simulate ${circuitType}`, {
          circuitName: mapProtocolArtifactNameToCircuitName(circuitType),
          error: err,
        });
        throw err;
      });
    const output = convertOutputs(outputWitness.witness, compiledCircuit.abi);

    this.log.debug(`Simulated ${circuitType}`, {
      eventName: 'circuit-simulation',
      circuitName: mapProtocolArtifactNameToCircuitName(circuitType),
      duration: outputWitness.duration,
      inputSize: inputs.toBuffer().length,
      outputSize: output.toBuffer().length,
    } satisfies CircuitSimulationStats);

    return this.makeEmptyKernelSimulateOutput<O>(output, circuitType);
  }

  public async generateCircuitOutput<
    I extends { toBuffer: () => Buffer },
    O extends PrivateKernelCircuitPublicInputs | PrivateKernelTailCircuitPublicInputs,
  >(
    inputs: I,
    circuitType: ClientProtocolArtifact,
    convertInputs: (inputs: I, abi: Abi) => WitnessMap,
    convertOutputs: (outputs: WitnessMap, abi: Abi) => O,
  ): Promise<PrivateKernelSimulateOutput<O>> {
    this.log.debug(`Generating witness for ${circuitType}`);
    const compiledCircuit: NoirCompiledCircuitWithName =
      await this.artifactProvider.getClientCircuitArtifactByName(circuitType);

    const witnessMap = convertInputs(inputs, compiledCircuit.abi);
    const outputWitness = await this.simulator.executeProtocolCircuitToWitness(
      witnessMap,
      compiledCircuit,
      foreignCallHandler,
    );
    const output = convertOutputs(outputWitness.witness, compiledCircuit.abi);

    this.log.debug(`Generated witness for ${circuitType}`, {
      eventName: 'circuit-witness-generation',
      circuitName: mapProtocolArtifactNameToCircuitName(circuitType),
      duration: outputWitness.duration,
      inputSize: inputs.toBuffer().length,
      outputSize: output.toBuffer().length,
    } satisfies CircuitWitnessGenerationStats);

    const verificationKey = await this.artifactProvider.getCircuitVkByName(circuitType);
    const bytecode = Buffer.from(compiledCircuit.bytecode, 'base64');

    const kernelOutput: PrivateKernelSimulateOutput<O> = {
      publicInputs: output,
      verificationKey,
      outputWitness: outputWitness.witness,
      bytecode,
    };
    return kernelOutput;
  }

  public async makeEmptyKernelSimulateOutput<
    PublicInputsType extends PrivateKernelTailCircuitPublicInputs | PrivateKernelCircuitPublicInputs,
  >(publicInputs: PublicInputsType, circuitType: ClientProtocolArtifact) {
    const kernelProofOutput: PrivateKernelSimulateOutput<PublicInputsType> = {
      publicInputs,
      verificationKey: await this.artifactProvider.getCircuitVkByName(circuitType),
      outputWitness: new Map(),
      bytecode: Buffer.from([]),
    };
    return kernelProofOutput;
  }

  /**
   * Runs one accumulation at a time on this prover's own bb, starting it on first use.
   *
   * A failure drops the instance: the session lives in the process, and after a failed accumulation
   * there is no way to tell what bb still holds, so the next proof starts a fresh one. On a native
   * backend that costs a spawn and a connect, with no SRS to reload, which is noise against a proof.
   */
  private accumulate<T>(fn: (bb: Barretenberg) => Promise<T>): Promise<T> {
    const run = this.accumulating.then(async () => {
      // Nothing tears the prover down, so like the singleton this instance must not keep the host
      // process alive while idle; a call in flight still does.
      this.chonkBb ??= await Barretenberg.new({ ...this.options, logger: this.options.logger?.verbose, unref: true });
      try {
        return await fn(this.chonkBb);
      } catch (err) {
        const dead = this.chonkBb;
        this.chonkBb = undefined;
        await dead?.destroy().catch(() => {});
        throw err;
      }
    });
    // The queue must survive a failed proof, so the next caller is not chained to a rejection.
    this.accumulating = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  public createChonkProof(executionSteps: PrivateExecutionStep[]): Promise<ChonkProofWithPublicInputs> {
    return this.accumulate(async barretenberg => {
      const timer = new Timer();
      this.log.info(`Generating ClientIVC proof...`);
      const { bytecodes, witnesses } = await prepareChonkProofInputs(executionSteps);
      const backend = new AztecClientBackend(
        bytecodes,
        barretenberg,
        executionSteps.map(step => step.functionName),
        executionSteps.map(step => step.kind),
      );

      // Use compressed prove path to get both proof fields and compressed proof bytes
      const result = await backend.prove(
        witnesses,
        executionSteps.map(step => step.vk),
        { compress: true },
      );
      this.log.info(`Generated ClientIVC proof`, {
        eventName: 'client-ivc-proof-generation',
        duration: timer.ms(),
        proofSize: result.proofFields.length,
        compressedSize: result.compressedProof?.length,
      });

      // Create ChonkProofWithPublicInputs from the flat field elements
      const proofWithPubInputs = ChonkProofWithPublicInputs.fromBufferArray(result.proofFields);

      // Attach compressed proof bytes to the ChonkProof (without public inputs).
      // The compressed bytes are for the full proof WITH public inputs from bb;
      // when deserializing, the decompressor will strip them to match CHONK_PROOF_LENGTH.
      proofWithPubInputs.compressedProof = result.compressedProof ? Buffer.from(result.compressedProof) : undefined;

      return proofWithPubInputs;
    });
  }

  public async computeGateCountForCircuit(
    _bytecode: Buffer,
    _circuitName: string,
    _circuitKind: PrivateExecutionStep['kind'],
  ): Promise<number> {
    // Note we do not pass the vk to the backend. This is unneeded for gate counts.
    const barretenberg = await Barretenberg.initSingleton({
      ...this.options,
      logger: this.options.logger?.[(getEnv().LOG_LEVEL as LogLevel) || 'verbose'],
    });
    const backend = new AztecClientBackend([await gunzip(_bytecode)], barretenberg, [_circuitName], [_circuitKind]);
    const gateCount = await backend.gates();
    return gateCount[0];
  }
}

/** Decodes execution steps into the bytecodes and witnesses that bb proves a Chonk proof from. */
export async function prepareChonkProofInputs(executionSteps: PrivateExecutionStep[]): Promise<{
  bytecodes: Uint8Array[];
  witnesses: Uint8Array[];
}> {
  const [bytecodes, witnesses] = await Promise.all([
    Promise.all(executionSteps.map(step => gunzip(step.bytecode))),
    Promise.all(executionSteps.map(step => gunzip(serializeWitness(step.witness)))),
  ]);
  return { bytecodes, witnesses };
}
