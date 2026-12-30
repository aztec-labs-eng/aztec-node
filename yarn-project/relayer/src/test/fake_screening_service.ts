/* eslint-disable camelcase */
import { Buffer } from 'buffer';
import { type IncomingHttpHeaders, type ServerResponse, createServer } from 'http';
import type { AddressInfo } from 'net';

/** A request that the service received. */
export type ScreeningRequest = {
  method?: string;
  path?: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
};

/** Service that says whether an address can be used, with the API of Predicate. */
export class FakeScreeningService {
  /** Are in the URL and in a header, as those of a provider would be. */
  public static readonly URL_SECRET = 'screening-url-secret';
  public static readonly API_KEY = 'screening-api-key';

  public readonly requests: ScreeningRequest[] = [];
  /** Addresses that it does not clear, in lower case. */
  public readonly refused = new Set<string>();
  /** Answers instead of the usual, if it is set. */
  public respond: ((res: ServerResponse, request: ScreeningRequest) => unknown) | undefined;
  /** Requests without an answer yet, and the most that there were at once. */
  public open = 0;
  public maxOpen = 0;

  private readonly server = createServer((req, res) => {
    this.maxOpen = Math.max(this.maxOpen, ++this.open);
    res.on('close', () => this.open--);
    const chunks: Buffer[] = [];
    req
      .on('data', chunk => chunks.push(chunk))
      .on('end', () => {
        const { method, url: path, headers } = req;
        const request = { method, path, headers, body: JSON.parse(Buffer.concat(chunks).toString()) };
        this.requests.push(request);
        if (this.respond) {
          this.respond(res, request);
        } else {
          this.answer(res, !this.refused.has(request.body.from));
        }
      });
  });

  public static async start(): Promise<FakeScreeningService> {
    const service = new FakeScreeningService();
    await new Promise<void>(resolve => service.server.listen(0, '127.0.0.1', resolve));
    return service;
  }

  public get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/check/?key=${FakeScreeningService.URL_SECRET}`;
  }

  /** The addresses that it was asked about, in order. */
  public get asked(): unknown[] {
    return this.requests.map(({ body }) => body.from);
  }

  public answer(res: ServerResponse, isCompliant: unknown, status = 200): void {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ is_compliant: isCompliant }));
  }

  public async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }
}
