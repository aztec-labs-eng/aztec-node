import { getPublicClient } from '@aztec-labs/ethereum/client';
import {
  type Anvil,
  EthCheatCodes,
  type RecordingRpcServer,
  RpcErrorAnswer,
  describeAcrossL1Forks,
  isAmsterdamTestRun,
  startAnvil,
  startRecordingRpcServer,
} from '@aztec-labs/ethereum/test';
import type { ViemPublicClient } from '@aztec-labs/ethereum/types';
import { times } from '@aztec-labs/foundation/collection';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { Buffer } from 'buffer';
import { type Server, createServer } from 'http';
import type { AddressInfo } from 'net';
import { type Hex, concat, numberToHex, padHex, parseGwei } from 'viem';
import { foundry } from 'viem/chains';

import { CallParticipants } from './call-participants.js';
import {
  CallTracer,
  type CallTracerConfig,
  TraceError,
  TraceGasLimitError,
  TraceTooLargeError,
} from './call-tracer.js';
import { CanonicalL1State, type RelayTransaction } from './l1-state.js';
import {
  TRANSFER_BATCH_TOPIC,
  TRANSFER_SINGLE_TOPIC,
  TRANSFER_TOPIC,
  callCode,
  createCode,
  delegateCallCode,
  logCode,
  selfDestructCode,
} from './test/bytecode.js';
import { makeRawContract } from './test/raw_contract.js';

/** The first account of anvil. */
const SENDER: Hex = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const MAX = 100;

const randomAddress = () => EthAddress.random().toString();
const toWord = (value: Hex) => padHex(value, { size: 32 });

/** What the tests change in the requests and the answers of the L1 RPC. */
type SimulationParams = { traceTransfers?: boolean };
type SimulatedBlock = { calls: { logs?: unknown }[] };
type TraceParams = [{ to: Hex }, unknown, { tracer: string; tracerConfig?: object; blockOverrides?: object }];

/** The code of the contracts that both methods look at, and who takes part in a call to it. */
type Scenario = {
  name: string;
  makeCode: (helper: Hex) => Hex;
  /** Code of a contract at the address of the helper. */
  helperCode?: Hex;
  /** Whom any method has to find, besides the target. */
  participants?: Hex[];
  /** Whom only a trace shows. */
  silent?: Hex[] | ((helper: Hex) => Hex[]);
};

