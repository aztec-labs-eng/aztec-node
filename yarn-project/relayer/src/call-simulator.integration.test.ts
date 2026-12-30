import { L1RpcError } from '@aztec-labs/ethereum/client';
import { OutboxContract } from '@aztec-labs/ethereum/contracts';
import type { PlannedProof } from '@aztec-labs/ethereum/private-bundles';
import {
  type Anvil,
  EthCheatCodes,
  RollupCheatCodes,
  describeAcrossL1Forks,
  isAmsterdamTestRun,
  startRecordingRpcServer,
} from '@aztec-labs/ethereum/test';
import type { ExtendedViemWalletClient, ViemPublicClient } from '@aztec-labs/ethereum/types';
import { asyncMap } from '@aztec-labs/foundation/async-map';
import { times } from '@aztec-labs/foundation/collection';
import { SecretValue } from '@aztec-labs/foundation/config';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DateProvider } from '@aztec-labs/foundation/timer';
import {
  RelayExecutorAbi,
  RelayPortalMockAbi,
  RelayPortalMockBytecode,
  RelayTargetMockAbi,
  RelayTargetMockBytecode,
  RelayVaultAbi,
} from '@aztec-labs/l1-contracts.js';
import {
  type ExecutionPayload,
  type RelayDeployment,
  RelayFlag,
  RelayPayloadType,
  type RelayTerms,
  computeMaxTotalGasLimit,
  computeMinTargetArgsLength,
} from '@aztec-labs/relay-lib';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';
import { jest } from '@jest/globals';
import { Buffer } from 'buffer';
import {
  type Hex,
  MethodNotFoundRpcError,
  concatHex,
  decodeFunctionData,
  encodeFunctionData,
  hexToNumber,
  isAddressEqual,
  parseEventLogs,
  parseGwei,
  size,
  toEventSelector,
  toFunctionSelector,
} from 'viem';
import { foundry } from 'viem/chains';

import { type AssembledRelayCall, type ProjectedRelayCall, RelayCallAssembler } from './call-assembler.js';
import { estimateRelayPrice } from './call-price.js';
import { CallScreener } from './call-screener.js';
import { type RelayCallScreener, RelayCallSimulator } from './call-simulator.js';
import { CallTracer } from './call-tracer.js';
import { createExpectedProof } from './expected-proofs.js';
import { CanonicalL1State, type RelayL1Contracts, type RelayTransaction } from './l1-state.js';
import { MessageWitnessFinder } from './message-witnesses.js';
import type { PreparedBundledCall, PreparedRelayCall } from './prepared-call.js';
import { ProjectedWitnessFinder } from './projected-witnesses.js';
import type { RelayRejection, RelayResult } from './rejection.js';
import type { RelayCandidate, RelayRequest } from './request.js';
import { ScreeningService } from './screening-service.js';
import { callCode } from './test/bytecode.js';
import { FakeScreeningService } from './test/fake_screening_service.js';
import { TestL2Chain } from './test/l2_chain.js';
import { type RelayL1, setVaultFunds, startRelayL1 } from './test/relay_l1.js';

const TARGET_GAS = 300_000;
const FEES = { maxFeePerGas: parseGwei('100'), maxPriorityFeePerGas: parseGwei('1') };
const DAY = 24n * 3600n;
const FEE_BPS = 1000;

const REVERT_WITH_100_KB: Hex = '0x620186a05ffd';
const USE_ALL_GAS: Hex = '0xfe';
/** Emits empty logs until 8192 gas are left. */
const FILL_WITH_LOGS: Hex = '0x5b5f5fa06120005a115f5700';

