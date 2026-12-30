import { SecretValue } from '@aztec-labs/foundation/config';
import { Buffer } from 'buffer';
import { type IncomingHttpHeaders, createServer } from 'http';
import type { AddressInfo } from 'net';
import { type Hex, keccak256 } from 'viem';
import { generatePrivateKey } from 'viem/accounts';

import { computeSignedTransactionHash } from '../blob_tx.js';
import type { L1Builder } from '../private_bundles/builder_settings.js';
import type { ViemPublicClient } from '../types.js';
import type { EthCheatCodes } from './eth_cheat_codes.js';

/** A bundle as the parameter of `eth_sendBundle` has it. */
export type ReceivedBundle = {
  txs: Hex[];
  blockNumber: Hex;
  droppingTxHashes?: Hex[];
  revertingTxHashes?: Hex[];
  refundIdentity?: Hex;
};

/** A request that the builder received. */
export type BundleRequest = {
  id: number;
  method: string;
  params: ReceivedBundle[];
  body: string;
  headers: IncomingHttpHeaders;
};

/** Text or JSON to answer with. If it is undefined, the builder never answers. */
export type BuilderAnswer = { status?: number; headers?: Record<string, string>; body: unknown } | undefined;

/** The L1 chain where the builder mines blocks, which must not mine on its own. */
export type BuilderChain = { client: ViemPublicClient; cheatCodes: EthCheatCodes };

/**
 * Endpoint for bundles with the API of BuilderNet. It keeps all that it receives, and only mines something when a test
 * says so, whatever it answered.
 */
export class FakeBundleBuilder {
  /** Is in the URL, as that of a provider would be. */
  public static readonly API_KEY = 'bundle-api-key';

  public readonly requests: BundleRequest[] = [];
  /** Accepts all bundles unless a test changes it. */
  public answer: (request: BundleRequest) => BuilderAnswer | Promise<BuilderAnswer> = ({ id, body }) => ({
    body: { jsonrpc: '2.0', id, result: { bundleHash: keccak256(Buffer.from(body)) } },
  });

  private readonly server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req
      .on('data', chunk => chunks.push(chunk))
      .on('end', () => {
        const body = Buffer.concat(chunks).toString();
        const request: BundleRequest = { ...JSON.parse(body), body, headers: req.headers };
        this.requests.push(request);
        void Promise.resolve(this.answer(request)).then(answer => {
          if (answer) {
            const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
            res.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers }).end(text);
          }
        });
      });
  });

  private constructor(private readonly chain?: BuilderChain) {}

  /** @param chain - Only needed to mine. */
  public static async start(chain?: BuilderChain): Promise<FakeBundleBuilder> {
    const builder = new FakeBundleBuilder(chain);
    await new Promise<void>(resolve => builder.server.listen(0, '127.0.0.1', resolve));
    return builder;
  }

  public get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/${FakeBundleBuilder.API_KEY}`;
  }

  /** Settings of a node that lets it have everything, with a new key for the requests. */
  public getSettings(overrides: Partial<L1Builder> = {}): L1Builder {
    return {
      id: 'TEST',
      url: new SecretValue(this.url),
      authKey: new SecretValue(generatePrivateKey()),
      uses: ['proof', 'exit', 'joint', 'proposal'],
      droppingTxHashes: true,
      blobs: true,
      ...overrides,
    };
  }

  /** The bundles that it received, whatever it answered. */
  public get bundles(): ReceivedBundle[] {
    return this.requests.filter(({ method }) => method === 'eth_sendBundle').flatMap(({ params }) => params);
  }

  public async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }

  /**
   * Mines the next block as an honest builder would: with the bundle if it is for that block and valid, and empty if not.
   * Leaves out what the bundle allows to drop if it fails or cannot be mined. Anvil sorts a block by fee cap and then by
   * arrival, so the fee caps of the transactions must not increase. Returns the hashes that were mined.
   */
  public async mineHonestly(bundle: ReceivedBundle): Promise<Hex[]> {
    const { client, cheatCodes } = this.getChain();
    const head = await client.getBlockNumber({ cacheTime: 0 });
    let txs = BigInt(bundle.blockNumber) === head + 1n ? bundle.txs : [];
    for (;;) {
      const snapshot = await cheatCodes.rpcCall<Hex>('evm_snapshot', []);
      const outcomes = await this.mine(...txs);
      const failed = txs.filter((tx, i) => {
        const canRevert = bundle.revertingTxHashes?.includes(computeSignedTransactionHash(tx)) ?? false;
        return outcomes[i] === undefined || (outcomes[i] === 'reverted' && !canRevert);
      });
      if (failed.length === 0) {
        return txs.map(tx => computeSignedTransactionHash(tx));
      }
      await cheatCodes.rpcCall('evm_revert', [snapshot]);
      const canDrop = failed.every(tx => bundle.droppingTxHashes?.includes(computeSignedTransactionHash(tx)));
      txs = canDrop ? txs.filter(tx => !failed.includes(tx)) : [];
    }
  }

  /**
   * Mines a block with any transactions that it has, as one that keeps or leaks them could. Returns what became of each,
   * which is undefined if it is not in that block.
   */
  public async mine(...txs: Hex[]): Promise<('success' | 'reverted' | undefined)[]> {
    const { client, cheatCodes } = this.getChain();
    for (const serializedTransaction of txs) {
      // One that is not valid is left out, and found below without a receipt.
      await client.sendRawTransaction({ serializedTransaction }).catch(() => {});
    }
    await cheatCodes.mine();
    const mined = await client.getBlockNumber({ cacheTime: 0 });
    // What was not mined must stay out of the next blocks.
    await cheatCodes.rpcCall('anvil_dropAllTransactions', []);
    return await Promise.all(
      txs.map(tx =>
        client.getTransactionReceipt({ hash: computeSignedTransactionHash(tx) }).then(
          ({ status, blockNumber }) => (blockNumber === mined ? status : undefined),
          () => undefined,
        ),
      ),
    );
  }

  private getChain(): BuilderChain {
    if (!this.chain) {
      throw new Error('The builder was started without a chain');
    }
    return this.chain;
  }
}