describeAcrossL1Forks('addresses that take part in an L1 call', () => {
  let anvil: Anvil;
  let rpcUrl: string;
  let client: ViemPublicClient;
  let cheatCodes: EthCheatCodes;
  let debugRpc: RecordingRpcServer | undefined;

  const rollup = EthAddress.random();
  const contracts = { vault: EthAddress.random(), rollup, outbox: EthAddress.random() };

  beforeAll(async () => {
    ({ anvil, rpcUrl } = await startAnvil({ port: 0 }));
    client = getPublicClient({ l1RpcUrls: [rpcUrl], l1ChainId: foundry.id });
    cheatCodes = new EthCheatCodes([rpcUrl], new DateProvider());
    // Has the price of the fee asset, which is all that a state reads from it.
    await cheatCodes.etch(rollup, makeRawContract('success', numberToHex(1, { size: 32 })));
    await cheatCodes.mine(2);
  });

  afterEach(async () => {
    await debugRpc?.close();
    debugRpc = undefined;
  });

  afterAll(async () => {
    await anvil?.stop();
  });

  const deploy = async (code: Hex, balance = 10n) => {
    const address = EthAddress.random();
    await cheatCodes.etch(address, code);
    await cheatCodes.setBalance(address, balance);
    return address.toString();
  };

  /** Returns the state with all that was deployed. */
  const getState = async () => {
    await cheatCodes.evmMine();
    return CanonicalL1State.latest(client, contracts, 12);
  };

  const makeTx = (to: Hex, gasLimit = 1_000_000n): RelayTransaction => ({
    sender: SENDER,
    to,
    data: '0x',
    gasLimit,
    maxFeePerGas: parseGwei('100'),
    maxPriorityFeePerGas: 1n,
  });

  const makeTracer = (config: Partial<CallTracerConfig> = {}) => new CallTracer({ rpcUrls: [rpcUrl], ...config });

  const simulate = async (to: Hex, state: CanonicalL1State) => {
    const { status, logs } = await state.simulate(makeTx(to), { traceTransfers: true });
    expect(status).toEqual('success');
    const participants = new CallParticipants(MAX);
    logs.forEach(log => participants.addLog(log));
    return participants;
  };

  const [alice, bob, carol, dave] = times(4, randomAddress);
  const one = numberToHex(1, { size: 32 });
  const [aliceWord, bobWord, carolWord] = [alice, bob, carol].map(toWord);
  const delegateTo = (address: Hex) => concat(['0xef0100', address]);
  const erc20 = logCode([TRANSFER_TOPIC, aliceWord, bobWord], [one]);

  const scenarios: Scenario[] = [
    { name: 'a transfer of ETH', makeCode: () => callCode(alice, { value: 1 }), participants: [alice] },
    { name: 'an ERC-20 transfer', makeCode: () => erc20, participants: [alice, bob] },
    {
      name: 'an ERC-721 transfer',
      makeCode: () => logCode([TRANSFER_TOPIC, aliceWord, bobWord, one]),
      participants: [alice, bob],
    },
    {
      name: 'an ERC-1155 transfer',
      makeCode: () => logCode([TRANSFER_SINGLE_TOPIC, carolWord, aliceWord, bobWord], [one, one]),
      participants: [alice, bob],
    },
    {
      name: 'an ERC-1155 batch',
      makeCode: () => logCode([TRANSFER_BATCH_TOPIC, carolWord, aliceWord, bobWord], [one, one, one, one]),
      participants: [alice, bob],
    },
    { name: 'a silent call', makeCode: () => callCode(alice), silent: [alice] },
    {
      name: 'a transfer in a nested call',
      makeCode: helper => callCode(helper),
      helperCode: concat([erc20, callCode(carol, { value: 1 }), callCode(dave)]),
      participants: [alice, bob, carol],
      silent: [dave],
    },
    {
      name: 'a delegate call',
      makeCode: helper => delegateCallCode(helper),
      helperCode: erc20,
      participants: [alice, bob],
      silent: helper => [helper],
    },
    {
      name: 'a contract that pays with its destruction',
      makeCode: helper => callCode(helper),
      helperCode: selfDestructCode(alice),
      participants: [alice],
    },
    {
      name: 'transfers next to odd logs',
      makeCode: () =>
        concat([
          logCode([], [], 7),
          logCode([TRANSFER_TOPIC], [], 31),
          logCode([TRANSFER_SINGLE_TOPIC, one]),
          erc20,
          logCode([one, one, one, one]),
        ]),
      participants: [alice, bob],
    },
  ];

  it.each(scenarios)('are found in $name', async ({ makeCode, helperCode, participants = [], silent = [] }) => {
    const helper = await deploy(helperCode ?? '0x00');
    const target = await deploy(makeCode(helper));
    const state = await getState();
    const simulated = await simulate(target, state);
    const { participants: traced, callees } = await makeTracer().trace(makeTx(target), state, MAX);

    for (const address of participants) {
      expect(simulated.has(address)).toBe(true);
      expect(traced.has(address)).toBe(true);
    }
    expect(traced.has(target)).toBe(true);
    expect(traced.has(SENDER)).toBe(true);
    for (const address of typeof silent === 'function' ? silent(helper) : silent) {
      expect(simulated.has(address)).toBe(false);
      expect(traced.has(address)).toBe(true);
    }
    expect(callees.every(callee => traced.has(callee as Hex))).toBe(true);
  });

  it('are found in a trace of a contract that is created, and in what its constructor calls', async () => {
    // The address goes in the code of the constructor, which has to fit in a word.
    const target = await deploy(createCode(concat(['0x5f5f5f5f5f73', alice, '0x5af1'])));
    const { participants, callees } = await makeTracer().trace(makeTx(target), await getState(), MAX);
    expect(participants.has(alice)).toBe(true);
    expect(callees).toHaveLength(1);
  });

  it('are found in a trace of calls that fail', async () => {
    const helper = await deploy(concat([callCode(alice), '0x5f5ffd']));
    const target = await deploy(concat([callCode(helper), callCode(bob, { value: 100 })]));
    const { participants } = await makeTracer().trace(makeTx(target), await getState(), MAX);
    expect([alice, bob].every(address => participants.has(address))).toBe(true);
  });

  it('are limited, whatever the target does', async () => {
    const target = await deploy(concat(times(20, () => callCode(randomAddress(), { value: 1 }))), 1000n);
    const state = await getState();
    const { participants } = await makeTracer().trace(makeTx(target), state, 5);
    expect(participants.isOverLimit).toBe(true);
    expect(participants.toArray().length).toBeLessThan(10);
  });

  describe('in a simulation', () => {
    const answerWith = async (
      change: (request: SimulationParams) => void,
      after: (block: SimulatedBlock) => void = () => {},
    ) => {
      const node = await startRecordingRpcServer({
        answer: async method => {
          const { params } = node.requests.at(-1)!;
          if (method === 'eth_simulateV1') {
            change(params[0] as SimulationParams);
          }
          const result = await cheatCodes.rpcCall<SimulatedBlock[]>(method, params);
          if (method === 'eth_simulateV1') {
            after(result[0]);
          }
          return result;
        },
      });
      debugRpc = node;
      const nodeClient = getPublicClient({ l1RpcUrls: [node.url], l1ChainId: foundry.id });
      return CanonicalL1State.latest(nodeClient, contracts, 12);
    };

    it('are not taken from an RPC that ignores the transfers of ETH', async () => {
      if (isAmsterdamTestRun()) {
        // The protocol itself has a log for each transfer.
        return;
      }
      const target = await deploy(callCode(alice, { value: 1 }));
      await getState();
      const state = await answerWith(request => delete request.traceTransfers);
      const unsupported = { code: 'simulation-unsupported', retry: 'after-error' };
      await expect(state.simulate(makeTx(target), { traceTransfers: true })).rejects.toMatchObject(unsupported);
      await expect(state.checkSimulation({ traceTransfers: true })).rejects.toMatchObject(unsupported);
      // Without screening, they do not matter.
      expect(await state.simulate(makeTx(target))).toMatchObject({ status: 'success' });
      await state.checkSimulation({ traceTransfers: false });
    });

    it('are not taken from an RPC that leaves out the logs', async () => {
      const target = await deploy('0x00');
      await getState();
      const state = await answerWith(
        () => {},
        block => block.calls.forEach(call => delete call.logs),
      );
      const unsupported = { code: 'simulation-unsupported' };
      await expect(state.simulate(makeTx(target), { traceTransfers: true })).rejects.toMatchObject(unsupported);
      await expect(state.checkSimulation({ traceTransfers: false })).rejects.toMatchObject(unsupported);
    });

    it('can be had from a complete RPC', async () => {
      await (await getState()).checkSimulation({ traceTransfers: true });
    });

    it('do not include those of the check that goes with it, which the target cannot see', async () => {
      const target = await deploy('0x00');
      const simulated = await simulate(target, await getState());
      expect(simulated.toArray()).toEqual([]);
    });
  });

  describe('in a trace', () => {
    const API_KEY = 'debug-api-key';

    /** An RPC that answers as anvil, except for what a test changes. */
    const startDebugRpc = async (change: (params: TraceParams, forward: () => Promise<unknown>) => unknown) => {
      debugRpc = await startRecordingRpcServer({
        answer: () => {
          const { params, method } = debugRpc!.requests.at(-1)!;
          const forward = () => cheatCodes.rpcCall(method, params);
          return method === 'debug_traceCall' ? change(params as TraceParams, forward) : forward();
        },
      });
      return `${debugRpc.url}/${API_KEY}`;
    };

    const isTrace = ([, , options]: TraceParams | [Hex, unknown, undefined?]) => options?.tracer === 'callTracer';
    const countTraces = (to: Hex) =>
      debugRpc!.requests.filter(({ params }) => isTrace(params as TraceParams) && (params as TraceParams)[0].to === to)
        .length;

    it.each([
      {
        name: 'does not have the method',
        change: () => Promise.reject(new RpcErrorAnswer(-32601, `no method at ${API_KEY}`)),
      },
      {
        name: 'does not take the tracer',
        change: ([, , options]: TraceParams, forward: () => Promise<unknown>) =>
          options.tracer === 'callTracer' ? Promise.reject(new Error('tracer not found')) : forward(),
      },
      {
        name: 'leaves out the logs',
        change: (params: TraceParams, forward: () => Promise<unknown>) => {
          delete params[2].tracerConfig;
          return forward();
        },
      },
      {
        name: 'leaves out the nested calls',
        change: (params: TraceParams, forward: () => Promise<unknown>) => {
          Object.assign(params[2], isTrace(params) ? { tracerConfig: { withLog: true, onlyTopCall: true } } : {});
          return forward();
        },
      },
      {
        name: 'ignores the overrides of the block',
        change: (params: TraceParams, forward: () => Promise<unknown>) => {
          delete params[2].blockOverrides;
          return forward();
        },
      },
      {
        name: 'ignores the hash of the block',
        change: (params: TraceParams, forward: () => Promise<unknown>) => {
          params[1] = 'latest';
          return forward();
        },
      },
      { name: 'answers something else', change: () => Promise.resolve('0x') },
      { name: 'answers nothing', change: () => Promise.resolve(null) },
    ])('are not taken from an RPC that $name', async ({ change }) => {
      const target = await deploy('0x00');
      const state = await getState();
      const tracer = makeTracer({ rpcUrls: [await startDebugRpc(change)] });
      for (const attempt of [tracer.check(state), tracer.trace(makeTx(target), state, MAX)]) {
        const err = await attempt.then(
          () => undefined,
          err => err,
        );
        expect(err).toBeInstanceOf(TraceError);
        expect(`${err.message} ${err.stack}`).not.toMatch(/debug-api-key|127\.0\.0\.1/);
      }
      // It never got to see the transaction.
      expect(countTraces(target)).toEqual(0);
    });

    it('come from the next RPC if one fails, which is not asked again for the same call', async () => {
      const target = await deploy(callCode(alice));
      const state = await getState();
      const url = await startDebugRpc((params, forward) =>
        params[0].to === target && isTrace(params) ? Promise.reject(new Error('out of memory')) : forward(),
      );
      const { participants } = await makeTracer({ rpcUrls: [url, rpcUrl] }).trace(makeTx(target), state, MAX);
      expect(participants.has(alice)).toBe(true);
      expect(countTraces(target)).toEqual(1);
    });

    it('come from the RPC that worked, without asking again one that did not', async () => {
      const target = await deploy(callCode(alice));
      const state = await getState();
      const url = await startDebugRpc(() => Promise.reject(new Error('no traces')));
      const tracer = makeTracer({ rpcUrls: [url, rpcUrl] });
      await tracer.check(state);
      const { length } = debugRpc!.requests;
      const { participants } = await tracer.trace(makeTx(target), state, MAX);
      expect(participants.has(alice)).toBe(true);
      expect(debugRpc!.requests).toHaveLength(length);
    });

    it('are not taken from the trace of another transaction', async () => {
      const [target, other] = [await deploy(callCode(alice)), await deploy('0x00')];
      const state = await getState();
      const url = await startDebugRpc((params, forward) => {
        params[0].to = params[0].to === target ? other : params[0].to;
        return forward();
      });
      await expect(makeTracer({ rpcUrls: [url] }).trace(makeTx(target), state, MAX)).rejects.toThrow(TraceError);
    });

    it('include the one whose code runs in an account that delegates to it, however it is called', async () => {
      const [first, second, third] = [await deploy('0x00'), await deploy(callCode(alice)), await deploy(callCode(bob))];
      const [byFirst, bySecond, byThird] = [
        await deploy(delegateTo(first)),
        await deploy(delegateTo(second)),
        await deploy(delegateTo(third)),
      ];
      const middle = await deploy(delegateCallCode(byThird));
      const target = await deploy(concat([callCode(byFirst), callCode(bySecond), callCode(middle)]));
      const state = await getState();
      const { participants } = await makeTracer().trace(makeTx(target), state, MAX);
      expect([first, second, third, alice, bob].filter(address => !participants.has(address))).toEqual([]);

      // The one that the transaction calls can be one too.
      const direct = await makeTracer().trace(makeTx(bySecond), state, MAX);
      expect(direct.participants.has(second)).toBe(true);
    });

    it('do not include the end of a chain of delegations, whose code does not run', async () => {
      const implementation = await deploy(callCode(alice));
      const account = await deploy(delegateTo(implementation));
      const target = await deploy(callCode(await deploy(delegateTo(account))));
      const { participants } = await makeTracer().trace(makeTx(target), await getState(), MAX);
      expect(participants.has(account)).toBe(true);
      expect(participants.has(alice)).toBe(false);
      expect(participants.has(implementation)).toBe(false);
    });

    it('include those of delegations in their limit', async () => {
      const target = await deploy(callCode(await deploy(delegateTo(alice))));
      const state = await getState();
      // The sender, the target, the account and whom it delegates to.
      for (const [max, isOverLimit] of [
        [3, true],
        [4, false],
      ] as const) {
        const { participants } = await makeTracer().trace(makeTx(target), state, max);
        expect(participants.isOverLimit).toBe(isOverLimit);
      }
    });

    it.each<[string, (params: [Hex, unknown], forward: () => Promise<unknown>) => unknown]>([
      ['does not give the code of accounts', () => Promise.reject(new Error('no code'))],
      ['gives something else', () => 1],
      ['never finds code', () => '0x'],
      [
        'gives the code of another block',
        (params, forward) => {
          params[1] = 'latest';
          return forward();
        },
      ],
    ])('are not taken from an RPC that %s', async (_, changeCode) => {
      const target = await deploy('0x00');
      const state = await getState();
      debugRpc = await startRecordingRpcServer({
        answer: () => {
          const { params, method } = debugRpc!.requests.at(-1)!;
          const forward = () => cheatCodes.rpcCall(method, params);
          return method === 'eth_getCode' ? changeCode(params as [Hex, unknown], forward) : forward();
        },
      });
      const tracer = makeTracer({ rpcUrls: [debugRpc.url] });
      await expect(tracer.trace(makeTx(target), state, MAX)).rejects.toThrow(TraceError);
    });

    it.each([
      ['before the others', (calls: unknown[]) => [null, ...calls]],
      ['after the others', (calls: unknown[]) => [...calls, null]],
    ])('are not taken from a trace with a call that is not one, %s', async (_, change) => {
      const helper = await deploy(callCode(alice));
      const target = await deploy(callCode(helper));
      const state = await getState();
      const url = await startDebugRpc(async (params, forward) => {
        const result = (await forward()) as { calls: { calls: unknown[] }[] };
        if (params[0].to !== target || !isTrace(params)) {
          return result;
        }
        const [call] = result.calls;
        return { ...result, calls: [{ ...call, calls: change(call.calls) }] };
      });
      await expect(makeTracer({ rpcUrls: [url] }).trace(makeTx(target), state, MAX)).rejects.toThrow(TraceError);
    });

    describe('from a server that changes what anvil answers', () => {
      type Reply = { status: number; body: { id: unknown; result?: unknown; error?: unknown } };
      let server: Server;
      let change: (reply: Reply) => Reply;

      beforeEach(async () => {
        server = createServer((req, res) => {
          void (async () => {
            const chunks: Buffer[] = await req.toArray();
            const headers = { 'content-type': 'application/json' };
            const response = await fetch(rpcUrl, { method: 'POST', headers, body: Buffer.concat(chunks) });
            const { status, body } = change({ status: response.status, body: await response.json() });
            res.writeHead(status, headers).end(JSON.stringify(body));
          })();
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      });

      afterEach(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      });

      const trace = async (target: Hex, changeTrace: typeof change) => {
        const state = await getState();
        const { port } = server.address() as AddressInfo;
        const tracer = makeTracer({ rpcUrls: [`http://127.0.0.1:${port}`] });
        change = reply => reply;
        await tracer.check(state);
        change = changeTrace;
        return tracer.trace(makeTx(target), state, MAX);
      };

      it.each<[string, typeof change]>([
        ['with an HTTP status of failure', reply => ({ ...reply, status: 500 })],
        ['for another request', ({ status, body }) => ({ status, body: { ...body, id: 'other' } })],
        ['without a request', ({ status, body }) => ({ status, body: { ...body, id: undefined } })],
      ])('are not taken from a result %s', async (_, changeTrace) => {
        const target = await deploy(callCode(alice));
        await expect(trace(target, changeTrace)).rejects.toThrow(TraceError);
      });

      it('are not looked for if an error with any HTTP status says that the calls are too long', async () => {
        const target = await deploy('0x00');
        const error = { code: -32000, message: 'RELAY_TRACE_TOO_LARGE' };
        await expect(trace(target, ({ body: { id } }) => ({ status: 400, body: { id, error } }))).rejects.toThrow(
          TraceTooLargeError,
        );
      });
    });

    it('are not taken from a block that L1 does not have', async () => {
      const target = await deploy('0x00');
      const state = await getState();
      const tracer = makeTracer();
      await tracer.check(state);
      const unknown = { nextBlock: state.nextBlock, block: { ...state.block, hash: numberToHex(1, { size: 32 }) } };
      await expect(tracer.trace(makeTx(target), unknown, MAX)).rejects.toThrow(TraceError);
    });

    it('are given up in time', async () => {
      const target = await deploy('0x00');
      const state = await getState();
      const tracer = new CallTracer({ rpcUrls: [await startDebugRpc(() => new Promise(() => {}))] }, 300);
      await expect(tracer.trace(makeTx(target), state, MAX)).rejects.toThrow(/in 300ms/);
      const stopping = new AbortController();
      const trace = tracer.trace(makeTx(target), state, MAX, stopping.signal);
      stopping.abort(new Error('Stopping'));
      await expect(trace).rejects.toThrow('Stopping');
    });

    describe('of a hostile target', () => {
      // Each would take the L1 client some 100 times the memory of the input.
      it.each([
        {
          name: 'calls with long inputs',
          makeCode: () => concat(times(40, () => callCode(alice, { inputSize: 400_000 }))),
        },
        {
          name: 'calls inside each other',
          // Calls itself with all of the gas and 1000 bytes.
          makeCode: (): Hex => '0x5f5f6103e85f5f305af100',
        },
      ])('are not looked for if it makes $name', async ({ makeCode }) => {
        const target = await deploy(makeCode());
        const state = await getState();
        const url = await startDebugRpc((_params, forward) => forward());
        // Another RPC would have the same problem, so it is not asked.
        const tracer = makeTracer({ rpcUrls: [url, 'http://127.0.0.1:1'] });
        await expect(tracer.trace(makeTx(target, 16_000_000n), state, MAX)).rejects.toThrow(TraceTooLargeError);
        expect(countTraces(target)).toEqual(0);
      });

      it('are found under many calls that are not too long', async () => {
        const nested = await deploy(callCode(alice));
        const target = await deploy(concat([...times(50, () => callCode(nested, { inputSize: 1000 })), callCode(bob)]));
        const { participants } = await makeTracer().trace(makeTx(target, 5_000_000n), await getState(), MAX);
        expect([alice, bob].every(address => participants.has(address))).toBe(true);
      });

      it('are only looked for up to a limit of gas, if that is what the operator chose', async () => {
        const target = await deploy(callCode(alice));
        const state = await getState();
        const url = await startDebugRpc((params, forward) =>
          isTrace(params) ? forward() : Promise.reject(new Error('no JavaScript here')),
        );
        const tracer = makeTracer({ rpcUrls: [url], maxGas: 200_000n });
        await expect(tracer.trace(makeTx(target, 200_001n), state, MAX)).rejects.toThrow(TraceGasLimitError);
        expect(debugRpc!.requests).toEqual([]);
        const { participants } = await tracer.trace(makeTx(target, 200_000n), state, MAX);
        expect(participants.has(alice)).toBe(true);
        // Without the limit, there is no trace.
        await expect(makeTracer({ rpcUrls: [url] }).trace(makeTx(target), state, MAX)).rejects.toThrow(TraceError);
      });
    });
  });
});
