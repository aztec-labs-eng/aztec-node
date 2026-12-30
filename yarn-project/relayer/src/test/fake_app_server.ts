import { retryFastUntil } from '@aztec-labs/foundation/retry';
import { Buffer } from 'buffer';
import type { IncomingHttpHeaders, RequestListener } from 'http';
import { type Server, createServer } from 'https';
import type { AddressInfo, Socket } from 'net';
import type { TLSSocket } from 'tls';

import { type OpenConnection, openConnection } from '../public-connection.js';

/** Certificate of all the servers, for names directly under `one.test`, `two.test` and `three.test`. Signs itself. */
export const TEST_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBuDCCAV6gAwIBAgIUfLWN/wImAoA1t/VRlcQ2aisBChcwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMVGVzdCBzZXJ2ZXJzMCAXDTI2MTIyNTE2MTgwMloYDzIxMjYx
MjAxMTYxODAyWjAXMRUwEwYDVQQDDAxUZXN0IHNlcnZlcnMwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAATSPZeNW2Q5GS97c0B9p4Qnqk2gpqhpqsQjn4wXWQ9tPN5o
5rqE7kn0KByjnCChKZKy2jSvvL1hu0eCT23AqxnMo4GFMIGCMB0GA1UdDgQWBBSR
jWcHlGOVALekK5yX9w8USknL3DAfBgNVHSMEGDAWgBSRjWcHlGOVALekK5yX9w8U
SknL3DAPBgNVHRMBAf8EBTADAQH/MC8GA1UdEQQoMCaCCioub25lLnRlc3SCCiou
dHdvLnRlc3SCDCoudGhyZWUudGVzdDAKBggqhkjOPQQDAgNIADBFAiBHzelpkzSr
j+KWUvXDjIgrPeXUxOx+gA3jeXPoMxiIAQIhAJ/dw3YKM0F6TQdm0wM56uI9aQMn
oPhXB7WaHjqIA9Xp
-----END CERTIFICATE-----`;

const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgyixfjJcD3Tk4B9Lc
qn+51L3ScFzXcJH1MgL3SI4Lu2mhRANCAATSPZeNW2Q5GS97c0B9p4Qnqk2gpqhp
qsQjn4wXWQ9tPN5o5rqE7kn0KByjnCChKZKy2jSvvL1hu0eCT23AqxnM
-----END PRIVATE KEY-----`;

/** A request that a server received in full. */
export type ReceivedRequest = {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
  /** The same as the body, which can also be binary. */
  bytes: Buffer;
};

/** HTTPS server of an app on the loopback interface. By default, it answers all requests with `{"data":"0x"}`. */
export class FakeAppServer {
  public respond: RequestListener = (_, res) => res.setHeader('content-type', 'application/json').end('{"data":"0x"}');
  /** What it does with each connection as soon as it is open. */
  public greet: (socket: TLSSocket) => void = () => {};
  public readonly requests: ReceivedRequest[] = [];
  /** Connections since it started. */
  public connectionCount = 0;
  private readonly sockets = new Set<Socket>();

  private constructor(private readonly server: Server) {
    server
      .on('connection', (socket: Socket) => {
        this.connectionCount++;
        this.sockets.add(socket.on('close', () => this.sockets.delete(socket)).on('error', () => {}));
      })
      .on('secureConnection', socket => this.greet(socket))
      .on('request', (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const { method = '', url = '', headers } = req;
          this.requests.push({ method, url, headers, body: bytes.toString(), bytes });
          this.respond(req, res);
        });
      });
  }

  public static async start(): Promise<FakeAppServer> {
    const server = createServer({ key: TEST_KEY, cert: TEST_CERTIFICATE });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return new FakeAppServer(server);
  }

  public get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  /** Waits until the clients have closed all their connections. Fails if they do not. */
  public async waitUntilUnused(): Promise<void> {
    await retryFastUntil(() => this.sockets.size === 0, 'connections closed', 2);
  }

  /** Closes all the connections, also those that wait for an answer. */
  public disconnect(): void {
    this.sockets.forEach(socket => socket.destroy());
  }

  public async stop(): Promise<void> {
    this.disconnect();
    await new Promise(resolve => this.server.close(resolve));
  }
}

/** Returns what takes the connections of an outbound client to a server of a test, instead of the public Internet. */
export function createTestConnector(getServer: (hostname: string) => FakeAppServer): OpenConnection {
  return (hostname, _port, signal) =>
    openConnection(hostname, getServer(hostname).port, signal, {
      resolve: () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
      isAllowed: address => address === '127.0.0.1',
      ca: TEST_CERTIFICATE,
    });
}
