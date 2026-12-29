import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { RELAY_VAULT_ABI } from '@aztec-labs/relay-lib';
import { Buffer } from 'buffer';
import { type ServerResponse, createServer } from 'http';
import type { AddressInfo } from 'net';
import { type Hex, encodeFunctionData, numberToHex, padHex, toFunctionSelector } from 'viem';

import { isSimulationProbe, makeProbeAnswer } from './probe_answer.js';

const BINDINGS = ['ROLLUP', 'VERSION', 'LEDGER', 'INBOX', 'OUTBOX', 'AZTEC', 'GOVERNANCE'] as const;

/** What each getter of a vault returns: data, a revert, or nothing if undefined. */
export type VaultBindings = Record<(typeof BINDINGS)[number], Hex | 'revert' | undefined>;

type SimulationParams = {
  blockStateCalls: [{ blockOverrides: { time: Hex; baseFeePerGas: Hex }; calls: { to?: Hex }[] }];
};
type RpcRequest = { id: number; method: string; params?: [{ to: Hex; data: Hex }] | [SimulationParams] | [Hex] };
type RpcResponse = { result: unknown } | { error: { code: number; message: string } };

const EXECUTOR_SELECTOR = encodeFunctionData({
  abi: RELAY_VAULT_ABI,
  functionName: 'getExecutionAuthority',
  args: [0],
}).slice(0, 10);
const EXECUTOR = 0xe0n;

/** JSON-RPC server that answers the calls that a relayer makes to L1 and to its remote signer. */
export class FakeRpcServer {
  /** Is in the URL, as that of an RPC provider would be. */
  public static readonly API_KEY = 'secret-api-key';

  /** Accounts that the remote signer holds. */
  public accounts: string[] = [];
  /** Answers with an HTTP error that mentions the path of the URL, as some servers do. */
  public failing = false;
  /** Does not answer. */
  public hanging = false;
  /** Whether it has `eth_simulateV1`. */
  public canSimulate = true;

  private readonly contracts = new Map<string, VaultBindings>();
  private requestCount = 0;
  private port = 0;
  private readonly server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk)).on('end', () => this.respond(Buffer.concat(chunks).toString(), res));
  });

  public static async start(): Promise<FakeRpcServer> {
    const server = new FakeRpcServer();
    await new Promise<void>(resolve => server.server.listen(0, '127.0.0.1', resolve));
    server.port = (server.server.address() as AddressInfo).port;
    return server;
  }

  public get url(): string {
    return `http://127.0.0.1:${this.port}/${FakeRpcServer.API_KEY}`;
  }

  public setContract(address: EthAddress, bindings: VaultBindings): void {
    this.contracts.set(address.toString(), bindings);
  }

  /** Waits for a request and returns whether there was one. */
  public async nextRequest(timeoutMs: number): Promise<boolean> {
    const { requestCount } = this;
    try {
      return await retryUntil(() => this.requestCount > requestCount, 'request', timeoutMs / 1000, 0.05);
    } catch {
      return false;
    }
  }

  public async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }

  private respond(body: string, res: ServerResponse): void {
    this.requestCount++;
    if (this.hanging) {
      return;
    }
    if (this.failing) {
      res.writeHead(503).end(`Cannot POST /${FakeRpcServer.API_KEY}`);
      return;
    }
    const request: RpcRequest = JSON.parse(body);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...this.handle(request) }));
  }

  private handle({ method, params }: RpcRequest): RpcResponse {
    const param = params?.[0];
    if (method === 'eth_getBlockByNumber') {
      const gas = { baseFeePerGas: '0x1', gasUsed: '0x0', gasLimit: '0x3938700' };
      return { result: { number: '0x1', hash: padHex('0xb1'), timestamp: '0x1', transactions: [], ...gas } };
    } else if (method === 'eth_getTransactionCount' || method === 'eth_getBalance') {
      return { result: '0x0' };
    }
    if (method === 'eth_simulateV1' && this.canSimulate) {
      return { result: [this.simulateProbe(params![0] as SimulationParams)] };
    } else if (method === 'eth_accounts') {
      return { result: this.accounts };
    } else if (method === 'eth_getCode' && typeof param === 'string') {
      return { result: this.contracts.has(param.toLowerCase()) ? '0x01' : '0x' };
    } else if (method === 'eth_call' && typeof param === 'object' && 'to' in param) {
      return this.call(this.contracts.get(param.to.toLowerCase()), param.data);
    }
    return { error: { code: -32601, message: `Method ${method} not found` } };
  }

  /** Simulates the call with which the relayer checks this, and no other. */
  private simulateProbe({ blockStateCalls: [{ blockOverrides, calls }] }: SimulationParams) {
    if (!isSimulationProbe(calls[0])) {
      throw new Error('Cannot simulate anything else');
    }
    return {
      number: '0x2',
      hash: padHex('0xb2'),
      parentHash: padHex('0xb1'),
      timestamp: blockOverrides.time,
      baseFeePerGas: blockOverrides.baseFeePerGas,
      transactions: [],
      calls: [makeProbeAnswer()],
    };
  }

  private call(contract: VaultBindings | undefined, data: Hex): RpcResponse {
    // What the relayer reads in each block, even if it has nothing to do.
    if (data === toFunctionSelector('getEthPerFeeAsset()')) {
      return { result: numberToHex(10_000_000n, { size: 32 }) };
    } else if (data.startsWith(EXECUTOR_SELECTOR)) {
      return { result: numberToHex(EXECUTOR, { size: 32 }) };
    } else if (data.startsWith(toFunctionSelector('claimable(address)'))) {
      return { result: numberToHex(0n, { size: 32 }) };
    }
    const binding = BINDINGS.find(name => {
      const getter = RELAY_VAULT_ABI.find(item => item.type === 'function' && item.name === name);
      return getter?.type === 'function' && toFunctionSelector(getter) === data;
    });
    const result = binding && contract?.[binding];
    return result === 'revert' ? { error: { code: 3, message: 'execution reverted' } } : { result: result ?? '0x' };
  }
}
