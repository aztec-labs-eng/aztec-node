import { Barretenberg } from '@aztec-foundation/bb.js';

import { CHONK_PROOF_LENGTH } from '@aztec-labs/constants';
import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { sleep } from '@aztec-labs/foundation/sleep';
import type { CircuitSimulator } from '@aztec-labs/simulator/client';
import type { PrivateExecutionStep } from '@aztec-labs/stdlib/kernel';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { mock } from 'jest-mock-extended';
import { gzipSync } from 'node:zlib';

import { BBBundlePrivateKernelProver } from './bundle.js';

const HIDING_KERNEL_KIND = 2;

/**
 * Stands in for a bb process proving Chonk. Like bb, it holds a single session that `chonkStart` resets, so proofs that
 * interleave on it come out wrong. A proof's only public input is the first byte of the last bytecode loaded.
 */
class FakeChonkBb extends Barretenberg {
  public destroyed = false;
  public readonly proveRequested = promiseWithResolvers<void>();
  private loaded: number | undefined;

  /** @param proving - Settles when bb is done proving; a rejection fails the proof. */
  constructor(private readonly proving: Promise<void> = Promise.resolve()) {
    super(mock(), {});
  }

  public override chonkStart() {
    this.loaded = undefined;
    return this.respond({});
  }

  public override chonkLoad({ circuit }: { circuit: { bytecode: Uint8Array } }) {
    this.loaded = circuit.bytecode[0];
    return this.respond({});
  }

  public override chonkAccumulate() {
    return this.respond({});
  }

  public override async chonkProve() {
    this.proveRequested.resolve();
    await this.proving;
    const fields = [new Fr(this.loaded!), ...times(CHONK_PROOF_LENGTH, () => Fr.ZERO)].map(f => f.toBuffer());
    return this.respond({
      proof: { hidingOinkProof: fields, mergeProof: [], eccvmProof: [], ipaProof: [], jointProof: [] },
    });
  }

  public override chonkVerify() {
    return this.respond({ valid: true });
  }

  public override chonkCompressProof() {
    return this.respond({ compressedProof: new Uint8Array(32) });
  }

  public override destroy() {
    this.destroyed = true;
    return Promise.resolve();
  }

  private respond<T>(response: T): Promise<T> {
    return this.destroyed ? Promise.reject(new Error('bb was destroyed')) : Promise.resolve(response);
  }
}

function makeSteps(id: number): PrivateExecutionStep[] {
  return [
    {
      functionName: `circuit_${id}`,
      bytecode: gzipSync(Buffer.from([id])),
      witness: new Map([[0, Fr.ONE.toString()]]),
      vk: Buffer.from([1]),
      kind: HIDING_KERNEL_KIND,
      timings: { witgen: 0 },
    },
  ];
}

describe('BBPrivateKernelProver', () => {
  let prover: BBBundlePrivateKernelProver;
  /** The bb processes the prover gets, in order; asking for more than these fails. */
  let available: FakeChonkBb[];

  const prove = async (id: number) => (await prover.createChonkProof(makeSteps(id))).getPublicInputs();

  beforeEach(() => {
    available = [];
    jest.spyOn(Barretenberg, 'new').mockImplementation(() => {
      const bb = available.shift();
      return bb ? Promise.resolve(bb) : Promise.reject(new Error('No bb available'));
    });
    prover = new BBBundlePrivateKernelProver(mock<CircuitSimulator>());
  });

  afterEach(async () => {
    await prover.stop();
    jest.restoreAllMocks();
  });

  it('keeps concurrent proofs from interleaving on its bb', async () => {
    const proving = promiseWithResolvers<void>();
    const bb = new FakeChonkBb(proving.promise);
    available = [bb];

    const first = prove(1);
    await bb.proveRequested.promise;
    const second = prove(2);
    // Nothing signals that the second proof is waiting, so give it time to start if it is going to.
    await sleep(50);
    proving.resolve();

    await expect(Promise.all([first, second])).resolves.toEqual([[new Fr(1)], [new Fr(2)]]);
  });

  it('serves a queued proof from a fresh bb after a failed one', async () => {
    const proving = promiseWithResolvers<void>();
    const failing = new FakeChonkBb(proving.promise);
    available = [failing, new FakeChonkBb()];

    const failed = expect(prove(1)).rejects.toThrow('bb died');
    await failing.proveRequested.promise;
    const queued = prove(2);
    try {
      // Each proof decompresses its inputs before it joins the queue.
      await retryFastUntil(() => prover['chonkQueue'].length() > 0, 'second proof to queue');
    } finally {
      proving.reject(new Error('bb died'));
    }

    await failed;
    await expect(queued).resolves.toEqual([new Fr(2)]);
    expect(failing.destroyed).toBe(true);
  });

  it('keeps its bb when the inputs of a proof are malformed', async () => {
    available = [new FakeChonkBb()];
    await prove(1);

    const [step] = makeSteps(2);
    await expect(prover.createChonkProof([{ ...step, bytecode: Buffer.from('not gzip') }])).rejects.toThrow();

    await expect(prove(3)).resolves.toEqual([new Fr(3)]);
  });

  it('finishes the proof in flight before releasing its bb on stop', async () => {
    const proving = promiseWithResolvers<void>();
    const bb = new FakeChonkBb(proving.promise);
    available = [bb];

    const proof = prove(1);
    await bb.proveRequested.promise;
    const stopped = prover.stop();
    proving.resolve();

    await expect(proof).resolves.toEqual([new Fr(1)]);
    await stopped;
    expect(bb.destroyed).toBe(true);
    await expect(prove(2)).rejects.toThrow();
  });
});
