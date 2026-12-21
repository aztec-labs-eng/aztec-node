import { type ForeignCallHandler, decompressWitness } from '@aztec-foundation/noir-acvm_js';
import { abiDecode } from '@aztec-foundation/noir-noirc_abi';
import type { InputMap } from '@aztec-foundation/noir-types';

import { RetryableError, isSystemError } from '@aztec-labs/foundation/error';
import { runInDirectory } from '@aztec-labs/foundation/fs';
import { type Logger, type LoggerBindings, resolveLogger } from '@aztec-labs/foundation/log';
import { Timer } from '@aztec-labs/foundation/timer';
import type { FunctionArtifactWithContractName } from '@aztec-labs/stdlib/abi';
import type { NoirCompiledCircuitWithName } from '@aztec-labs/stdlib/noir';
import { Buffer } from 'buffer';
import * as proc from 'child_process';
import { promises as fs } from 'fs';
import { randomUUID } from 'node:crypto';
import * as path from 'path';

import type { ACIRCallback, ACIRExecutionResult } from './acvm/acvm.js';
import type { ACVMWitness } from './acvm/acvm_types.js';
import type { CircuitSimulator, ProtocolCircuitResult } from './circuit_simulator.js';

export enum ACVM_RESULT {
  SUCCESS,
  FAILURE,
}

export type ACVMSuccess = {
  status: ACVM_RESULT.SUCCESS;
  duration: number;
  witness: Map<number, string>;
};

export type ACVMFailure = {
  status: ACVM_RESULT.FAILURE;
  reason: string;
};

export type ACVMResult = ACVMSuccess | ACVMFailure;

/**
 * `noir-execute` rejects an artifact whose `debug_symbols` is the empty string, and the protocol
 * circuit artifacts ship with debug info stripped. This is a deflated, base64-encoded
 * `ProgramDebugInfo` with no entries, which deserializes to the same "no debug info" state the
 * stripped artifacts already represent.
 */
const EMPTY_DEBUG_SYMBOLS = 'q1ZKSU0qTY/PzEvLL1ayio6tBQA=';

const PROVER_FILE = 'Prover.json';
const WITNESS_NAME = 'output-witness';

/**
 * Wraps a Node system error in a {@link RetryableError}, since the machine failed rather than the circuit. Any other
 * error, such as a malformed return value, is returned untouched.
 */
function wrapSystemErrorAsRetryable(err: unknown): unknown {
  if (isSystemError(err) && !('retry' in err)) {
    const message = 'message' in err ? String(err.message) : `${err.syscall} failed`;
    return new RetryableError(message, { cause: err });
  }
  return err;
}

export class NativeACVMSimulator implements CircuitSimulator {
  private logger: Logger;
  /**
   * Artifacts are rewritten and written to disk once per circuit rather than per execution: they run
   * to tens of megabytes, and `noir-execute` reads the artifact from a path.
   */
  private artifactPaths = new Map<string, Promise<string>>();

  constructor(
    private workingDirectory: string,
    private pathToNoirExecute: string,
    private witnessFilename?: string,
    loggerOrBindings?: Logger | LoggerBindings,
  ) {
    this.logger = resolveLogger('simulator:acvm-native', loggerOrBindings);
  }

  async executeProtocolCircuit<ReturnType>(
    inputs: InputMap,
    artifact: NoirCompiledCircuitWithName,
    callback: ForeignCallHandler | undefined,
  ): Promise<ProtocolCircuitResult<ReturnType>> {
    this.rejectForeignCalls(callback);
    try {
      return await this.runProtocolCircuit<ReturnType>(inputs, artifact);
    } catch (err) {
      throw wrapSystemErrorAsRetryable(err);
    }
  }

  async executeProtocolCircuitToWitness(
    input: ACVMWitness,
    artifact: NoirCompiledCircuitWithName,
    callback: ForeignCallHandler | undefined,
  ): Promise<ACVMSuccess> {
    this.rejectForeignCalls(callback);
    try {
      return await this.runProtocolCircuitToWitness(input, artifact);
    } catch (err) {
      throw wrapSystemErrorAsRetryable(err);
    }
  }

