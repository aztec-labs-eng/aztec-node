import { BackendType, BarretenbergSync } from '@aztec-foundation/bb.js';

import {
  MAX_APPS_PER_KERNEL,
  MAX_KEY_VALIDATION_REQUESTS_PER_TX,
  MAX_NOTE_HASH_READ_REQUESTS_PER_TX,
  MAX_TX_LIFETIME,
  MEGA_APP_VK_LENGTH_IN_FIELDS,
  VK_TREE_HEIGHT,
} from '@aztec-labs/constants';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { createLogger } from '@aztec-labs/foundation/log';
import { MembershipWitness } from '@aztec-labs/foundation/trees';
import { FunctionSelector } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { ChonkStepSink, PrivateKernelProver } from '@aztec-labs/stdlib/interfaces/client';
import {
  PrivateCircuitPublicInputs,
  type PrivateExecutionStep,
  PrivateKernelTailCircuitPublicInputs,
} from '@aztec-labs/stdlib/kernel';
import { PublicKeys } from '@aztec-labs/stdlib/keys';
import { ChonkProof } from '@aztec-labs/stdlib/proofs';
import { makeTxRequest } from '@aztec-labs/stdlib/testing';
import { PrivateCallExecutionResult, PrivateExecutionResult, type TxRequest } from '@aztec-labs/stdlib/tx';
import { VerificationKeyData } from '@aztec-labs/stdlib/vks';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import { mock } from 'jest-mock-extended';
import times from 'lodash.times';

import type {
  ExpirationAndPaddingRequest,
  ResolveExpirationAndPadding,
} from '../hooks/resolve_expiration_and_padding.js';
import {
  PrivateCircuitPublicInputsBuilder,
  PrivateKernelCircuitPublicInputsBuilder,
  makeKernelOutput,
} from './hints/test_utils.js';
import { PrivateKernelExecutionProver } from './private_kernel_execution_prover.js';
import type { PrivateKernelInputsProvider } from './private_kernel_inputs_provider.js';

const logger = createLogger('private_kernel_execution_prover');

