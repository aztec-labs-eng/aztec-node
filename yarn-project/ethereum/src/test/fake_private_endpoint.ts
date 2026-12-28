import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { Buffer } from 'buffer';
import { type IncomingHttpHeaders, type ServerResponse, createServer } from 'http';
import type { AddressInfo } from 'net';
import { type Hex, keccak256 } from 'viem';

/** A request that the endpoint received. */
export type PrivateRequest = {
  method: string;
  params: { tx: Hex; maxBlockNumber: Hex; preferences: unknown }[];
  body: string;
  headers: IncomingHttpHeaders;
};

/**
 * What the endpoint does with a transaction:
 * - `includes`: accepts it, and gives it to L1.
 * - `drops`: accepts it, and nothing else.
 * - `refuses`: answers with a JSON-RPC error that repeats the transaction and the URL.
 * - `includes-without-answer`: gives it to L1, and never answers.
 * - `fails`: answers with an HTTP error that is not JSON.
 * - `redirects`: sends the client to `redirectUrl`.
 */
export type PrivateEndpointBehavior =
  | 'includes'
  | 'drops'
  | 'refuses'
  | 'includes-without-answer'
  | 'fails'
  | 'redirects';

/** Private endpoint with the API of Flashbots Protect. */
export class FakePrivateEndpoint {
  /** Is in the URL, as that of a provider would be. */
  public static readonly API_KEY = 'private-api-key';

  public behavior: PrivateEndpointBehavior = 'includes';
  public redirectUrl: string | undefined;
  public readonly requests: PrivateRequest[] = [];
  private received = promiseWithResolvers<void>();

  private readonly server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req
      .on('data', chunk => chunks.push(chunk))
      .on('end', () => {
        const body = Buffer.concat(chunks).toString();
        void this.respond(body, req.headers, res);
      });
  });

  /** @param includeTx - Gives a signed transaction to L1 without the RPC of the node. */
  private constructor(private readonly includeTx: (tx: Hex) => Promise<unknown>) {}

  public static async start(
    includeTx: (tx: Hex) => Promise<unknown> = () => Promise.resolve(),
  ): Promise<FakePrivateEndpoint> {
    const endpoint = new FakePrivateEndpoint(includeTx);
    await new Promise<void>(resolve => endpoint.server.listen(0, '127.0.0.1', resolve));
    return endpoint;
  }

  public get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/${FakePrivateEndpoint.API_KEY}`;
  }

  /** The signed transactions that it received. */
  public get transactions(): Hex[] {
    return this.requests.flatMap(({ params }) => params.map(({ tx }) => tx));
  }

  /** Resolves once it has dealt with a transaction that it does not answer. */
  public get unanswered(): Promise<void> {
    return this.received.promise;
  }

  public async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }

  private async respond(body: string, headers: IncomingHttpHeaders, res: ServerResponse): Promise<void> {
    const { id, method, params } = JSON.parse(body);
    this.requests.push({ method, params, body, headers });
    const tx: Hex = params[0].tx;
    const answer = (content: object) =>
      res.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id, ...content }));

    switch (this.behavior) {
      case 'includes':
        await this.includeTx(tx);
        answer({ result: keccak256(tx) });
        return;
      case 'drops':
        answer({ result: keccak256(tx) });
        return;
      case 'refuses':
        answer({
          error: {
            code: -32000,
            message: `/${FakePrivateEndpoint.API_KEY.toUpperCase()}: no ${tx.toUpperCase()} at ${this.url}`,
          },
        });
        return;
      case 'includes-without-answer':
        await this.includeTx(tx);
        this.received.resolve();
        this.received = promiseWithResolvers<void>();
        return;
      case 'fails':
        res.writeHead(503).end(`Cannot POST /${FakePrivateEndpoint.API_KEY}`);
        return;
      case 'redirects':
        res.writeHead(307, { location: this.redirectUrl }).end();
        return;
      default: {
        const _: never = this.behavior;
      }
    }
  }
}