  executeUserCircuit(
    _input: ACVMWitness,
    _artifact: FunctionArtifactWithContractName,
    _callback: ACIRCallback,
  ): Promise<ACIRExecutionResult> {
    throw new Error('Not implemented');
  }

  private rejectForeignCalls(callback: ForeignCallHandler | undefined) {
    if (callback) {
      throw new Error('Native ACVM simulator does not support foreign calls. Ignoring callback.');
    }
  }

  private async runProtocolCircuit<ReturnType>(
    inputs: InputMap,
    artifact: NoirCompiledCircuitWithName,
  ): Promise<ProtocolCircuitResult<ReturnType>> {
    const artifactPath = await this.getArtifactPath(artifact);

    return await runInDirectory(
      this.workingDirectory,
      async directory => {
        const proverFile = path.join(directory, PROVER_FILE);
        await fs.writeFile(proverFile, JSON.stringify(inputs));

        // `--overwrite-return` writes the circuit's return value back into the prover file in ABI
        // form, which is what the caller wants; the solved witness is only asked for when something
        // downstream consumes the file, so that a simulation does not pay to write and compress it.
        const timer = new Timer();
        await this.run(artifactPath, proverFile, directory, this.witnessFilename !== undefined);
        const duration = timer.ms();

        if (this.witnessFilename !== undefined) {
          await fs.copyFile(path.join(directory, `${WITNESS_NAME}.gz`), this.witnessFilename);
        }

        const { return: returnValue } = JSON.parse(await fs.readFile(proverFile, 'utf-8'));
        return { returnValue: returnValue as ReturnType, duration };
      },
      false,
      this.logger,
    );
  }

  private async runProtocolCircuitToWitness(
    input: ACVMWitness,
    artifact: NoirCompiledCircuitWithName,
  ): Promise<ACVMSuccess> {
    const artifactPath = await this.getArtifactPath(artifact);

    return await runInDirectory(
      this.workingDirectory,
      async directory => {
        // `noir-execute` takes inputs in ABI form, so a caller holding a witness map has to have it
        // decoded back. Only this witness-level entry point pays for that.
        const { inputs } = abiDecode(artifact.abi, input) as { inputs: InputMap };
        await fs.writeFile(path.join(directory, PROVER_FILE), JSON.stringify(inputs));

        const timer = new Timer();
        await this.run(artifactPath, path.join(directory, PROVER_FILE), directory, true);
        const witnessPath = path.join(directory, `${WITNESS_NAME}.gz`);
        const witness = decompressWitness(await fs.readFile(witnessPath));
        const duration = timer.ms();

        if (this.witnessFilename !== undefined) {
          await fs.copyFile(witnessPath, this.witnessFilename);
        }
        return { status: ACVM_RESULT.SUCCESS as const, witness, duration };
      },
      false,
      this.logger,
    );
  }

