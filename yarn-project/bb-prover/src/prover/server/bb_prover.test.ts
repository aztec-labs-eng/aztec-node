import { LruMap } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { ProvingError } from '@aztec-labs/stdlib/errors';
import { InboxParityPrivateInputs } from '@aztec-labs/stdlib/parity';
import { Proof } from '@aztec-labs/stdlib/proofs';
import { makeInboxParityPrivateInputs } from '@aztec-labs/stdlib/testing';
import { Attributes, Metrics, getTelemetryClient } from '@aztec-labs/telemetry-client';
import { InMemoryMetrics } from '@aztec-labs/telemetry-client/test';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { promises as fs } from 'fs';
import { gzipSync } from 'node:zlib';
import * as os from 'os';
import * as path from 'path';

import { BBJsFactory, BBJsInstance } from '../../bb/bb_js_backend.js';
import { BBNativeRollupProver, type BBProverConfig, getDecompressedBytecode } from './bb_prover.js';

describe('BBNativeRollupProver', () => {
  let workingDirectory: string;

  beforeEach(async () => {
    workingDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-prover-test-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(workingDirectory, { recursive: true, force: true });
  });

  function makeProverConfig(noirExecuteBinaryPath: string): BBProverConfig {
    return {
      bbBinaryPath: path.join(workingDirectory, 'unused-bb'),
      bbWorkingDirectory: path.join(workingDirectory, 'bb'),
      bbSkipCleanup: false,
      numConcurrentIVCVerifiers: 1,
      bbIVCConcurrency: 1,
      bbChonkVerifyMaxBatch: 1,
      bbChonkVerifyConcurrency: 1,
      noirExecuteBinaryPath,
      noirExecuteWorkingDirectory: path.join(workingDirectory, 'acvm'),
    };
  }

  /**
   * Builds a prover whose `noir-execute` is a shell script, so proving fails during witness generation, before bb is
   * ever started. The script receives the prover file as `$5`, the output directory as `$8` and the witness name as
   * `${10}`.
   */
  async function makeProver(noirExecuteBody: string): Promise<BBNativeRollupProver> {
    const noirExecuteBinaryPath = path.join(workingDirectory, 'noir-execute.sh');
    await fs.writeFile(noirExecuteBinaryPath, `#!/bin/sh\n${noirExecuteBody}\n`, { mode: 0o755 });
    const config = makeProverConfig(noirExecuteBinaryPath);
    await fs.mkdir(config.noirExecuteWorkingDirectory);
    await fs.mkdir(config.bbWorkingDirectory);
    return new BBNativeRollupProver(config, getTelemetryClient());
  }

  async function proveWith(prover: BBNativeRollupProver): Promise<unknown> {
    try {
      await prover.getInboxParityProof(makeInboxParityPrivateInputs());
    } catch (err) {
      return err;
    }
    throw new Error('Expected proving to fail');
  }

  describe('stable bb fallback', () => {
    let config: BBProverConfig;
    let telemetry: InMemoryMetrics;
    const inputs = InboxParityPrivateInputs.fromMessages([Fr.ONE], Fr.ZERO, Fr.ONE);

    beforeEach(async () => {
      telemetry = new InMemoryMetrics();
      const binDirectory = path.resolve('../../labs-aztec-toolchain/bin');
      const bbBinaryPath = path.resolve(process.env.BB_BINARY_PATH || path.join(binDirectory, 'bb-avm'));
      const bbBoostedBinaryPath = path.join(workingDirectory, 'boosted-bb');
      await fs.symlink(bbBinaryPath, bbBoostedBinaryPath);
      config = {
        ...makeProverConfig(process.env.NOIR_EXECUTE_BINARY_PATH || path.join(binDirectory, 'noir-execute')),
        bbBinaryPath,
        bbBoostedBinaryPath,
      };
    });

    afterEach(async () => {
      await telemetry.stop();
    });

    it('returns a valid stable proof after rejecting an invalid boosted proof', async () => {
      const create = BBJsInstance.create.bind(BBJsInstance);
      jest.spyOn(BBJsInstance, 'create').mockImplementation(async (binaryPath, ...options) => {
        const instance = await create(binaryPath, ...options);
        if (binaryPath === config.bbBoostedBinaryPath) {
          const generate = instance.generateProof.bind(instance);
          jest.spyOn(instance, 'generateProof').mockImplementation(async (...args) => {
            const result = await generate(...args);
            const i = Math.floor(result.proofFields.length / 2);
            result.proofFields[i] = Fr.fromBuffer(Buffer.from(result.proofFields[i])).add(Fr.ONE).toBuffer();
            return result;
          });
        }
        return instance;
      });

      const prover = await BBNativeRollupProver.new(config, telemetry);
      const { proof } = await prover.getInboxParityProof(inputs);
      await expect(prover.verifyProof('InboxParity4Artifact', proof.binaryProof)).resolves.toBeUndefined();
      expect((await telemetry.collect())[Metrics.CIRCUIT_PROVING_FALLBACK_COUNT.name]).toEqual([
        { value: 1, attributes: { [Attributes.PROTOCOL_CIRCUIT_NAME]: 'inbox-parity-4' } },
      ]);
    });

    it('propagates a retryable stable verifier startup failure without proving again', async () => {
      const startupError = new ProvingError('Failed to start bb process', undefined, true);
      const create = BBJsInstance.create.bind(BBJsInstance);
      jest.spyOn(BBJsInstance, 'create').mockImplementation((binaryPath, ...options) => {
        return binaryPath === config.bbBinaryPath ? Promise.reject(startupError) : create(binaryPath, ...options);
      });

      const prover = await BBNativeRollupProver.new(config, telemetry);
      await expect(prover.getInboxParityProof(inputs)).rejects.toMatchObject({
        retry: true,
        cause: startupError,
        message: expect.stringMatching(/^Failed to verify proof\b/),
      });
      expect((await telemetry.collect())[Metrics.CIRCUIT_PROVING_FALLBACK_COUNT.name]).toBeUndefined();
    });

    it('reuses a single pooled boosted bb process across concurrent proofs when GPU mode is enabled', async () => {
      const create = BBJsInstance.create.bind(BBJsInstance);
      let boostedCreations = 0;
      jest.spyOn(BBJsInstance, 'create').mockImplementation((binaryPath, ...options) => {
        if (binaryPath === config.bbBoostedBinaryPath) {
          boostedCreations++;
        }
        return create(binaryPath, ...options);
      });

      const prover = await BBNativeRollupProver.new({ ...config, bbUseGpu: true }, telemetry);
      try {
        const [first, second] = await Promise.all([
          prover.getInboxParityProof(inputs),
          prover.getInboxParityProof(inputs),
        ]);
        await expect(prover.verifyProof('InboxParity4Artifact', first.proof.binaryProof)).resolves.toBeUndefined();
        await expect(prover.verifyProof('InboxParity4Artifact', second.proof.binaryProof)).resolves.toBeUndefined();
        expect(boostedCreations).toBe(1);
        expect((await telemetry.collect())[Metrics.CIRCUIT_PROVING_FALLBACK_COUNT.name]).toBeUndefined();
      } finally {
        await prover.stop();
      }
    });
  });

  const parityReturn = {
    /* eslint-disable camelcase */
    start_rolling_hash: '0x00',
    end_rolling_hash: '0x00',
    end_sponge: {
      sponge: {
        cache: ['0x00', '0x00', '0x00'],
        state: ['0x00', '0x00', '0x00', '0x00'],
        cache_size: '0x00',
        squeeze_mode: false,
      },
      num_absorbed: '0x00',
    },
    prover_id: '0x00',
    /* eslint-enable camelcase */
  };

  /** The `noir-execute` script line that reports the inbox parity circuit as solved, without writing its witness. */
  const writeParityReturn = `echo '${JSON.stringify({ return: parityReturn })}' > "$5"`;

  it('retries a witness generation process killed by a signal', async () => {
    const err = await proveWith(await makeProver('kill -9 $$'));
    expect(err).toBeInstanceOf(ProvingError);
    expect(err).toMatchObject({ retry: true });
  });

  it('does not retry a circuit that fails to solve', async () => {
    const err = await proveWith(
      await makeProver(`echo "Failed to solve program: 'Cannot satisfy constraint'" >&2\nexit 1`),
    );
    expect(err).toBeInstanceOf(ProvingError);
    expect(err).toMatchObject({ retry: false, message: expect.stringContaining('Cannot satisfy constraint') });
  });

  it('retries a failure to read the generated witness', async () => {
    const prover = await makeProver(`${writeParityReturn}\ntouch "$8/\${10}.gz"`);
    const readFile = fs.readFile.bind(fs);
    jest.spyOn(fs, 'readFile').mockImplementation((file, options) => {
      if (typeof file === 'string' && file.endsWith('partial-witness.gz')) {
        return Promise.reject(
          Object.assign(new Error('EMFILE: too many open files, open'), { code: 'EMFILE', syscall: 'open' }),
        );
      }
      return readFile(file, options);
    });

    const err = await proveWith(prover);
    expect(err).toBeInstanceOf(ProvingError);
    expect(err).toMatchObject({ retry: true, message: expect.stringContaining('EMFILE') });
  });

  it.each([
    ['empty', 'touch "$8/${10}.gz"', 'unexpected end of file'],
    ['not gzipped', 'echo "not gzipped" > "$8/${10}.gz"', 'incorrect header check'],
  ])('does not retry a generated witness that is %s', async (_kind, writeWitness, reason) => {
    const err = await proveWith(await makeProver(`${writeParityReturn}\n${writeWitness}`));
    expect(err).toBeInstanceOf(ProvingError);
    expect(err).toMatchObject({ retry: false, message: expect.stringContaining(reason) });
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects invalid bbProverThreads=%s', bbProverThreads => {
    const config = { ...makeProverConfig('/unused'), bbProverThreads };
    expect(() => new BBNativeRollupProver(config, getTelemetryClient())).toThrow(/bbProverThreads/);
  });

  it('forwards bbProverThreads to bb.js instances and destroys factories on stop()', async () => {
    const createSpy = jest.spyOn(BBJsInstance, 'create').mockRejectedValue(new ProvingError('stop', undefined, false));
    const destroySpy = jest.spyOn(BBJsFactory.prototype, 'destroy');

    const config: BBProverConfig = {
      ...makeProverConfig('/unused'),
      bbBoostedBinaryPath: path.join(workingDirectory, 'boosted-bb'),
      bbProverThreads: 4,
    };
    const prover = new BBNativeRollupProver(config, getTelemetryClient());

    await expect(prover.verifyProof('InboxParity4Artifact', Proof.empty())).rejects.toThrow();
    expect(createSpy).toHaveBeenCalledWith(config.bbBinaryPath, expect.any(Function), 4, false);

    await prover.stop();
    expect(destroySpy).toHaveBeenCalledTimes(2);
  });
});

