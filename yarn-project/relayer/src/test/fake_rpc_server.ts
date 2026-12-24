import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { RELAY_VAULT_ABI } from '@aztec-labs/relay-lib';
import { Buffer } from 'buffer';
import { type Server, type ServerResponse, createServer } from 'http';
import type { AddressInfo } from 'net';
import { type Hex, toFunctionSelector } from 'viem';

const BINDINGS = ['ROLLUP', 'VERSION', 'LEDGER', 'INBOX', 'OUTBOX', 'AZTEC', 'GOVERNANCE'] as const;

/** What each getter of a vault returns: data, a revert, or nothing if undefined. */
export type VaultBindings = Record<(typeof BINDINGS)[number], Hex | 'revert' | undefined>;

type RpcRequest = { id: number; method: string; params: [{ to: Hex; data: Hex }] | [Hex] };
type RpcResponse = { result: unknown } | { error: { code: number; message: string } };

/** JSON-RPC server that answers the calls that a relayer makes to L1 and to its remote signer. */
export class FakeRpcServer {
  /** Is in the URL, as that of an RPC provider would be. */
  public static readonly API_KEY = 'secret-api-key';

  /** Accounts that the remote signer holds. */
  public accounts: string[] = [];
  /** Answers with an HTTP error. */
  public failing = false;
  /** Does not answer. */
  public hanging = false;

  private readonly contracts = new Map<string, VaultBindings>();
  private requestCount = 0;
  private port = 0;
  private server: Server | undefined;

  public static async start(): Promise<FakeRpcServer> {
    const server = new FakeRpcServer();
    await server.restart();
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

  /** Listens again after a stop, on the same port. */
  public async restart(): Promise<void> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk)).on('end', () => this.respond(Buffer.concat(chunks).toString(), res));
    });
    await new Promise<void>(resolve => server.listen(this.port, '127.0.0.1', resolve));
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  public async stop(): Promise<void> {
    const { server } = this;
    this.server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }

  private respond(body: string, res: ServerResponse): void {
    this.requestCount++;
    if (this.hanging) {
      return;
    }
    if (this.failing) {
      res.writeHead(503).end();
      return;
    }
    const request: RpcRequest = JSON.parse(body);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...this.handle(request) }));
  }

  private handle({ method, params }: RpcRequest): RpcResponse {
    const [param] = params;
    if (method === 'eth_accounts') {
      return { result: this.accounts };
    } else if (method === 'eth_getCode' && typeof param === 'string') {
      return { result: this.contracts.has(param.toLowerCase()) ? '0x01' : '0x' };
    } else if (method === 'eth_call' && typeof param === 'object') {
      return this.call(this.contracts.get(param.to.toLowerCase()), param.data);
    }
    return { error: { code: -32601, message: `Method ${method} not found` } };
  }

  private call(contract: VaultBindings | undefined, data: Hex): RpcResponse {
    const binding = BINDINGS.find(name => {
      const getter = RELAY_VAULT_ABI.find(item => item.type === 'function' && item.name === name);
      return getter?.type === 'function' && toFunctionSelector(getter) === data;
    });
    const result = binding && contract?.[binding];
    return result === 'revert' ? { error: { code: 3, message: 'execution reverted' } } : { result: result ?? '0x' };
  }
}