  /**
   * Spawns `noir-execute`, resolving once the circuit has been solved. A child that could not start or was killed by
   * a signal (such as the OOM killer's SIGKILL) rejects as retryable; a child that exits with a code rejects as
   * permanent, since that is how `noir-execute` reports a circuit that cannot be solved for these inputs.
   */
  private run(artifactPath: string, proverFile: string, directory: string, saveWitness: boolean): Promise<void> {
    const args = [
      'execute',
      '--artifact-path',
      artifactPath,
      '--prover-file',
      proverFile,
      '--overwrite-return',
      // Without an output directory the witness is solved and discarded, skipping the msgpack
      // serialization and gzip of a witness that can run to tens of megabytes.
      ...(saveWitness ? ['--output-dir', directory, '--witness-name', WITNESS_NAME] : []),
    ];

    this.logger.debug(`Calling noir-execute with ${args.join(' ')}`);

    return new Promise((resolve, reject) => {
      const errChunks: Buffer[] = [];
      let errLen = 0;
      const child = proc.spawn(this.pathToNoirExecute, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr.on('data', (data: Buffer) => {
        errChunks.push(data);
        errLen += data.length;
      });
      let spawnFailed = false;
      child.on('error', err => {
        spawnFailed = true;
        reject(new RetryableError(`Failed to spawn noir-execute: ${err.message}`, { cause: err }));
      });
      child.on('close', (code, signal) => {
        // A child that failed to spawn can still emit `close`; the spawn error already describes the failure.
        if (spawnFailed) {
          return;
        }
        if (code === 0) {
          resolve();
          return;
        }
        const stderr = Buffer.concat(errChunks, errLen).toString('utf-8');
        this.logger.error(`From noir-execute: ${stderr}`, { code, signal });
        // SIGKILL is what the OOM killer sends, so retry it. Other signals are either a crash (SIGSEGV, SIGABRT) that may
        // recur on the same inputs, or a shutdown that reaches the agent too, which then reports its own failure.
        if (signal === 'SIGKILL') {
          reject(new RetryableError(`noir-execute was killed by ${signal}: ${stderr}`));
        } else if (signal) {
          reject(new Error(`noir-execute was killed by ${signal}: ${stderr}`));
        } else {
          reject(new Error(`Failed to generate witness: ${stderr}`));
        }
      });
    });
  }

  /**
   * Writes the artifact in the shape `noir-execute` expects, reusing the file across executions of
   * the same circuit. Keyed on the fields that distinguish a circuit's compiled output, since
   * simulated and real variants of a circuit share a name.
   */
  protected getArtifactPath(artifact: NoirCompiledCircuitWithName): Promise<string> {
    const key = `${artifact.name}-${artifact.hash ?? 'nohash'}-${artifact.bytecode.length}`;
    let written = this.artifactPaths.get(key);
    if (!written) {
      written = (async () => {
        const dir = path.join(this.workingDirectory, 'artifacts');
        await fs.mkdir(dir, { recursive: true });
        const artifactPath = path.join(dir, `${key}.json`);
        /* eslint-disable camelcase */
        const { noir_version, hash, abi, bytecode } = artifact as NoirCompiledCircuitWithName & {
          noir_version?: string;
        };
        const contents = JSON.stringify({
          noir_version: noir_version ?? '0.0.0',
          hash: hash ?? 0,
          abi,
          bytecode,
          debug_symbols: EMPTY_DEBUG_SYMBOLS,
          file_map: {},
        });
        /* eslint-enable camelcase */
        // The working directory is shared: it comes from configuration (NOIR_EXECUTE_WORKING_DIRECTORY), so
        // another process can be reading this artifact while this one writes it. The key covers the
        // compiled output, so concurrent writers agree on the contents, but a plain write is not
        // atomic and would expose a truncated file. Write aside and rename, which is atomic within
        // a filesystem, so a reader sees either no file or a complete one.
        //
        // The aside path is unique per write rather than per process: `artifactPaths` only dedupes within
        // one simulator, so two simulators in the same process (two prover nodes under one test, or the
        // per-invocation simulators a single prover builds) reach here concurrently for the same circuit.
        // Sharing an aside path there lets one rename it away before the other renames, and the loser fails
        // with ENOENT on a proving job that is never retried. The suffix comes from `node:crypto` rather than
        // the foundation helper, which degrades to a per-process counter under SEED and would collide again
        // across the processes sharing this directory. The pid stays as a prefix so a stray aside file names
        // the process that left it.
        const pendingPath = `${artifactPath}.${process.pid}.${randomUUID()}.tmp`;
        await fs.writeFile(pendingPath, contents);
        await fs.rename(pendingPath, artifactPath);
        return artifactPath;
      })();
      this.artifactPaths.set(key, written);
    }
    return written;
  }
}