describe('Private Kernel Sequencer', () => {
  let txRequest: TxRequest;
  let inputsProvider: ReturnType<typeof mock<PrivateKernelInputsProvider>>;
  let proofCreator: ReturnType<typeof mock<PrivateKernelProver>>;
  let prover: PrivateKernelExecutionProver;
  let dependencies: { [name: string]: string[] } = {};

  const contractAddress = AztecAddress.fromBigIntUnsafe(987654n);
  const blockTimestamp = 12345n;
  const expirationTimestamp = blockTimestamp + BigInt(MAX_TX_LIFETIME);

  beforeAll(async () => {
    await BarretenbergSync.initSingleton({ backend: BackendType.NativeSharedMemory, logger: logger.debug });
  });

  // Sanity-pin: the multi-app dispatch assertions below assume MAX_APPS_PER_KERNEL is 5. If the
  // protocol constant changes, the per-test expected step shapes (especially the 14-app deep tree
  // case) need to be reworked.
  if (MAX_APPS_PER_KERNEL !== 5) {
    throw new Error(
      `This test suite assumes MAX_APPS_PER_KERNEL === 5, got ${MAX_APPS_PER_KERNEL}. Update the expected dispatch shapes.`,
    );
  }

  const createExecutionResult = (fnName: string): PrivateExecutionResult => {
    return new PrivateExecutionResult(createCallExecutionResult(fnName), Fr.zero(), []);
  };

  const createCallExecutionResult = (
    fnName: string,
    {
      publicInputs,
      childPublicInputs = [],
      address = contractAddress,
      nestedResults,
    }: {
      publicInputs?: PrivateCircuitPublicInputs;
      childPublicInputs?: PrivateCircuitPublicInputs[];
      address?: AztecAddress;
      nestedResults?: PrivateCallExecutionResult[];
    } = {},
  ): PrivateCallExecutionResult => {
    if (!publicInputs) {
      publicInputs = PrivateCircuitPublicInputs.empty();
    }
    publicInputs.callContext.functionSelector = new FunctionSelector(fnName.charCodeAt(0));
    publicInputs.callContext.contractAddress = address;

    return new PrivateCallExecutionResult(
      Buffer.alloc(0),
      Buffer.alloc(MEGA_APP_VK_LENGTH_IN_FIELDS * Fr.SIZE_IN_BYTES),
      new Map(),
      publicInputs,
      [],
      new Map(),
      [],
      [],
      [],
      nestedResults ??
        (dependencies[fnName] || []).map((name, i) =>
          createCallExecutionResult(name, { publicInputs: childPublicInputs[i] }),
        ),
      [],
    );
  };

  /** Creates a mock kernel output. Optionally accepts a callback to configure the builder before building. */
  const simulateProofOutput = (configure?: (builder: PrivateKernelCircuitPublicInputsBuilder) => void) => {
    const builder = new PrivateKernelCircuitPublicInputsBuilder(contractAddress);
    // Every tx has at least one nullifier (the first nullifier), which needs siloing in the final reset.
    builder.addNullifier();
    configure?.(builder);

    const publicInputs = builder.build();
    publicInputs.constants.anchorBlockHeader.globalVariables.timestamp = blockTimestamp;
    publicInputs.expirationTimestamp = expirationTimestamp;

    return makeKernelOutput(publicInputs);
  };

  /** Creates a mock kernel output for the final iteration. Returns empty result as we don't care about it in the tests */
  const simulateProofOutputFinal = () => ({
    publicInputs: PrivateKernelTailCircuitPublicInputs.empty(),
    outputWitness: new Map(),
    verificationKey: VerificationKeyData.empty(),
    bytecode: Buffer.from([]),
  });

  const prove = (executionResult: PrivateExecutionResult) => prover.proveWithKernels(txRequest, executionResult);

  /**
   * Creates a tx whose key validation requests overflow after the first kernel iteration, so an inner reset runs before
   * the next one.
   */
  const createInnerResetExecutionResult = () => {
    // Inner-reset fires between kernel iterations. Use 6 apps so the planner fills init_5 with
    // {a, b, c, d, e} and leaves f for a second iteration where the overflow check trips.
    proofCreator.simulateInit5.mockResolvedValue(
      simulateProofOutput(b => times(MAX_KEY_VALIDATION_REQUESTS_PER_TX, () => b.addKeyValidationRequest())),
    );

    // Leftover app f adds 1 key validation request → total exceeds MAX → inner reset needed.
    const fBuilder = new PrivateCircuitPublicInputsBuilder(contractAddress);
    fBuilder.addKeyValidationRequest();
    const fPublicInputs = fBuilder.build();

    // a { b c d e f } — DFS order a, b, c, d, e, f. First batch absorbs {a, b, c, d, e}; f is left
    // for the second iteration.
    dependencies = { a: ['b', 'c', 'd', 'e', 'f'] };

    // Distinct empty PIs for b..e so the createCallExecutionResult helper doesn't mutate a
    // shared callContext across siblings.
    const entryExecResult = createCallExecutionResult('a', {
      childPublicInputs: [
        PrivateCircuitPublicInputs.empty(),
        PrivateCircuitPublicInputs.empty(),
        PrivateCircuitPublicInputs.empty(),
        PrivateCircuitPublicInputs.empty(),
        fPublicInputs,
      ],
    });

    return new PrivateExecutionResult(entryExecResult, Fr.zero(), []);
  };

  beforeEach(async () => {
    txRequest = makeTxRequest();

    inputsProvider = mock<PrivateKernelInputsProvider>();
    inputsProvider.getVkMembershipWitness.mockResolvedValue(MembershipWitness.random(VK_TREE_HEIGHT));
    inputsProvider.getMasterSecretKey.mockResolvedValue(Fr.random() as any);

    inputsProvider.getContractAddressPreimage.mockResolvedValue({
      version: 2 as const,
      salt: Fr.random(),
      deployer: await AztecAddress.random(),
      currentContractClassId: Fr.random(),
      originalContractClassId: Fr.random(),
      initializationHash: Fr.random(),
      immutablesHash: Fr.random(),
      publicKeys: await PublicKeys.random(),
      address: await AztecAddress.random(),
      saltedInitializationHash: Fr.random(),
    });
    inputsProvider.getContractClassIdPreimage.mockResolvedValue({
      artifactHash: Fr.random(),
      publicBytecodeCommitment: Fr.random(),
      privateFunctionsRoot: Fr.random(),
    });

    inputsProvider.getDebugFunctionName.mockImplementation((_, selector) =>
      Promise.resolve(String.fromCharCode(selector.value)),
    );

    proofCreator = mock<PrivateKernelProver>();
    proofCreator.simulateInit.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateInit2.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateInit3.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateInit4.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateInit5.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateInner.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateInner2.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateInner3.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateInner4.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateInner5.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateReset.mockResolvedValue(simulateProofOutput());
    proofCreator.simulateResetTail.mockResolvedValue(simulateProofOutputFinal());

    prover = new PrivateKernelExecutionProver(inputsProvider, proofCreator, { fakeProofs: true });
  });

  it('dispatches the right init_K / inner_K variant at MAX_APPS_PER_KERNEL', async () => {
    {
      // Single app: only one app can be batched, so dispatch is plain init.
      dependencies = { a: [] };
      const executionResult = createExecutionResult('a');
      await prove(executionResult);

      expect(proofCreator.simulateInit).toHaveBeenCalledTimes(1);
      expect(proofCreator.simulateInit2).not.toHaveBeenCalled();
      expect(proofCreator.simulateInit3).not.toHaveBeenCalled();
      expect(proofCreator.simulateInit4).not.toHaveBeenCalled();
      expect(proofCreator.simulateInit5).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner2).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner3).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner4).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner5).not.toHaveBeenCalled();
      proofCreator.simulateInit.mockClear();
    }

    {
      // a {
      //   b {
      //     c {}
      //   }
      //   d {}
      // }
      // DFS order: a, b, c, d (4 apps). At N=5 all four apps fit in the first batch, so dispatch
      // is a single init_4 with no inner.
      dependencies = {
        a: ['b', 'd'],
        b: ['c'],
      };
      const executionResult = createExecutionResult('a');
      await prove(executionResult);

      expect(proofCreator.simulateInit).not.toHaveBeenCalled();
      expect(proofCreator.simulateInit4).toHaveBeenCalledTimes(1);
      expect(proofCreator.simulateInner).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner2).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner3).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner4).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner5).not.toHaveBeenCalled();
      proofCreator.simulateInit4.mockClear();
    }

    {
      // a {
      //   b {
      //     d {
      //       h {}
      //     }
      //   }
      //   c {
      //     e {}
      //     f {
      //       i {}
      //       j {
      //         l {
      //           n {}
      //         }
      //         m {}
      //       }
      //       k {}
      //     }
      //     g {}
      //   }
      // DFS order: a, b, d, h, c, e, f, i, j, l, n, m, k, g (14 apps). At N=5 the planner
      // greedily takes 5 per iteration with no overflow under the mock kernel state, giving
      // batches [a,b,d,h,c], [e,f,i,j,l], [n,m,k,g] → init_5 + inner_5 + inner_4.
      dependencies = {
        a: ['b', 'c'],
        b: ['d'],
        d: ['h'],
        c: ['e', 'f', 'g'],
        f: ['i', 'j', 'k'],
        j: ['l', 'm'],
        l: ['n'],
      };
      const executionResult = createExecutionResult('a');
      await prove(executionResult);

      expect(proofCreator.simulateInit).not.toHaveBeenCalled();
      expect(proofCreator.simulateInit5).toHaveBeenCalledTimes(1);
      expect(proofCreator.simulateInner).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner2).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner3).not.toHaveBeenCalled();
      expect(proofCreator.simulateInner4).toHaveBeenCalledTimes(1);
      expect(proofCreator.simulateInner5).toHaveBeenCalledTimes(1);
    }
  });

  it('executes init and terminal reset+tail for a single function', async () => {
    dependencies = { a: [] };
    const executionResult = createExecutionResult('a');
    const result = await prove(executionResult);

    const stepNames = result.executionSteps.map(s => s.functionName);
    expect(stepNames).toEqual(['a', 'private_kernel_init', 'private_kernel_reset_tail']);

    expect(proofCreator.simulateInit).toHaveBeenCalledTimes(1);
    expect(proofCreator.simulateInner).not.toHaveBeenCalled();
    expect(proofCreator.simulateReset).not.toHaveBeenCalled();
    expect(proofCreator.simulateResetTail).toHaveBeenCalledTimes(1);
  });

  it('executes init_4 and terminal reset+tail for nested functions', async () => {
    // a {
    //   b {
    //     c {}
    //   }
    //   d {}
    // }
    // DFS order a, b, c, d. At MAX_APPS_PER_KERNEL=5 all four apps fit in the first batch, so the
    // dispatch is a single init_4 with no inner iteration.
    dependencies = { a: ['b', 'd'], b: ['c'] };

    const executionResult = createExecutionResult('a');
    const result = await prove(executionResult);

    const stepNames = result.executionSteps.map(s => s.functionName);
    expect(stepNames).toEqual(['a', 'b', 'c', 'd', 'private_kernel_init_4', 'private_kernel_reset_tail']);
  });

  it('runs inner reset before next iteration when key validation requests overflow', async () => {
    const result = await prove(createInnerResetExecutionResult());

    const stepNames = result.executionSteps.map(s => s.functionName);
    expect(stepNames).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
      'private_kernel_init_5',
      // Inner reset to clear key validation requests before processing f.
      'private_kernel_reset',
      'f',
      'private_kernel_inner',
      // Terminal reset+tail performs siloing.
      'private_kernel_reset_tail',
    ]);

    expect(proofCreator.simulateInit5).toHaveBeenCalledTimes(1);
    expect(proofCreator.simulateInner).toHaveBeenCalledTimes(1);
    expect(proofCreator.simulateReset).toHaveBeenCalledTimes(1);
    expect(proofCreator.simulateResetTail).toHaveBeenCalledTimes(1);
  });

  it('rounds the expiration timestamp down before passing it to the tail circuit', async () => {
    // Raw offset 7265s (1h + 1805s) should round down to the 1-hour bucket.
    const rawOffset = 7265n;
    const expectedRoundedOffset = 7200n;

    const customOutput = simulateProofOutput();
    customOutput.publicInputs.expirationTimestamp = blockTimestamp + rawOffset;
    proofCreator.simulateInit.mockResolvedValue(customOutput);
    proofCreator.simulateReset.mockResolvedValue(customOutput);

    dependencies = { a: [] };
    const executionResult = createExecutionResult('a');
    await prove(executionResult);

    expect(proofCreator.simulateResetTail).toHaveBeenCalledTimes(1);
    const tailInputs = proofCreator.simulateResetTail.mock.calls[0][0];
    expect(tailInputs.expirationTimestampUpperBound).toBe(blockTimestamp + expectedRoundedOffset);
  });

  it('passes a lower expiry returned by the resolveExpirationAndPadding hook to the tail circuit', async () => {
    const HOOK_EXPIRATION_TIMESTAMP = expirationTimestamp - 1000n;
    const requests: ExpirationAndPaddingRequest[] = [];
    const hook: ResolveExpirationAndPadding = request => {
      requests.push(request);
      return Promise.resolve({ expirationTimestamp: HOOK_EXPIRATION_TIMESTAMP, sideEffects: request.minSideEffects });
    };
    prover = new PrivateKernelExecutionProver(inputsProvider, proofCreator, {
      fakeProofs: true,
      resolveExpirationAndPadding: hook,
    });

    dependencies = { a: [] };
    await prove(createExecutionResult('a'));

    // The hook sees the expiry the kernels computed, unrounded.
    expect(requests.map(request => request.maxExpirationTimestamp)).toEqual([expirationTimestamp]);
    const tailInputs = proofCreator.simulateResetTail.mock.calls[0][0];
    expect(tailInputs.expirationTimestampUpperBound).toBe(HOOK_EXPIRATION_TIMESTAMP);
  });

  it('pads the side effects up to the counts the resolveExpirationAndPadding hook returns', async () => {
    const REAL_NOTE_HASHES = 1;
    // The kernel output always has the tx's first nullifier.
    const REAL_NULLIFIERS = 1;
    const REAL_PRIVATE_LOGS = 1;
    const TARGET_NOTE_HASHES = 4;
    const TARGET_NULLIFIERS = 2;
    const TARGET_PRIVATE_LOGS = 3;
    proofCreator.simulateInit.mockResolvedValue(
      simulateProofOutput(b => {
        times(REAL_NOTE_HASHES, () => b.addNoteHash());
        times(REAL_PRIVATE_LOGS, () => b.addPrivateLog());
      }),
    );

    const requests: ExpirationAndPaddingRequest[] = [];
    const hook: ResolveExpirationAndPadding = request => {
      requests.push(request);
      return Promise.resolve({
        expirationTimestamp: request.maxExpirationTimestamp,
        sideEffects: {
          isPrivateOnlyTx: true,
          noteHashes: TARGET_NOTE_HASHES,
          nullifiers: TARGET_NULLIFIERS,
          privateLogs: TARGET_PRIVATE_LOGS,
        },
      });
    };
    prover = new PrivateKernelExecutionProver(inputsProvider, proofCreator, {
      fakeProofs: true,
      resolveExpirationAndPadding: hook,
    });

    dependencies = { a: [] };
    await prove(createExecutionResult('a'));

    // The hook sees the side effects before padding.
    expect(requests.map(request => request.minSideEffects)).toEqual([
      {
        isPrivateOnlyTx: true,
        noteHashes: REAL_NOTE_HASHES,
        nullifiers: REAL_NULLIFIERS,
        privateLogs: REAL_PRIVATE_LOGS,
      },
    ]);
    const { noteHashes, nullifiers, privateLogs } = proofCreator.simulateResetTail.mock.calls[0][0].paddedSideEffects;
    expect(noteHashes.filter(noteHash => !noteHash.isZero())).toHaveLength(TARGET_NOTE_HASHES - REAL_NOTE_HASHES);
    expect(nullifiers.filter(nullifier => !nullifier.isZero())).toHaveLength(TARGET_NULLIFIERS - REAL_NULLIFIERS);
    expect(privateLogs.filter(log => !log.isEmpty())).toHaveLength(TARGET_PRIVATE_LOGS - REAL_PRIVATE_LOGS);
  });

  it('runs two consecutive inner resets when first reset output still overflows', async () => {
    // Same 6-app shape as the previous test. Set up init_5 to emit BOTH MAX note hash read
    // requests AND MAX key validation requests so the second iteration trips two distinct
    // overflow predicates back-to-back.
    proofCreator.simulateInit5.mockResolvedValue(
      simulateProofOutput(b => {
        times(MAX_NOTE_HASH_READ_REQUESTS_PER_TX, i => {
          b.addNoteHash({ value: new Fr(i + 1) });
          b.addPendingNoteHashReadRequest({ value: new Fr(i + 1) });
        });
        times(MAX_KEY_VALIDATION_REQUESTS_PER_TX, () => b.addKeyValidationRequest());
      }),
    );

    // First inner reset clears the note hash read requests, but still returns MAX key validation requests → second inner reset needed.
    proofCreator.simulateReset.mockResolvedValueOnce(
      simulateProofOutput(b => times(MAX_KEY_VALIDATION_REQUESTS_PER_TX, () => b.addKeyValidationRequest())),
    );

    // Leftover app f adds 1 note hash read request and 1 key validation request → both
    // dimensions overflow → two inner resets triggered.
    const fBuilder = new PrivateCircuitPublicInputsBuilder(contractAddress);
    fBuilder.addPendingNoteHashReadRequest();
    fBuilder.addKeyValidationRequest();
    const fPublicInputs = fBuilder.build();

    // a { b c d e f } — DFS order a, b, c, d, e, f. First batch absorbs {a, b, c, d, e} into init_5;
    // f is left for the second iteration where the dual-overflow forces two resets.
    dependencies = { a: ['b', 'c', 'd', 'e', 'f'] };
    const entryExecResult = createCallExecutionResult('a', {
      childPublicInputs: [
        PrivateCircuitPublicInputs.empty(),
        PrivateCircuitPublicInputs.empty(),
        PrivateCircuitPublicInputs.empty(),
        PrivateCircuitPublicInputs.empty(),
        fPublicInputs,
      ],
    });

    const executionResult = new PrivateExecutionResult(entryExecResult, Fr.zero(), []);
    const result = await prove(executionResult);

    const stepNames = result.executionSteps.map(s => s.functionName);
    expect(stepNames).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
      'private_kernel_init_5',
      // Two consecutive inner resets to clear note hash read requests and key validation requests before processing f.
      'private_kernel_reset',
      'private_kernel_reset',
      'f',
      'private_kernel_inner',
      // Terminal reset+tail performs siloing.
      'private_kernel_reset_tail',
    ]);

    expect(proofCreator.simulateInit5).toHaveBeenCalledTimes(1);
    expect(proofCreator.simulateInner).toHaveBeenCalledTimes(1);
    expect(proofCreator.simulateReset).toHaveBeenCalledTimes(2);
    expect(proofCreator.simulateResetTail).toHaveBeenCalledTimes(1);
  });

  it('fetches updated class id hints once per unique contract address', async () => {
    const contractAddressB = AztecAddress.fromBigIntUnsafe(111111n);

    // a { b {} c {} }
    // a and c use contractAddress, b uses contractAddressB → 2 unique contracts, 3 executions.
    dependencies = {};
    const bExec = createCallExecutionResult('b', { address: contractAddressB });
    const cExec = createCallExecutionResult('c');
    const aExec = createCallExecutionResult('a', { nestedResults: [bExec, cExec] });

    const executionResult = new PrivateExecutionResult(aExec, Fr.zero(), []);
    await prove(executionResult);

    expect(inputsProvider.getUpdatedClassIdHints).toHaveBeenCalledTimes(2);
    expect(inputsProvider.getUpdatedClassIdHints).toHaveBeenCalledWith(contractAddress);
    expect(inputsProvider.getUpdatedClassIdHints).toHaveBeenCalledWith(contractAddressB);
  });

  describe('when proving', () => {
    /** What happened, in order: each kernel's witness generation, each step the sink took, and the proof. */
    let events: string[];
    /** The steps the sink took. */
    let streamed: PrivateExecutionStep[];
    let startChonkProof: jest.Mock<() => ChonkStepSink | undefined>;

    /** Makes a kernel record its witness generation, then answer as its simulation does. */
    const witgen =
      <I, O>(name: string, simulate: (inputs: I) => Promise<O>) =>
      (inputs: I) => {
        events.push(`witgen ${name}`);
        return simulate(inputs);
      };

    beforeEach(() => {
      events = [];
      streamed = [];
      proofCreator.generateInitOutput.mockImplementation(witgen('init', proofCreator.simulateInit));
      proofCreator.generateInit5Output.mockImplementation(witgen('init_5', proofCreator.simulateInit5));
      proofCreator.generateInnerOutput.mockImplementation(witgen('inner', proofCreator.simulateInner));
      proofCreator.generateResetOutput.mockImplementation(witgen('reset', proofCreator.simulateReset));
      proofCreator.generateResetTailOutput.mockImplementation(witgen('reset_tail', proofCreator.simulateResetTail));
      proofCreator.generateHidingToRollupOutput.mockImplementation(
        witgen('hiding', () => Promise.resolve(simulateProofOutputFinal())),
      );
      proofCreator.createChonkProof.mockImplementation(steps => {
        events.push(`prove ${steps.map(step => step.functionName).join(',')}`);
        const publicInputs = PrivateKernelTailCircuitPublicInputs.empty().publicInputs().toFields();
        return Promise.resolve(ChonkProof.random().attachPublicInputs(publicInputs));
      });
      startChonkProof = jest.fn(() => ({
        addStep: (step: PrivateExecutionStep) => {
          streamed.push(step);
          events.push(step.functionName);
        },
      }));
      proofCreator.startChonkProof = startChonkProof;
      prover = new PrivateKernelExecutionProver(inputsProvider, proofCreator);
    });

    it('passes each step to the prover as it is made, then proves the same steps', async () => {
      dependencies = { a: [] };

      await prove(createExecutionResult('a'));

      expect(startChonkProof).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        'a',
        'witgen init',
        'private_kernel_init',
        'witgen reset_tail',
        'private_kernel_reset_tail',
        'witgen hiding',
        'hiding_kernel',
        'prove a,private_kernel_init,private_kernel_reset_tail,hiding_kernel',
      ]);
      const proved = proofCreator.createChonkProof.mock.calls[0][0];
      expect(proved).toHaveLength(streamed.length);
      proved.forEach((step, i) => expect(step).toBe(streamed[i]));
    });

    it('passes the prover the steps of every kernel, inner resets included', async () => {
      const result = await prove(createInnerResetExecutionResult());

      expect(streamed.map(step => step.functionName)).toEqual([
        'a',
        'b',
        'c',
        'd',
        'e',
        'private_kernel_init_5',
        'private_kernel_reset',
        'f',
        'private_kernel_inner',
        'private_kernel_reset_tail',
        'hiding_kernel',
      ]);
      expect(result.executionSteps).toHaveLength(streamed.length);
      result.executionSteps.forEach((step, i) => expect(step).toBe(streamed[i]));
    });

    it('ends the proof when the sink throws', async () => {
      dependencies = { a: [] };
      startChonkProof.mockReturnValue({
        addStep: () => {
          throw new Error('the sink failed');
        },
      });

      await expect(prove(createExecutionResult('a'))).rejects.toThrow('the sink failed');
      expect(proofCreator.createChonkProof).not.toHaveBeenCalled();
    });

    it('proves all steps at once when the prover starts no sink', async () => {
      dependencies = { a: [] };
      startChonkProof.mockReturnValue(undefined);

      await prove(createExecutionResult('a'));

      expect(startChonkProof).toHaveBeenCalledTimes(1);
      expect(events.at(-1)).toEqual('prove a,private_kernel_init,private_kernel_reset_tail,hiding_kernel');
    });

    it.each([
      ['a simulation', { simulate: true, profileMode: 'none' }, {}],
      ['a profiled simulation', { simulate: true, profileMode: 'full' }, {}],
      ['a fake proof', { simulate: false, profileMode: 'none' }, { fakeProofs: true }],
    ] as const)('starts no sink for %s', async (_, { simulate, profileMode }, options) => {
      dependencies = { a: [] };
      prover = new PrivateKernelExecutionProver(inputsProvider, proofCreator, options);

      await prover.proveWithKernels(txRequest, createExecutionResult('a'), {
        simulate,
        skipFeeEnforcement: false,
        profileMode,
      });

      expect(startChonkProof).not.toHaveBeenCalled();
    });
  });
});