describe('getDecompressedBytecode', () => {
  function gzipBase64(content: string): string {
    return gzipSync(Buffer.from(content, 'utf8')).toString('base64');
  }

  it('caches decompressed bytecode across sequential and concurrent calls', async () => {
    const cache = new LruMap<string, Promise<Uint8Array>>(8);
    const encoded = gzipBase64('circuit-bytecode-payload');
    let calls = 0;
    const decompress = (buf: Buffer) => {
      calls++;
      return Promise.resolve(new Uint8Array(buf));
    };

    const [a, b] = await Promise.all([
      getDecompressedBytecode(encoded, cache, decompress),
      getDecompressedBytecode(encoded, cache, decompress),
    ]);
    const c = await getDecompressedBytecode(encoded, cache, decompress);

    expect(calls).toBe(1);
    expect(a).toEqual(b);
    expect(c).toEqual(a);
  });

  it('distinguishes different bytecodes of identical length by content digest', async () => {
    const cache = new LruMap<string, Promise<Uint8Array>>(8);
    const a = gzipBase64('payload-AAAA');
    const b = gzipBase64('payload-BBBB');
    expect(a.length).toBe(b.length);

    const decodedA = await getDecompressedBytecode(a, cache);
    const decodedB = await getDecompressedBytecode(b, cache);

    expect(Buffer.from(decodedA).toString('utf8')).toBe('payload-AAAA');
    expect(Buffer.from(decodedB).toString('utf8')).toBe('payload-BBBB');
    expect(cache.size).toBe(2);
  });

  it('evicts the least recently used entry when exceeding the cache cap', async () => {
    const cache = new LruMap<string, Promise<Uint8Array>>(2);
    let calls = 0;
    const decompress = (buf: Buffer) => {
      calls++;
      return Promise.resolve(new Uint8Array(buf));
    };

    const a = Buffer.from('aaa').toString('base64');
    const b = Buffer.from('bbb').toString('base64');
    const c = Buffer.from('ccc').toString('base64');

    await getDecompressedBytecode(a, cache, decompress);
    await getDecompressedBytecode(b, cache, decompress);
    // Refresh recency of `a`, making `b` the least recently used entry.
    await getDecompressedBytecode(a, cache, decompress);
    await getDecompressedBytecode(c, cache, decompress);
    expect(calls).toBe(3);

    // `a` is still cached; `b` was evicted and must be decompressed again.
    await getDecompressedBytecode(a, cache, decompress);
    expect(calls).toBe(3);
    await getDecompressedBytecode(b, cache, decompress);
    expect(calls).toBe(4);
  });

  it('evicts rejected decompressions without deleting a newer entry for the same key', async () => {
    const cache = new LruMap<string, Promise<Uint8Array>>(1);
    const keyA = Buffer.from('key-a').toString('base64');
    const keyB = Buffer.from('key-b').toString('base64');

    // First attempt fails and is evicted so a retry succeeds.
    await expect(getDecompressedBytecode(keyA, cache, () => Promise.reject(new Error('corrupt')))).rejects.toThrow(
      'corrupt',
    );
    expect(cache.size).toBe(0);

    // Stale rejection after eviction and re-insertion must not delete the newer entry.
    const stale = promiseWithResolvers<Uint8Array>();
    const stalePromise = getDecompressedBytecode(keyA, cache, () => stale.promise);
    // Evict keyA with keyB (capacity 1), then re-insert a fresh promise for keyA.
    await getDecompressedBytecode(keyB, cache, buf => Promise.resolve(new Uint8Array(buf)));
    const freshBytes = new Uint8Array([1, 2, 3]);
    const freshPromise = getDecompressedBytecode(keyA, cache, () => Promise.resolve(freshBytes));
    await expect(freshPromise).resolves.toEqual(freshBytes);

    stale.reject(new Error('late failure'));
    await expect(stalePromise).rejects.toThrow('late failure');

    // The newer entry must remain cached.
    let reDecompressed = false;
    const result = await getDecompressedBytecode(keyA, cache, () => {
      reDecompressed = true;
      return Promise.resolve(new Uint8Array([9]));
    });
    expect(reDecompressed).toBe(false);
    expect(result).toEqual(freshBytes);
  });
});