describeAcrossL1Forks('execution of relay requests on L1', () => {
  const payee = EthAddress.random();
  const app = AztecAddress.fromNumberUnsafe(4);

  let l1: RelayL1;
  let anvil: Anvil;
  let rpcUrl: string;
  let client: ExtendedViemWalletClient;
  let publicClient: ViemPublicClient;
  let cheatCodes: EthCheatCodes;
  let rollupCheatCodes: RollupCheatCodes;
  let contracts: RelayL1Contracts;
  let deployment: RelayDeployment;
  let executor: Hex;
  let sender: EthAddress;
  let snapshot: Hex;

  let chain: TestL2Chain;
  let assembler: RelayCallAssembler;
  let simulator: RelayCallSimulator;
  let target: EthAddress;
  let deadline: bigint;
  let current: RelayRequest | undefined;

  const requests = { get: () => Promise.resolve(current) };

  const waitForSuccess = async (hash: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toEqual('success');
    return receipt;
  };

  const getState = () => CanonicalL1State.latest(publicClient, contracts, 12);

  /** Puts code at a new address. */
  const deployCode = async (code: Hex) => {
    const address = EthAddress.random();
    await cheatCodes.etch(address, code);
    await cheatCodes.evmMine();
    return address;
  };

  const makePayload = (overrides: Partial<ExecutionPayload> = {}): ExecutionPayload => ({
    payloadType: RelayPayloadType.VANILLA,
    target,
    selector: 0x11223344,
    flags: 0,
    fixedArgs: Buffer.alloc(32, 7),
    messages: [],
    handlerData: Buffer.alloc(0),
    ...overrides,
  });

  const addRequest = (payload = makePayload(), messages: Fr[] = [], terms: Partial<RelayTerms> = {}) => {
    const { fixedArgs, flags, messages: references } = payload;
    const maxArgsLen = 4096;
    const overhead = { maxArgsLen, fixedArgsLength: fixedArgs.length, flags, messageCount: references.length };
    const candidate = chain.addRequest(
      deployment,
      payload,
      {
        maxTotalGasLimit: computeMaxTotalGasLimit(overhead, TARGET_GAS),
        maxArgsLen,
        maxAztecPerGas: 10n ** 18n,
        maxPriorityAztecPerGas: 10n ** 18n,
        relayTip: 5001n,
        deadline,
        ...terms,
      },
      messages,
    );
    current = candidate.request;
    return candidate;
  };

  /** Adds a request for an exit that consumes two messages of its transaction. */
  const addExit = async (terms: Partial<RelayTerms> = {}) => {
    const { contractAddress } = await waitForSuccess(
      await client.deployContract({
        abi: RelayPortalMockAbi,
        bytecode: RelayPortalMockBytecode,
        args: [contracts.outbox.toString(), BigInt(deployment.rollupVersion), app.toString()],
      }),
    );
    const portal = EthAddress.fromString(contractAddress!);
    const contents = [Fr.random(), Fr.random()];
    const messages = contents.map(content =>
      computeL2ToL1MessageHash({
        l2Sender: app,
        l1Recipient: portal,
        content,
        rollupVersion: new Fr(deployment.rollupVersion),
        chainId: new Fr(foundry.id),
      }),
    );
    // The offset of the witnesses is relative to the start of the arguments, which has three words.
    const fixedArgs = Buffer.concat([...contents, new Fr(96)].map(word => word.toBuffer()));
    const selector = hexToNumber(toFunctionSelector('finalizeExit(bytes32[2],(uint256,uint256,uint256,bytes32[])[])'));
    const references = messages.map(hash => ({ hash }));
    const payload = { target: portal, selector, flags: RelayFlag.WITNESSES, fixedArgs, messages: references };
    return addRequest(makePayload(payload), messages, terms);
  };

  const proveOnL1 = async (root?: Fr) => {
    await chain.prove(rollupCheatCodes, root);
    await cheatCodes.evmMine();
  };

  const getValue = <T>(result: RelayResult<T>): T => {
    if (result.status === 'rejected') {
      throw new Error(`Rejected: ${JSON.stringify(result.rejection)}`);
    }
    return result.value;
  };

  const getRejection = (result: RelayResult<unknown>): RelayRejection => {
    if (result.status === 'ok') {
      throw new Error('It was not rejected');
    }
    expect(result.rejection.message.length).toBeLessThanOrEqual(500);
    return result.rejection;
  };

  const assemble = async (candidate: RelayCandidate, resolvedArgs?: Buffer): Promise<AssembledRelayCall> =>
    getValue(await assembler.assemble(candidate, await getState(), resolvedArgs));

  const simulate = async (candidate: RelayCandidate): Promise<RelayResult<PreparedRelayCall>> =>
    simulator.simulate(await assemble(candidate), sender, FEES);

  /** With the rules of Amsterdam, anvil has the new prices for storage in simulations but not in blocks. */
  const expectGas = (mined: bigint, simulated: bigint) =>
    isAmsterdamTestRun() ? expect(simulated).toBeGreaterThan(mined) : expect(simulated).toEqual(mined);

  /** Sends what a prepared call says, and returns what the executor charged for it. */
  const send = async (prepared: PreparedRelayCall) => {
    const { target: attemptTarget, gasLimit, ...tx } = getValue(await prepared.getTransactionToSign(sender, requests));
    const receipt = await waitForSuccess(await client.sendTransaction({ ...tx, gas: gasLimit }));
    expect(receipt.blockNumber).toEqual(attemptTarget.blockNumber);
    const [{ args }] = parseEventLogs({ abi: RelayExecutorAbi, logs: receipt.logs, eventName: 'CallExecuted' });
    return { receipt, charged: args.gasPayment };
  };

  beforeAll(async () => {
    l1 = await startRelayL1();
    ({ anvil, rpcUrl, client, publicClient, cheatCodes, rollupCheatCodes, contracts, deployment, executor } = l1);
    sender = EthAddress.fromString(client.account.address);

    const effectiveAt = (await client.getBlock()).timestamp + 8n * DAY;
    const data = encodeFunctionData({
      abi: RelayVaultAbi,
      functionName: 'scheduleFeePolicy',
      args: [Number(effectiveAt), FEE_BPS, EthAddress.random().toString()],
    });
    await waitForSuccess(await client.sendTransaction({ to: contracts.vault.toString(), data }));
    await cheatCodes.warp(effectiveAt, { silent: true, resetBlockInterval: true });
    const { contractAddress } = await waitForSuccess(
      await client.deployContract({ abi: RelayTargetMockAbi, bytecode: RelayTargetMockBytecode }),
    );
    target = EthAddress.fromString(contractAddress!);
    snapshot = await cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  beforeEach(async () => {
    chain = new TestL2Chain(new OutboxContract(client, contracts.outbox));
    assembler = new RelayCallAssembler(chain, payee, { ...deployment, rollupAddress: contracts.rollup });
    simulator = new RelayCallSimulator();
    deadline = (await client.getBlock()).timestamp + DAY;
  });

  afterEach(async () => {
    await cheatCodes.rpcCall('evm_revert', [snapshot]);
    snapshot = await cheatCodes.rpcCall<Hex>('evm_snapshot', []);
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  describe('of a call that works', () => {
    it('costs and pays what the simulation says', async () => {
      const call = await assemble(addRequest());
      const prepared = getValue(await simulator.simulate(call, sender, FEES));
      const { price } = prepared;
      const { receipt, charged } = await send(prepared);

      expect(receipt.effectiveGasPrice).toEqual(price.gasPrice);
      expect(price.cost).toEqual(price.gasUsed * receipt.effectiveGasPrice);
      expectGas(receipt.gasUsed, price.gasUsed);
      expectGas(charged, price.gasPayment.aztec);
      expect(price.gasPayment.wei).toBeGreaterThan(0n);
      // The tip without 10%, which rounds down.
      expect(price.relayTip.aztec).toEqual(4501n);

      const estimate = estimateRelayPrice(call, FEES);
      expect(estimate.gasPrice).toEqual(price.gasPrice);
      expect(estimate.gasPayment.aztec).toBeGreaterThan(price.gasPayment.aztec);
    });

    it('takes the messages of the request in their order', async () => {
      chain.addTx([Fr.random()]);
      const candidate = await addExit();
      chain.addTx([Fr.random()]);
      await proveOnL1();

      const prepared = getValue(await simulate(candidate));
      expect(prepared.call.roots).toEqual([{ epoch: 3, numCheckpointsInEpoch: 3, root: chain.getRoot() }]);
      const { receipt } = await send(prepared);
      expect(parseEventLogs({ abi: RelayPortalMockAbi, logs: receipt.logs })).toHaveLength(1);
    });

    it('proves the request itself if it asks for that', async () => {
      const candidate = addRequest(makePayload({ flags: RelayFlag.REQUIRE_PROVEN }));
      expect(getRejection(await assembler.assemble(candidate, await getState()))).toMatchObject({
        code: 'not-proven',
        retry: 'when-proven',
        awaitedBlock: 1,
      });

      await proveOnL1();
      await send(getValue(await simulate(candidate)));
    });

    it('depends on the arguments of the resolver', async () => {
      const candidate = addRequest(
        makePayload({
          payloadType: RelayPayloadType.PLAIN_HTTP,
          flags: RelayFlag.RESOLVED_ARGS,
          handlerData: Buffer.from('https://example.org/q'),
        }),
      );
      const simulateWith = async (length: number) =>
        getValue(await simulator.simulate(await assemble(candidate, Buffer.alloc(length, 1)), sender, FEES));
      const [short, long] = [await simulateWith(32), await simulateWith(2048)];
      expect(long.price.gasUsed).toBeGreaterThan(short.price.gasUsed);
      expect(long.price.gasPayment.aztec).toBeGreaterThan(short.price.gasPayment.aztec);
      // The limit covers whatever a resolver returns.
      expect(long.call.gasLimit).toEqual(short.call.gasLimit);
      const { receipt } = await send(long);
      expectGas(receipt.gasUsed, long.price.gasUsed);

      const missing = getRejection(await assembler.assemble(candidate, short.call.state));
      expect(missing).toMatchObject({ code: 'invalid-request', retry: 'new-state', reason: 'missing_resolved_args' });
      const tooLong = getRejection(await assembler.assemble(candidate, short.call.state, Buffer.alloc(5000)));
      expect(tooLong).toMatchObject({ code: 'invalid-request', retry: 'new-state', reason: 'args_too_long' });
    });
  });

  describe('of a call right after a proof', () => {
    const makeProof = (root?: Fr) => chain.makeProofTransaction(contracts, root);

    beforeEach(async () => {
      await cheatCodes.setBalance(contracts.rollup, 10n ** 18n);
      await cheatCodes.evmMine();
    });

    const assembleAfter = async (candidate: RelayCandidate, proof = makeProof(), args?: Buffer) => {
      const state = await getState();
      const finder = new ProjectedWitnessFinder(chain, new MessageWitnessFinder(chain));
      const expected = createExpectedProof({ ...proof, status: 'publishing-proof' });
      return getValue(
        await assembler.assembleAfterProof(
          candidate,
          state,
          () => finder.findForCall(candidate, expected, state),
          () => Promise.resolve({ status: 'ok', value: args && { args, endsAtMs: Infinity } }),
        ),
      );
    };

    const simulateAll = (
      projected: ProjectedRelayCall[],
      proof = makeProof(),
    ): Promise<RelayResult<RelayResult<PreparedBundledCall>[]>> =>
      simulator.simulateAfterProof(
        projected.map(projected => ({ projected, sender, fees: FEES, assertWorthIt: () => {} })),
        { ...proof, sender: proof.sender.toString() },
      );

    const simulateAfter = async (
      candidate: RelayCandidate,
      proof?: PlannedProof,
    ): Promise<RelayResult<PreparedBundledCall>> => {
      const result = await simulateAll([await assembleAfter(candidate)], proof);
      return result.status === 'ok' ? result.value[0] : result;
    };

    it.each(['consumes messages', 'proves its request'])(
      'costs what it does once L1 has the proof, if it %s',
      async kind => {
        const candidate =
          kind === 'consumes messages' ? await addExit() : addRequest(makePayload({ flags: RelayFlag.REQUIRE_PROVEN }));
        expect(getRejection(await assembler.assemble(candidate, await getState()))).toMatchObject({
          code: 'not-proven',
        });
        const { price } = getValue(await simulateAfter(candidate));

        await proveOnL1();
        const later = getValue(await simulate(candidate));
        expect(later.price.gasUsed).toEqual(price.gasUsed);
        await send(later);
      },
    );

    it('gives the same call as with the canonical witnesses', async () => {
      const candidate = await addExit();
      const { call } = await assembleAfter(candidate);
      await proveOnL1();
      expect((await assemble(candidate)).data).toEqual(call.data);
    });

    it('rejects it if the proof fails, or if it leaves another root', async () => {
      const candidate = await addExit();
      const notRollup = { ...makeProof(), sender };
      expect(getRejection(await simulateAfter(candidate, notRollup))).toMatchObject({ code: 'not-proven' });
      expect(getRejection(await simulateAfter(candidate, makeProof(Fr.random())))).toMatchObject({
        code: 'target-reverted',
      });
    });

    it('is only signed for the block of the bundle, and while L1 has no other block', async () => {
      const candidate = await addExit();
      const prepared = getValue(await simulateAfter(candidate));
      current = { ...candidate.request, attempted: false };
      expect(getRejection(await prepared.getTransactionToSign(sender, requests))).toMatchObject({
        code: 'stale',
      });
      current = candidate.request;
      const { target } = getValue(await prepared.getTransactionToSign(sender, requests));
      const { number, hash } = prepared.projected.call.state.block;
      expect(target).toEqual({ blockNumber: number + 1n, parentHash: hash });
      await cheatCodes.evmMine();
      expect(getRejection(await prepared.getTransactionToSign(sender, requests))).toMatchObject({
        code: 'stale',
      });
    });

    it('needs the arguments that the relayer has to find', async () => {
      const payload = {
        payloadType: RelayPayloadType.PLAIN_HTTP,
        flags: RelayFlag.RESOLVED_ARGS | RelayFlag.REQUIRE_PROVEN,
        handlerData: Buffer.from('https://example.org/q'),
      };
      const candidate = addRequest(makePayload(payload));
      await expect(assembleAfter(candidate)).rejects.toThrow('lookup-failed');
      const call = await assembleAfter(candidate, makeProof(), Buffer.alloc(32, 1));
      expect(getValue(await simulateAll([call]))).toMatchObject([{ status: 'ok' }]);
    });

    it('runs several in order, and gives the result of each one', async () => {
      const candidates = [
        await addExit(),
        addRequest(makePayload({ flags: RelayFlag.REQUIRE_PROVEN, target: EthAddress.random() })),
        await addExit(),
      ];
      const [first, failing, last] = await asyncMap(candidates, candidate => assembleAfter(candidate));
      // The last one is already executed by then.
      const results = getValue(await simulateAll([first, failing, last, first]));
      expect([results[0], results[2]].map(result => getValue(result).projected)).toEqual([first, last]);
      expect(getRejection(results[1]).code).toMatch(/reverted/);
      expect(getRejection(results[3])).toMatchObject({ code: 'already-executed', retry: 'new-state' });
    });

    it('screens each one alone', async () => {
      const candidates = [await addExit(), await addExit(), await addExit()];
      const denylist = new Set([candidates[1].payload.target.toString()]);
      simulator = new RelayCallSimulator(new CallScreener({ maxAddresses: 20, denylist }));
      const calls = await asyncMap(candidates, candidate => assembleAfter(candidate));
      const [first, second, third] = getValue(await simulateAll(calls));
      expect([first.status, third.status]).toEqual(['ok', 'ok']);
      expect(getRejection(second)).toMatchObject({ code: 'screened-out' });
    });

    it('screens it with the addresses of the simulation, and never without them', async () => {
      const candidate = await addExit();
      const { target } = candidate.payload;
      const makeScreener = (denylist: EthAddress[], tracer?: CallTracer) =>
        new CallScreener({ maxAddresses: 20, denylist: new Set(denylist.map(a => a.toString())), tracer });
      simulator = new RelayCallSimulator(makeScreener([EthAddress.random()]));
      expect((await simulateAfter(candidate)).status).toEqual('ok');
      simulator = new RelayCallSimulator(makeScreener([target]));
      expect(getRejection(await simulateAfter(candidate))).toMatchObject({ code: 'screened-out' });
      simulator = new RelayCallSimulator(makeScreener([], new CallTracer({ rpcUrls: [rpcUrl] })));
      expect(getRejection(await simulateAfter(candidate))).toMatchObject({ code: 'screening-failed' });
    });
  });

  describe('before simulating', () => {
    it('rejects a request that is past its deadline in the next block', async () => {
      const state = await getState();
      const atDeadline = addRequest(makePayload(), [], { deadline: state.nextBlock.timestamp });
      expect((await simulator.simulate(await assemble(atDeadline), sender, FEES)).status).toEqual('ok');
      const past = addRequest(makePayload(), [], { deadline: state.nextBlock.timestamp - 1n });
      expect(getRejection(await assembler.assemble(past, state))).toMatchObject({
        code: 'expired',
        retry: 'new-state',
      });
    });

    it('rejects a request for an executor that is not registered', async () => {
      const candidate = addRequest(makePayload(), [], { executionAuthorityId: 9 });
      expect(getRejection(await assembler.assemble(candidate, await getState()))).toMatchObject({
        code: 'unknown-executor',
        retry: 'new-state',
      });
    });

    it('stops after another relayer settles atomically and can retry if that block is orphaned', async () => {
      await setVaultFunds(l1, 10n ** 27n);
      const candidate = addRequest(makePayload({ flags: RelayFlag.REQUIRE_PROVEN }));
      await proveOnL1();
      const { data } = await assemble(candidate);
      const decoded = decodeFunctionData({ abi: RelayExecutorAbi, data });
      if (decoded.functionName !== 'execute') {
        throw new Error('Atomic sending should be disabled by default');
      }
      const atomic = encodeFunctionData({
        abi: RelayExecutorAbi,
        functionName: 'executeAndSettle',
        args: decoded.args,
      });
      const before = await cheatCodes.rpcCall<Hex>('evm_snapshot', []);
      await waitForSuccess(await client.sendTransaction({ to: executor, data: atomic }));
      expect(getRejection(await assembler.assemble(candidate, await getState()))).toMatchObject({
        code: 'already-executed',
        retry: 'new-state',
      });
      await cheatCodes.rpcCall('evm_revert', [before]);
      await cheatCodes.evmMine();
      expect((await assemble(candidate)).data).toBe(data);
    });

    it('rejects a request that was executed, for good once that is final', async () => {
      const candidate = addRequest();
      await send(getValue(await simulate(candidate)));
      expect(getRejection(await assembler.assemble(candidate, await getState()))).toMatchObject({
        code: 'already-executed',
        retry: 'new-state',
      });
      await cheatCodes.mineUntilFinalized(await client.getBlockNumber({ cacheTime: 0 }));
      expect(getRejection(await assembler.assemble(candidate, await getState()))).toMatchObject({
        code: 'already-executed',
        retry: 'never',
      });
    });

    it('rejects a call to the executor itself', async () => {
      const candidate = addRequest(makePayload({ target: EthAddress.fromString(executor) }));
      expect(getRejection(await assembler.assemble(candidate, await getState()))).toMatchObject({
        code: 'invalid-request',
        retry: 'never',
      });
    });

    it('rejects a request whose gas limit is too low or too high', async () => {
      const state = await getState();
      const tooLow = addRequest(makePayload(), [], { maxTotalGasLimit: 1000 });
      expect(getRejection(await assembler.assemble(tooLow, state))).toMatchObject({
        reason: 'total_gas_limit_too_low',
        retry: 'never',
      });
      const tooHigh = addRequest(makePayload(), [], { maxTotalGasLimit: 17_000_000 });
      expect(getRejection(await assembler.assemble(tooHigh, state))).toMatchObject({
        reason: 'outer_gas_limit_too_high',
        retry: 'never',
      });
    });

    it('rejects witnesses that are too long, but not for good', async () => {
      // Enough for the shortest witnesses that there can be.
      const params = { flags: RelayFlag.WITNESSES, fixedArgsLength: 96, messageCount: 2 };
      const candidate = await addExit({ maxArgsLen: computeMinTargetArgsLength(params) });
      await proveOnL1();
      expect(getRejection(await assembler.assemble(candidate, await getState()))).toMatchObject({
        code: 'invalid-request',
        retry: 'new-state',
        reason: 'args_too_long',
      });
    });

    it('rejects arguments of a resolver that the request does not take', async () => {
      const result = await assembler.assemble(addRequest(), await getState(), Buffer.alloc(32));
      expect(getRejection(result)).toMatchObject({ retry: 'new-state', reason: 'unexpected_resolved_args' });
    });

    it('rejects a root that the node does not have, and uses the right one once L1 has it', async () => {
      const candidate = await addExit();
      await proveOnL1();
      const { state } = await assemble(candidate);
      expect(chain.witnessCount).toEqual(2);
      await assemble(candidate);
      expect(chain.witnessCount).toEqual(2);

      const root = chain.getRoot();
      await proveOnL1(Fr.random());
      expect(getRejection(await assembler.assemble(candidate, await getState()))).toMatchObject({
        code: 'unavailable',
        retry: 'after-error',
        message: expect.stringContaining('does not match Outbox'),
      });
      await proveOnL1(root);
      expect(getValue(await simulate(candidate)).call.state.block.number).toBeGreaterThan(state.block.number);
    });
  });

  describe('of a call that fails', () => {
    it('reports the start of what the target returned', async () => {
      const target = await deployCode(REVERT_WITH_100_KB);
      const rejection = getRejection(await simulate(addRequest(makePayload({ target }))));
      expect(rejection).toMatchObject({ code: 'target-reverted', retry: 'new-state' });
      expect(size(rejection.revertData!)).toEqual(256);
    });

    it('reports a target that uses all its gas', async () => {
      const target = await deployCode(USE_ALL_GAS);
      const rejection = getRejection(await simulate(addRequest(makePayload({ target }))));
      expect(rejection).toMatchObject({ code: 'target-reverted', revertData: '0x' });
    });

    it('reports a target without code, which can be deployed later', async () => {
      const candidate = addRequest(makePayload({ target: EthAddress.random() }));
      expect(getRejection(await simulate(candidate))).toMatchObject({
        code: 'executor-reverted',
        retry: 'new-state',
        message: expect.stringContaining('InvalidTarget'),
      });
    });

    it('reports messages that were already consumed', async () => {
      const candidate = await addExit();
      await proveOnL1();
      await send(getValue(await simulate(candidate)));
      // Another request can point to the messages of the first one.
      const { txHash } = candidate.request;
      const messages = candidate.payload.messages.map(({ hash }) => ({ hash, txHash }));
      const again = addRequest({ ...candidate.payload, messages });
      await proveOnL1();
      expect(getRejection(await simulate(again))).toMatchObject({ code: 'target-reverted' });
    });

    it('reports a sender without funds and fees that are too low', async () => {
      const call = await assemble(addRequest());
      expect(getRejection(await simulator.simulate(call, EthAddress.random(), FEES))).toMatchObject({
        code: 'insufficient-funds',
        retry: 'new-state',
      });
      const maxFeePerGas = call.state.nextBlock.baseFee - 1n;
      const lowFees = { maxFeePerGas, maxPriorityFeePerGas: 0n };
      expect(getRejection(await simulator.simulate(call, sender, lowFees))).toMatchObject({
        code: 'fee-cap-too-low',
        retry: 'new-state',
      });
    });
  });

  describe('on an L1 RPC that does not work as expected', () => {
    let call: AssembledRelayCall;
    let poorSender: EthAddress;

    beforeEach(async () => {
      poorSender = EthAddress.random();
      const { gasLimit } = await assemble(addRequest());
      await cheatCodes.setBalance(poorSender, gasLimit * FEES.maxFeePerGas - 1n);
      await cheatCodes.evmMine();
      call = await assemble(addRequest());
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('reports that it has no simulations', async () => {
      const cause = new MethodNotFoundRpcError(new Error('no such method'), { method: 'eth_simulateV1' });
      jest.spyOn(publicClient, 'simulateBlocks').mockRejectedValue(new L1RpcError('L1 RPC request failed', { cause }));
      expect(getRejection(await simulator.simulate(call, sender, FEES))).toMatchObject({
        code: 'simulation-unsupported',
        retry: 'after-error',
      });
    });

    it.each(['timestamp', 'baseFeePerGas'] as const)('does not trust a simulation with another %s', async field => {
      const simulateBlocks = publicClient.simulateBlocks.bind(publicClient);
      jest.spyOn(publicClient, 'simulateBlocks').mockImplementation(async (...args) => {
        const [block] = await simulateBlocks(...args);
        return [{ ...block, [field]: 1n }];
      });
      expect(getRejection(await simulator.simulate(call, sender, FEES))).toMatchObject({
        code: 'simulation-unsupported',
      });
    });

    it('finds out by itself if the sender can pay', async () => {
      // As a client that does not look at the balance.
      const simulateBlocks = publicClient.simulateBlocks.bind(publicClient);
      const stateOverrides = [{ address: poorSender.toString(), balance: 10n ** 24n }];
      jest
        .spyOn(publicClient, 'simulateBlocks')
        .mockImplementation(({ blocks, ...rest }) =>
          simulateBlocks({ ...rest, blocks: blocks.map(block => ({ ...block, stateOverrides })) }),
        );
      expect(getRejection(await simulator.simulate(call, poorSender, FEES))).toMatchObject({
        code: 'insufficient-funds',
        retry: 'new-state',
      });
      // One wei per gas less is enough.
      const fees = { ...FEES, maxFeePerGas: FEES.maxFeePerGas - 1n };
      expect((await simulator.simulate(call, poorSender, fees)).status).toEqual('ok');
    });

    it('needs a price of the fee asset', async () => {
      jest.spyOn(publicClient, 'readContract').mockResolvedValue(0n);
      await expect(getState()).rejects.toThrow('no price');
    });

    it('reports that it does not answer, and can go on later', async () => {
      const failure = new L1RpcError('L1 RPC request failed');
      const spies = [
        jest.spyOn(publicClient, 'simulateBlocks').mockRejectedValue(failure),
        jest.spyOn(publicClient, 'readContract').mockRejectedValue(failure),
      ];
      const candidate = addRequest();
      const unavailable = { code: 'unavailable', retry: 'after-error' };
      expect(getRejection(await simulator.simulate(call, sender, FEES))).toMatchObject(unavailable);
      const state = call.state;
      const otherExecutor = addRequest(makePayload(), [], { executionAuthorityId: 9 });
      expect(getRejection(await assembler.assemble(otherExecutor, state))).toMatchObject(unavailable);

      spies.forEach(spy => spy.mockRestore());
      expect(getRejection(await assembler.assemble(otherExecutor, state))).toMatchObject({ code: 'unknown-executor' });
      expect((await simulate(candidate)).status).toEqual('ok');
    });

    it('does not return the transaction if it cannot tell the last block', async () => {
      const prepared = getValue(await simulator.simulate(call, sender, FEES));
      jest.spyOn(publicClient, 'getBlock').mockRejectedValue(new L1RpcError('L1 RPC request failed'));
      expect(getRejection(await prepared.getTransactionToSign(sender, requests))).toMatchObject({
        code: 'unavailable',
        retry: 'after-error',
      });
    });
  });

  describe('of a hostile target', () => {
    it('gets the price if logs fill the answer of the simulation', async () => {
      const target = await deployCode(FILL_WITH_LOGS);
      const targetGas = 14_000_000;
      const overhead = { maxArgsLen: 4096, fixedArgsLength: 32, flags: 0, messageCount: 0 };
      const maxTotalGasLimit = computeMaxTotalGasLimit(overhead, targetGas);
      const candidate = addRequest(makePayload({ target }), [], { maxTotalGasLimit });
      const { price } = getValue(await simulate(candidate));
      expect(price.gasUsed).toBeGreaterThan(BigInt(targetGas));
    });

    it('does not believe an event that the target imitates', async () => {
      const event = 'CallExecuted(bytes32,bytes32,address,address,uint32,uint96)';
      const makeCode = (requestId: Hex) =>
        concatHex([
          ...[payee.toField().toString(), app.toString(), requestId, toEventSelector(event)].map(
            topic => `0x7f${topic.slice(2)}` as const,
          ),
          '0x60805fa400',
        ]);
      const target = EthAddress.random();
      const candidate = addRequest(makePayload({ target }));
      await cheatCodes.etch(target, makeCode(candidate.request.id.toString()));
      await cheatCodes.evmMine();
      // The imitation comes first, and says that the payment is zero.
      const { price } = getValue(await simulate(candidate));
      expect(price.gasPayment.aztec).toBeGreaterThan(0n);
    });
  });

  describe('after simulating', () => {
    const expectStale = async (prepared: PreparedRelayCall) =>
      expect(getRejection(await prepared.getTransactionToSign(sender, requests))).toMatchObject({
        code: 'stale',
        retry: 'new-state',
      });

    it('does not return the transaction after another L1 block', async () => {
      const prepared = getValue(await simulate(addRequest()));
      await cheatCodes.evmMine();
      await expectStale(prepared);
    });

    it('does not return the transaction, nor simulate on the same state, after a reorg', async () => {
      const otherSender = EthAddress.random();
      await cheatCodes.setBalance(otherSender, 10n ** 18n * 100n);
      await cheatCodes.mine(2);
      const call = await assemble(addRequest());
      const prepared = getValue(await simulator.simulate(call, sender, FEES));
      const { number, hash } = call.state.block;
      await cheatCodes.reorgWithReplacement(1, [[{ to: EthAddress.random(), value: 1n }]]);
      const replaced = await client.getBlock();
      expect(replaced.number).toEqual(number);
      expect(replaced.hash).not.toEqual(hash);

      await expectStale(prepared);
      expect(getRejection(await simulator.simulate(call, sender, FEES))).toMatchObject({ code: 'stale' });
      expect(getRejection(await simulator.simulate(call, otherSender, FEES))).toMatchObject({ code: 'stale' });
    });

    it('does not return the transaction for another sender', async () => {
      const prepared = getValue(await simulate(addRequest()));
      const result = await prepared.getTransactionToSign(EthAddress.random(), requests);
      expect(getRejection(result)).toMatchObject({ code: 'stale' });
    });

    it('does not return the transaction if the L2 chain or the store changed the request', async () => {
      const candidate = addRequest();
      const prepared = getValue(await simulate(candidate));
      const { request } = candidate;
      const changes: (RelayRequest | undefined)[] = [
        undefined,
        { ...request, inclusion: undefined },
        { ...request, inclusion: { ...request.inclusion, blockHash: Fr.random().toString() } },
        { ...request, payload: { status: 'unavailable', reason: 'closed' } },
        { ...request, attempted: false },
      ];
      for (const change of changes) {
        current = change;
        await expectStale(prepared);
      }
      current = request;
      expect((await prepared.getTransactionToSign(sender, requests)).status).toEqual('ok');
    });

    it('does not return a transaction that can be changed', async () => {
      const prepared = getValue(await simulate(addRequest()));
      const first = getValue(await prepared.getTransactionToSign(sender, requests));
      const { data, gasLimit } = first;
      Object.assign(first, { data: '0x', gasLimit: 1n });
      expect(getValue(await prepared.getTransactionToSign(sender, requests))).toMatchObject({ data, gasLimit });
    });
  });

  describe('with a screener', () => {
    const simulateWith = (screen: RelayCallScreener['screen']) => {
      simulator = new RelayCallSimulator({ screen });
      return simulate(addRequest());
    };

    it('shows it the transaction that will be signed, and follows what it says', async () => {
      const seen: RelayTransaction[] = [];
      const prepared = getValue(
        await simulateWith((_call, tx) => {
          seen.push(tx);
          return Promise.resolve({ status: 'accepted' });
        }),
      );
      const toSign = getValue(await prepared.getTransactionToSign(sender, requests));
      const { sender: seenSender, ...seenTx } = seen[0];
      expect(seenSender).toEqual(sender.toString());
      expect(toSign).toMatchObject(seenTx);

      const refuse = (isFinal: boolean) => () =>
        Promise.resolve({ status: 'refused' as const, reason: 'x'.repeat(10_000), isFinal });
      expect(getRejection(await simulateWith(refuse(true)))).toMatchObject({ code: 'screened-out', retry: 'never' });
      expect(getRejection(await simulateWith(refuse(false)))).toMatchObject({ retry: 'new-state' });
    });

    it('does not use the call if it fails', async () => {
      const result = await simulateWith(() => Promise.reject(new Error('Cannot reach https://key@example.org/x')));
      const rejection = getRejection(result);
      expect(rejection).toMatchObject({ code: 'screening-failed', retry: 'after-error' });
      expect(rejection.message).not.toContain('key@');
    });

    describe('of the operator', () => {
      const [alice, bob] = [EthAddress.random().toString(), EthAddress.random().toString()];
      let service: FakeScreeningService;

      beforeEach(async () => {
        service = await FakeScreeningService.start();
      });

      afterEach(async () => {
        jest.restoreAllMocks();
        await service.stop();
      });

      type Checks = { denylist?: Hex[]; hasService?: boolean; maxAddresses?: number };

      const makeScreener = (
        method: 'simulateV1' | 'trace',
        { denylist, hasService = false, maxAddresses = 20 }: Checks,
        rpcUrls = [rpcUrl],
        maxGas?: bigint,
      ) =>
        new CallScreener({
          maxAddresses,
          denylist: denylist && new Set(denylist),
          service: hasService
            ? new ScreeningService({ url: new SecretValue(service.url) }, new DateProvider(), {
                maxAnswersPerRequest: 100,
                retryDelayMs: 1,
              })
            : undefined,
          tracer: method === 'trace' ? new CallTracer({ rpcUrls, maxGas }) : undefined,
        });

      /** A request to a target that sends ETH to one address, and calls another without a trace in the logs. */
      const addTransfer = async () => {
        const target = await deployCode(concatHex([callCode(alice, { value: 1 }), callCode(bob)]));
        await cheatCodes.setBalance(target, 100n);
        await cheatCodes.evmMine();
        return addRequest(makePayload({ target }));
      };

      const screen = (screener: CallScreener, candidate: RelayCandidate) => {
        simulator = new RelayCallSimulator(screener);
        return simulate(candidate);
      };

      describe.each(['simulateV1', 'trace'] as const)('with the addresses of %s', method => {
        it('screens an atomic call including its settlement', async () => {
          await setVaultFunds(l1, 10n ** 27n);
          assembler = new RelayCallAssembler(
            chain,
            payee,
            { ...deployment, rollupAddress: contracts.rollup },
            { atomicExecutionEnabled: true },
          );
          const candidate = addRequest(makePayload({ flags: RelayFlag.REQUIRE_PROVEN }));
          await proveOnL1();
          expect((await assemble(candidate)).mode).toBe('execute-and-settle');
          const checks = { denylist: [contracts.vault.toString()] };
          expect(getRejection(await screen(makeScreener(method, checks), candidate)).code).toBe('screened-out');
          const prepared = getValue(await screen(makeScreener(method, { hasService: true }), candidate));
          await send(prepared);
        });

        it('accepts a call if the list and the service do, after asking about each address once', async () => {
          const candidate = await addTransfer();
          const checks = { denylist: [EthAddress.random().toString()], hasService: true };
          const prepared = getValue(await screen(makeScreener(method, checks), candidate));
          const { asked } = service;
          expect(new Set(asked).size).toEqual(asked.length);
          expect(asked).toEqual(expect.arrayContaining([candidate.payload.target.toString(), alice, executor]));
          expect(asked.includes(bob)).toBe(method === 'trace');
          await send(prepared);
        });

        it('refuses a call for an address in the list, and tells the service nothing', async () => {
          const candidate = await addTransfer();
          const screener = makeScreener(method, { denylist: [alice], hasService: true });
          const rejection = getRejection(await screen(screener, candidate));
          expect(rejection).toMatchObject({ code: 'screened-out', retry: 'new-state' });
          expect(rejection.message).toContain(alice);
          expect(service.requests).toEqual([]);
        });

        it('refuses a request for good if its target is in the list', async () => {
          const candidate = await addTransfer();
          const denylist = [candidate.payload.target.toString()];
          const screener = makeScreener(method, { denylist, hasService: true });
          expect(getRejection(await screen(screener, candidate))).toMatchObject({
            code: 'screened-out',
            retry: 'never',
          });
          expect(service.requests).toEqual([]);
        });

        it('refuses what the service refuses, even if it is not in the list', async () => {
          const candidate = await addTransfer();
          const checks = { denylist: [EthAddress.random().toString()], hasService: true };
          service.refused.add(alice);
          expect(getRejection(await screen(makeScreener(method, checks), candidate))).toMatchObject({
            code: 'screened-out',
            retry: 'new-state',
          });
          service.refused.clear();
          service.refused.add(candidate.payload.target.toString());
          expect(getRejection(await screen(makeScreener(method, checks), candidate))).toMatchObject({
            code: 'screened-out',
            retry: 'never',
          });
        });

        it('does not use a call if the service fails, even if the list has nothing against it', async () => {
          const candidate = await addTransfer();
          const checks = { denylist: [EthAddress.random().toString()], hasService: true };
          service.respond = res => res.writeHead(500).end(service.url);
          const rejection = getRejection(await screen(makeScreener(method, checks), candidate));
          expect(rejection).toMatchObject({ code: 'screening-failed', retry: 'after-error' });
          expect(JSON.stringify(rejection)).not.toContain(FakeScreeningService.URL_SECRET);
        });

        it('refuses a call with too many addresses, and tells the service nothing', async () => {
          const target = await deployCode(
            concatHex(times(30, () => callCode(EthAddress.random().toString(), { value: 1 }))),
          );
          await cheatCodes.setBalance(target, 100n);
          await cheatCodes.evmMine();
          const { payload } = addRequest(makePayload({ target }));
          const overhead = { maxArgsLen: 4096, fixedArgsLength: 32, flags: 0, messageCount: 0 };
          const candidate = addRequest(payload, [], {
            maxTotalGasLimit: computeMaxTotalGasLimit(overhead, 10_000_000),
          });
          const rejection = getRejection(await screen(makeScreener(method, { hasService: true }), candidate));
          expect(rejection).toMatchObject({ code: 'screened-out', retry: 'new-state' });
          expect(service.requests).toEqual([]);
          const screener = makeScreener(method, { hasService: true, maxAddresses: 50 });
          expect((await screen(screener, candidate)).status).toEqual('ok');
        });

        it('looks again at a call whose target does something else in another block', async () => {
          // Sends ETH to the address in its first slot.
          const target = await deployCode('0x5f5f5f5f60015f545af15000');
          await cheatCodes.setBalance(target, 100n);
          await cheatCodes.store(target, 0n, BigInt(bob));
          await cheatCodes.evmMine();
          const candidate = addRequest(makePayload({ target }));
          const screener = makeScreener(method, { denylist: [alice], hasService: true });
          getValue(await screen(screener, candidate));

          await cheatCodes.store(target, 0n, BigInt(alice));
          await cheatCodes.evmMine();
          expect(getRejection(await screen(screener, candidate))).toMatchObject({ code: 'screened-out' });

          await cheatCodes.store(target, 0n, BigInt(bob));
          await cheatCodes.evmMine();
          expect((await screen(screener, candidate)).status).toEqual('ok');
        });
      });

      it('finds an address that is called in silence only with a trace', async () => {
        const candidate = await addTransfer();
        const denylist = [bob];
        expect((await screen(makeScreener('simulateV1', { denylist }), candidate)).status).toEqual('ok');
        expect(getRejection(await screen(makeScreener('trace', { denylist }), candidate))).toMatchObject({
          code: 'screened-out',
        });
      });

      it('finds the address whose code runs in an account only with a trace', async () => {
        const implementation = await deployCode(callCode(alice));
        const target = await deployCode(concatHex(['0xef0100', implementation.toString()]));
        await cheatCodes.evmMine();
        const candidate = addRequest(makePayload({ target }));
        const denylist = [implementation.toString()];
        expect((await screen(makeScreener('simulateV1', { denylist }), candidate)).status).toEqual('ok');
        expect(getRejection(await screen(makeScreener('trace', { denylist }), candidate))).toMatchObject({
          code: 'screened-out',
          retry: 'new-state',
        });
      });

      it('does not use the addresses of the simulation if there are no traces', async () => {
        const candidate = await addTransfer();
        const node = await startRecordingRpcServer();
        try {
          const screener = makeScreener('trace', { denylist: [EthAddress.random().toString()] }, [node.url]);
          expect(getRejection(await screen(screener, candidate))).toMatchObject({
            code: 'screening-failed',
            retry: 'after-error',
          });
        } finally {
          await node.close();
        }
      });

      it('counts the target in the limit of addresses, although it left no log', async () => {
        const candidate = addRequest(makePayload({ target: await deployCode('0x00') }));
        // The executor is the other one.
        const refused = await screen(makeScreener('simulateV1', { hasService: true, maxAddresses: 1 }), candidate);
        expect(getRejection(refused)).toMatchObject({ code: 'screened-out', retry: 'new-state' });
        expect(service.requests).toEqual([]);
        const accepted = await screen(makeScreener('simulateV1', { hasService: true, maxAddresses: 2 }), candidate);
        expect(accepted.status).toEqual('ok');
      });

      it('blames the call, and not the RPC, if it works in the simulation and fails in the trace', async () => {
        const candidate = await addTransfer();
        const node = await startRecordingRpcServer({
          answer: async () => {
            const { method, params } = node.requests.at(-1)!;
            const result = await cheatCodes.rpcCall<object>(method, params);
            if (method !== 'debug_traceCall') {
              return result;
            }
            const [{ to }, , { tracer }] = params as [{ to: Hex }, unknown, { tracer: string }];
            const isTraceOfCall = tracer === 'callTracer' && isAddressEqual(to, executor);
            return isTraceOfCall ? { ...result, error: 'execution reverted' } : result;
          },
        });
        try {
          const screener = makeScreener('trace', { hasService: true }, [node.url, rpcUrl]);
          expect(getRejection(await screen(screener, candidate))).toMatchObject({
            code: 'screened-out',
            retry: 'new-state',
          });
          expect(service.requests).toEqual([]);
        } finally {
          await node.close();
        }
      });

      it('blames the sender, and not the RPC, if it has nothing left after the call', async () => {
        const call = await assemble(await addTransfer());
        const simulateBlocks = publicClient.simulateBlocks.bind(publicClient);
        // As a client that runs a call from a sender that cannot pay for it.
        jest.spyOn(publicClient, 'simulateBlocks').mockImplementation(async params => {
          const blocks = await simulateBlocks(params);
          Object.assign(blocks[0].calls[1], { status: 'failure', logs: [] });
          return blocks;
        });
        simulator = new RelayCallSimulator(makeScreener('simulateV1', { hasService: true }));
        expect(getRejection(await simulator.simulate(call, sender, FEES))).toMatchObject({
          code: 'insufficient-funds',
          retry: 'new-state',
        });
      });

      it('refuses for good a request with too much gas for a trace, and for now one with calls that are too long', async () => {
        const denylist = [EthAddress.random().toString()];
        const screener = makeScreener('trace', { denylist }, [rpcUrl], 100_000n);
        expect(getRejection(await screen(screener, await addTransfer()))).toMatchObject({
          code: 'screened-out',
          retry: 'never',
        });

        const target = await deployCode('0x5f5f6103e85f5f305af100');
        const candidate = addRequest(makePayload({ target }));
        expect(getRejection(await screen(makeScreener('trace', { denylist }), candidate))).toMatchObject({
          code: 'screened-out',
          retry: 'new-state',
        });
      });
    });
  });
});
