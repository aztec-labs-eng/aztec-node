import { Blob, type BlobJson, computeEthVersionedBlobHash } from '@aztec-labs/blob-lib';
import { shuffle } from '@aztec-labs/foundation/array';
import { compactArray } from '@aztec-labs/foundation/collection';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { makeBackoff, retry } from '@aztec-labs/foundation/retry';
import { RunningPromise } from '@aztec-labs/foundation/running-promise';
import { schemas } from '@aztec-labs/foundation/schemas';
import { bufferToHex, hexToBuffer } from '@aztec-labs/foundation/string';
import { Timer } from '@aztec-labs/foundation/timer';
import { type TelemetryClient, getTelemetryClient } from '@aztec-labs/telemetry-client';
import { Buffer } from 'buffer';
import { mainnet, sepolia } from 'viem/chains';
import { z } from 'zod';

import { createBlobArchiveClient } from '../archive/factory.js';
import type { BlobArchiveClient } from '../archive/interface.js';
import type { FileStoreBlobClient } from '../filestore/filestore_blob_client.js';
import { DEFAULT_HEALTHCHECK_UPLOAD_INTERVAL_MINUTES } from '../filestore/healthcheck.js';
import { type BlobClientConfig, getBlobClientConfigFromEnv } from './config.js';
import { BlobClientInstrumentation, type BlobUploadType } from './instrumentation.js';
import type { BlobClientInterface, GetBlobSidecarOptions } from './interface.js';

/** How often consensus hosts that failed the startup probe are probed again. */
const CONSENSUS_HOST_REPROBE_INTERVAL_MS = 5 * 60 * 1000;

/** Outcome of probing a consensus host. Only `failed` (unreachable or erroring) hosts are probed again. */
type ConsensusHostProbeResult = 'supernode' | 'non-supernode' | 'failed';

const BEACON_CONFIG: Readonly<Partial<Record<number, { genesisTime: bigint; secondsPerSlot: number }>>> = {
  [mainnet.id]: { genesisTime: 1606824023n, secondsPerSlot: 12 },
  [sepolia.id]: { genesisTime: 1655733600n, secondsPerSlot: 12 },
};

const beaconExecutionHashSchema = z
  .object({
    data: z.object({
      message: z.object({
        body: z.union([
          z
            .object({ ['execution_payload']: z.object({ ['block_hash']: z.string() }) })
            .transform(body => body.execution_payload.block_hash),
          z
            .object({
              ['signed_execution_payload_bid']: z.object({ message: z.object({ ['block_hash']: z.string() }) }),
            })
            .transform(body => body.signed_execution_payload_bid.message.block_hash),
        ]),
      }),
    }),
  })
  .transform(response => response.data.message.body);

const beaconGenesisSchema = z.object({
  data: z.object({ ['genesis_time']: schemas.BigInt }),
});

const beaconSpecSchema = z.object({
  data: z.object({
    SECONDS_PER_SLOT: schemas.Integer.refine(value => value > 0),
  }),
});

export class HttpBlobClient implements BlobClientInterface {
  protected readonly log: Logger;
  protected readonly config: BlobClientConfig;
  protected readonly archiveClient: BlobArchiveClient | undefined;
  protected readonly fetch: typeof fetch;
  protected readonly fileStoreClients: FileStoreBlobClient[];
  protected readonly fileStoreUploadClient: FileStoreBlobClient | undefined;

  private readonly instrumentation: BlobClientInstrumentation;
  private disabled = false;
  private healthcheckUpload?: RunningPromise;

  /** Beacon genesis time (seconds since Unix epoch), discovered at startup for custom devnets. */
  private beaconGenesisTime?: bigint;
  /** Beacon slot duration in seconds, discovered at startup for custom devnets. */
  private beaconSecondsPerSlot?: number;

  /** Indexes of consensus hosts that serve blob sidecars (supernodes). Populated by testSources(). */
  private superNodeHostIndexes?: Set<number>;
  /** Indexes of consensus hosts that failed the probe in testSources() and have not answered since. */
  private failedConsensusHostIndexes = new Set<number>();
  private consensusHostReprobe?: RunningPromise;

  constructor(
    config?: BlobClientConfig,
    private readonly opts: {
      logger?: Logger;
      archiveClient?: BlobArchiveClient;
      fileStoreClients?: FileStoreBlobClient[];
      fileStoreUploadClient?: FileStoreBlobClient;
      telemetry?: TelemetryClient;
      /** Callback fired when blobs are successfully fetched from any source */
      onBlobsFetched?: (blobs: Blob[]) => void | Promise<void>;
      /** Overrides how often consensus hosts that failed the startup probe are probed again. */
      consensusHostReprobeIntervalMs?: number;
    } = {},
  ) {
    this.config = config ?? getBlobClientConfigFromEnv();
    const beaconConfig = this.config.l1ChainId === undefined ? undefined : BEACON_CONFIG[this.config.l1ChainId];
    if (beaconConfig !== undefined) {
      this.beaconGenesisTime = beaconConfig.genesisTime;
      this.beaconSecondsPerSlot = beaconConfig.secondsPerSlot;
    }
    this.archiveClient = opts.archiveClient ?? createBlobArchiveClient(this.config);
    this.log = opts.logger ?? createLogger('blob-client:client');
    this.fileStoreClients = opts.fileStoreClients ?? [];
    this.fileStoreUploadClient = opts.fileStoreUploadClient;
    this.instrumentation = new BlobClientInstrumentation(opts.telemetry ?? getTelemetryClient());

    if (this.fileStoreUploadClient && !opts.onBlobsFetched) {
      this.opts.onBlobsFetched = async blobs => {
        await this.sendBlobsToFilestore(blobs);
      };
    }

    this.fetch = async (...args: Parameters<typeof fetch>): Promise<Response> => {
      return await retry(
        () => fetch(...args),
        // eslint-disable-next-line @typescript-eslint/no-base-to-string
        `Fetching ${args[0]}`,
        makeBackoff([1, 1, 3]),
        this.log,
        /*failSilently=*/ true,
      );
    };
  }

  private async uploadWithRetry(
    uploadType: BlobUploadType,
    upload: () => Promise<void>,
    context: { blobHashes?: string[] } = {},
  ): Promise<boolean> {
    const timer = new Timer();
    let success = false;
    let attempt = 0;
    try {
      await retry(
        async () => {
          attempt++;
          try {
            await upload();
            this.instrumentation.recordAttempt(uploadType, true);
          } catch (err) {
            this.instrumentation.recordAttempt(uploadType, false);
            this.log.warn('Blob filestore upload attempt failed', { err, uploadType, attempt, ...context });
            throw err;
          }
        },
        `Uploading ${uploadType} to filestore`,
        makeBackoff([1, 2, 4, 8, 16]),
        this.log,
        true,
      );
      success = true;
      return true;
    } catch (err) {
      this.log.error('Blob filestore upload failed after retries', { err, uploadType, attempt, ...context });
      return false;
    } finally {
      this.instrumentation.recordUpload(uploadType, success, timer.ms());
    }
  }

  /**
   * Disables or enables blob storage operations.
   * When disabled, getBlobSidecar returns empty arrays and sendBlobsToFilestore returns false.
   * Useful for testing scenarios where blob storage failure needs to be simulated.
   * @param value - True to disable blob storage, false to enable
   */
  public setDisabled(value: boolean): void {
    this.disabled = value;
    this.log.info(`Blob storage ${value ? 'disabled' : 'enabled'}`);
  }

  public async testSources() {
    const { l1ConsensusHostUrls } = this.config;
    const archiveUrl = this.archiveClient?.getBaseUrl();
    this.log.info(`Testing configured blob sources`, { l1ConsensusHostUrls, archiveUrl });

    let consensusSuperNodes = 0;
    let consensusNonSuperNodes = 0;
    let archiveSources = 0;
    let blobSinks = 0;

    const detectedSuperNodes = new Set<number>();
    const failedHosts = new Set<number>();

    if (l1ConsensusHostUrls && l1ConsensusHostUrls.length > 0) {
      for (let l1ConsensusHostIndex = 0; l1ConsensusHostIndex < l1ConsensusHostUrls.length; l1ConsensusHostIndex++) {
        const result = await this.probeConsensusHost(l1ConsensusHostIndex);
        if (result === 'supernode') {
          detectedSuperNodes.add(l1ConsensusHostIndex);
          consensusSuperNodes++;
        } else if (result === 'non-supernode') {
          consensusNonSuperNodes++;
        } else {
          failedHosts.add(l1ConsensusHostIndex);
        }
      }
    }

    this.superNodeHostIndexes = detectedSuperNodes;
    this.failedConsensusHostIndexes = failedHosts;

    if (this.archiveClient) {
      try {
        const latest = await this.archiveClient.getLatestBlock();
        this.log.info(`Archive client is reachable and synced to L1 block ${latest.number}`, { latest, archiveUrl });
        archiveSources++;
      } catch (err) {
        this.log.error(`Error reaching archive client`, err, { archiveUrl });
      }
    }

    if (this.fileStoreClients.length > 0) {
      for (const fileStoreClient of this.fileStoreClients) {
        try {
          const accessible = await fileStoreClient.testConnection();
          if (accessible) {
            this.log.info(`FileStore is reachable`, { url: fileStoreClient.getBaseUrl() });
            blobSinks++;
          } else {
            this.log.warn(`FileStore is not accessible`, { url: fileStoreClient.getBaseUrl() });
          }
        } catch (err) {
          this.log.error(`Error reaching filestore`, err, { url: fileStoreClient.getBaseUrl() });
        }
      }
    }

    // Emit a single summary after validating all sources
    const successfulSourceCount = consensusSuperNodes + archiveSources + blobSinks;

    let summary = `Blob client running with consensusSuperNodes=${consensusSuperNodes} archiveSources=${archiveSources} blobSinks=${blobSinks}`;
    if (consensusNonSuperNodes > 0) {
      summary += `. ${consensusNonSuperNodes} consensus client(s) ignored because they are not running in supernode or semi-supernode mode`;
    }

    if (successfulSourceCount === 0) {
      if (this.config.blobAllowEmptySources) {
        this.log.warn(summary);
      } else {
        throw new Error(summary);
      }
    } else if (consensusSuperNodes === 0) {
      this.log.warn(summary);
    } else {
      this.log.info(summary);
    }

    this.startConsensusHostReprobe();
  }

  /** Checks whether the consensus host at the given index is reachable and serves blob sidecars. */
  private async probeConsensusHost(l1ConsensusHostIndex: number): Promise<ConsensusHostProbeResult> {
    const l1ConsensusHostUrl = this.config.l1ConsensusHostUrls![l1ConsensusHostIndex];
    try {
      const { url, ...options } = getBeaconNodeFetchOptions(
        `${l1ConsensusHostUrl}/eth/v1/beacon/headers/head`,
        this.config,
        l1ConsensusHostIndex,
      );
      const res = await this.fetch(url, options);
      if (!res.ok) {
        this.log.error(`Failure reaching L1 consensus host: ${res.statusText} (${res.status})`, {
          l1ConsensusHostUrl,
        });
        return 'failed';
      }

      this.log.info(`L1 consensus host is reachable`, { l1ConsensusHostUrl });

      // Check if the host serves blob sidecars (supernode/semi-supernode).
      // Post-Fusaka (PeerDAS), non-supernode beacon nodes no longer serve the
      // blob sidecar endpoint. A 200 response (even with an empty data array
      // for a slot with no blobs) means the node supports serving blob sidecars.
      const body = await res.json();
      const headSlot = body?.data?.header?.message?.slot;
      if (!headSlot) {
        this.log.info(`L1 consensus host is reachable but could not determine head slot`, { l1ConsensusHostUrl });
        return 'non-supernode';
      }

      const { url: blobUrl, ...blobOptions } = getBeaconNodeFetchOptions(
        `${l1ConsensusHostUrl}/eth/v1/beacon/blobs/${headSlot}`,
        this.config,
        l1ConsensusHostIndex,
      );
      const blobRes = await this.fetch(blobUrl, blobOptions);
      if (blobRes.ok) {
        this.log.info(`L1 consensus host serves blob sidecars (supernode)`, { l1ConsensusHostUrl });
        return 'supernode';
      }
      this.log.info(`L1 consensus host does not serve blob sidecars, skipping for blob fetching`, {
        l1ConsensusHostUrl,
      });
      return 'non-supernode';
    } catch (err) {
      this.log.error(`Error reaching L1 consensus host`, err, { l1ConsensusHostUrl });
      return 'failed';
    }
  }

  /** Periodically re-probes the consensus hosts that failed in testSources() until each one gives an answer. */
  private startConsensusHostReprobe(): void {
    if (this.failedConsensusHostIndexes.size === 0 || this.consensusHostReprobe?.isRunning()) {
      return;
    }
    const intervalMs = this.opts.consensusHostReprobeIntervalMs ?? CONSENSUS_HOST_REPROBE_INTERVAL_MS;
    this.log.warn(`Will re-probe ${this.failedConsensusHostIndexes.size} unreachable L1 consensus host(s)`, {
      intervalMs,
    });
    this.consensusHostReprobe = new RunningPromise(
      () => this.reprobeFailedConsensusHosts(),
      this.log,
      intervalMs,
    ).start();
  }

  private async reprobeFailedConsensusHosts(): Promise<void> {
    for (const l1ConsensusHostIndex of [...this.failedConsensusHostIndexes]) {
      const result = await this.probeConsensusHost(l1ConsensusHostIndex);
      if (result === 'failed') {
        continue;
      }
      this.failedConsensusHostIndexes.delete(l1ConsensusHostIndex);
      if (result === 'supernode') {
        this.superNodeHostIndexes?.add(l1ConsensusHostIndex);
      }
    }
    if (this.failedConsensusHostIndexes.size === 0) {
      // Not awaited: stop() waits for this very run to finish.
      void this.consensusHostReprobe?.stop();
    }
  }

  public async sendBlobsToFilestore(blobs: Blob[]): Promise<boolean> {
    if (this.disabled) {
      this.log.warn('Blob storage is disabled, not uploading blobs');
      return false;
    }

    const uploadClient = this.fileStoreUploadClient;
    if (!uploadClient) {
      this.log.verbose('No filestore upload configured');
      return false;
    }

    const blobHashes = blobs.map(blob => bufferToHex(blob.getEthVersionedBlobHash()));
    this.log.verbose('Uploading blobs to filestore', { blobHashes, blobCount: blobs.length });
    return await this.uploadWithRetry('blobs', () => uploadClient.saveBlobs(blobs, true), { blobHashes });
  }

  /**
   * Get the blob sidecar.
   *
   * Alternates between two primary sources (consensus and filestore) in a retry loop,
   * then falls back to archive if blobs are still missing. The order of the primary
   * sources is configurable via `blobPreferFilestores`.
   *
   * @param blockHash - The block hash
   * @param blobHashes - The blob hashes to fetch
   * @param opts - Options for slot resolution
   * @returns The blobs
   */
  public async getBlobSidecar(
    blockHash: `0x${string}`,
    blobHashes: Buffer[],
    opts: GetBlobSidecarOptions,
  ): Promise<Blob[]> {
    if (this.disabled) {
      this.log.warn('Blob storage is disabled, returning empty blob sidecar');
      return [];
    }

    // Accumulate blobs across sources, preserving order and handling duplicates
    // resultBlobs[i] will contain the blob for blobHashes[i], or undefined if not yet found
    const resultBlobs: (Blob | undefined)[] = new Array(blobHashes.length).fill(undefined);

    // Helper to get missing blob hashes that we still need to fetch
    const getMissingBlobHashes = (): Buffer[] =>
      compactArray(blobHashes.map((bh, i) => (resultBlobs[i] === undefined ? bh : undefined)));

    // Return the result, ignoring any undefined ones
    const getFilledBlobs = (): Blob[] => compactArray(resultBlobs);

    // Helper to fill in results from fetched blobs
    const fillResults = async (fetchedBlobs: BlobJson[]): Promise<Blob[]> => {
      const blobs = await processFetchedBlobs(fetchedBlobs, blobHashes, this.log);
      // Fill in any missing positions with matching blobs
      for (let i = 0; i < blobHashes.length; i++) {
        if (resultBlobs[i] === undefined) {
          resultBlobs[i] = blobs[i];
        }
      }
      return getFilledBlobs();
    };

    // Fire callback when returning blobs (fire-and-forget)
    const returnWithCallback = (blobs: Blob[]): Blob[] => {
      if (blobs.length > 0 && this.opts.onBlobsFetched) {
        void Promise.resolve()
          .then(() => this.opts.onBlobsFetched!(blobs))
          .catch(err => {
            this.log.warn('Blob fetch callback failed', { err, blockHash, blobHashes: blobHashes.map(bufferToHex) });
          });
      }
      return blobs;
    };

    const ctx = { blockHash, blobHashes: blobHashes.map(bufferToHex) };

    const verifiedHosts = new Set<number>();

    // Build the two source-try functions. The order depends on the config.
    const tryConsensus = () =>
      this.tryConsensusHosts(
        this.resolveSlotNumber(blockHash, opts.l1BlockTimestamp),
        verifiedHosts,
        getMissingBlobHashes,
        fillResults,
        ctx,
      );
    const tryFilestores = () => this.tryFileStores(getMissingBlobHashes, fillResults, ctx);

    const preferFilestores = this.config.blobPreferFilestores ?? false;
    const [trySourceA, trySourceB] = preferFilestores ? [tryFilestores, tryConsensus] : [tryConsensus, tryFilestores];

    // Historical sync: blobs should already exist, use shorter backoff for transient errors.
    // Near-tip sync: blobs may still be uploading, use longer backoff for eventual consistency.
    const isHistoricalSync = opts.isHistoricalSync ?? false;
    const backoff = isHistoricalSync ? [1, 1] : [1, 1, 1, 2, 2];

    // Retry loop: alternate between the two primary sources with backoff.
    try {
      await retry(
        async () => {
          if (getMissingBlobHashes().length > 0) {
            await trySourceA();
          }
          if (getMissingBlobHashes().length > 0) {
            await trySourceB();
          }
          if (getMissingBlobHashes().length > 0) {
            throw new Error('Still missing blobs after trying all primary sources');
          }
        },
        'blob retrieval',
        makeBackoff(backoff),
        this.log,
        true, // failSilently — expected during eventual consistency
      );
      return returnWithCallback(getFilledBlobs());
    } catch {
      // Exhausted retries, continue to archive fallback
    }

    // Archive fallback
    const missingAfterPrimary = getMissingBlobHashes();
    if (missingAfterPrimary.length > 0 && this.archiveClient) {
      const archiveCtx = { archiveUrl: this.archiveClient.getBaseUrl(), ...ctx };
      this.log.trace(`Attempting to get ${missingAfterPrimary.length} blobs from archive`, archiveCtx);
      const allBlobs = await this.archiveClient.getBlobsFromBlock(blockHash);
      if (!allBlobs) {
        this.log.debug('No blobs found from archive client', archiveCtx);
      } else {
        this.log.trace(`Got ${allBlobs.length} blobs from archive client before filtering`, archiveCtx);
        const result = await fillResults(allBlobs);
        this.log.debug(
          `Got ${allBlobs.length} blobs from archive client (total: ${result.length}/${blobHashes.length})`,
          archiveCtx,
        );
        if (result.length === blobHashes.length) {
          return returnWithCallback(result);
        }
      }
    }

    const result = getFilledBlobs();
    if (result.length < blobHashes.length) {
      this.log.warn(
        `Failed to fetch all blobs for ${blockHash} from all blob sources (got ${result.length}/${blobHashes.length})`,
        {
          l1ConsensusHostUrls: this.config.l1ConsensusHostUrls,
          archiveUrl: this.archiveClient?.getBaseUrl(),
          fileStoreUrls: this.fileStoreClients.map(c => c.getBaseUrl()),
        },
      );
    }
    return returnWithCallback(result);
  }

  /** Resolves the beacon slot number for the given block hash. Returns undefined if no consensus hosts. */
  private resolveSlotNumber(blockHash: `0x${string}`, l1BlockTimestamp: bigint): number | undefined {
    const { l1ConsensusHostUrls } = this.config;
    if (!l1ConsensusHostUrls || l1ConsensusHostUrls.length === 0) {
      return undefined;
    }
    // If no supernodes, no point resolving the slot
    if (this.superNodeHostIndexes && this.superNodeHostIndexes.size === 0) {
      return undefined;
    }
    return this.getSlotNumber(blockHash, l1BlockTimestamp);
  }

  /**
   * Try all supernode consensus hosts for blob sidecars.
   * Skips hosts that were detected as non-supernodes during testSources().
   */
  private async tryConsensusHosts(
    slotNumber: number | undefined,
    verifiedHosts: Set<number>,
    getMissingBlobHashes: () => Buffer[],
    fillResults: (blobs: BlobJson[]) => Promise<Blob[]>,
    ctx: { blockHash: string; blobHashes: string[] },
  ): Promise<void> {
    const { l1ConsensusHostUrls } = this.config;
    if (!l1ConsensusHostUrls || l1ConsensusHostUrls.length === 0) {
      return;
    }

    if (slotNumber === undefined) {
      return;
    }

    for (let l1ConsensusHostIndex = 0; l1ConsensusHostIndex < l1ConsensusHostUrls.length; l1ConsensusHostIndex++) {
      const missingHashes = getMissingBlobHashes();
      if (missingHashes.length === 0) {
        break;
      }

      // Skip non-supernode hosts if we've already detected supernodes
      if (this.superNodeHostIndexes && !this.superNodeHostIndexes.has(l1ConsensusHostIndex)) {
        this.log.trace(`Skipping non-supernode consensus host`, {
          l1ConsensusHostUrl: l1ConsensusHostUrls[l1ConsensusHostIndex],
        });
        continue;
      }

      const l1ConsensusHostUrl = l1ConsensusHostUrls[l1ConsensusHostIndex];
      this.log.trace(`Attempting to get ${missingHashes.length} blobs from consensus host`, {
        slotNumber,
        l1ConsensusHostUrl,
        ...ctx,
      });
      if (!verifiedHosts.has(l1ConsensusHostIndex)) {
        try {
          const { url, ...options } = getBeaconNodeFetchOptions(
            `${l1ConsensusHostUrl}/eth/v2/beacon/blocks/${slotNumber}`,
            this.config,
            l1ConsensusHostIndex,
          );
          const response = await this.fetch(url, options);
          if (!response.ok) {
            this.log.warn('Could not verify beacon block for blob retrieval', {
              blockHash: ctx.blockHash,
              slot: slotNumber,
              hostIndex: l1ConsensusHostIndex,
              status: response.status,
            });
            continue;
          }
          const executionHash = beaconExecutionHashSchema.parse(await response.json());
          if (executionHash.toLowerCase() !== ctx.blockHash.toLowerCase()) {
            this.log.warn('Beacon block does not contain the requested execution block', {
              blockHash: ctx.blockHash,
              slot: slotNumber,
              hostIndex: l1ConsensusHostIndex,
            });
            continue;
          }
        } catch (err) {
          this.log.warn('Failed to verify beacon block for blob retrieval', {
            blockHash: ctx.blockHash,
            slot: slotNumber,
            hostIndex: l1ConsensusHostIndex,
            err,
          });
          continue;
        }
        verifiedHosts.add(l1ConsensusHostIndex);
      }
      const blobs = await this.getBlobsFromHost(l1ConsensusHostUrl, slotNumber, l1ConsensusHostIndex, missingHashes);
      const result = await fillResults(blobs);
      this.log.debug(
        `Got ${blobs.length} blobs from consensus host (total: ${result.length}/${ctx.blobHashes.length})`,
        { slotNumber, l1ConsensusHostUrl, ...ctx },
      );
    }
  }

  /**
   * Try all filestores once (shuffled for load distribution).
   * @param getMissingBlobHashes - Function to get remaining blob hashes to fetch
   * @param fillResults - Callback to fill in results
   * @param ctx - Logging context
   */
  private async tryFileStores(
    getMissingBlobHashes: () => Buffer[],
    fillResults: (blobs: BlobJson[]) => Promise<Blob[]>,
    ctx: { blockHash: string; blobHashes: string[] },
  ): Promise<void> {
    // Shuffle clients for load distribution
    const shuffledClients = [...this.fileStoreClients];
    shuffle(shuffledClients);

    for (const client of shuffledClients) {
      const blobHashes = getMissingBlobHashes();
      if (blobHashes.length === 0) {
        return; // All blobs found, no need to try more filestores
      }

      try {
        const blobHashStrings = blobHashes.map(h => bufferToHex(h));
        this.log.trace(`Attempting to get ${blobHashStrings.length} blobs from filestore`, {
          url: client.getBaseUrl(),
          ...ctx,
        });
        const blobs = await client.getBlobsByHashes(blobHashStrings);
        if (blobs.length > 0) {
          const result = await fillResults(blobs);
          this.log.debug(
            `Got ${blobs.length} blobs from filestore (total: ${result.length}/${ctx.blobHashes.length})`,
            {
              url: client.getBaseUrl(),
              ...ctx,
            },
          );
        }
      } catch (err) {
        this.log.warn(`Failed to fetch from filestore: ${err}`, { url: client.getBaseUrl() });
      }
    }
  }

  public async getBlobSidecarFrom(
    hostUrl: string,
    blockHashOrSlot: string | number,
    blobHashes: Buffer[] = [],
    l1ConsensusHostIndex?: number,
  ): Promise<Blob[]> {
    const blobs = await this.getBlobsFromHost(hostUrl, blockHashOrSlot, l1ConsensusHostIndex, blobHashes);
    return compactArray(await processFetchedBlobs(blobs, blobHashes, this.log));
  }

  public async getBlobsFromHost(
    hostUrl: string,
    blockHashOrSlot: string | number,
    l1ConsensusHostIndex?: number,
    blobHashes?: Buffer[],
  ): Promise<BlobJson[]> {
    try {
      const res = await this.fetchBlobSidecars(hostUrl, blockHashOrSlot, l1ConsensusHostIndex, blobHashes);
      if (res.ok) {
        return await parseBlobJsonsFromResponse(await res.json(), this.log);
      }

      this.log.warn(`Unable to get blob sidecar for ${blockHashOrSlot}: ${res.statusText} (${res.status})`, {
        status: res.status,
        statusText: res.statusText,
        body: await res.text().catch(() => 'Failed to read response body'),
      });
      return [];
    } catch (error: any) {
      this.log.warn(`Error getting blob sidecar from ${hostUrl}: ${error.message ?? error}`);
      return [];
    }
  }

  protected fetchBlobSidecars(
    hostUrl: string,
    blockHashOrSlot: string | number,
    l1ConsensusHostIndex?: number,
    blobHashes?: Buffer[],
  ): Promise<Response> {
    let baseUrl = `${hostUrl}/eth/v1/beacon/blobs/${blockHashOrSlot}`;

    if (blobHashes && blobHashes.length > 0) {
      const params = new URLSearchParams();
      for (const hash of blobHashes) {
        params.append('versioned_hashes', bufferToHex(hash));
      }
      baseUrl += `?${params.toString()}`;
    }

    const { url, logSafeUrl, ...options } = getBeaconNodeFetchOptions(baseUrl, this.config, l1ConsensusHostIndex);
    this.log.debug(`Fetching blob sidecar for ${blockHashOrSlot}`, { url: logSafeUrl, ...options });
    // No retry here — this is called inside the main retry loop in getBlobSidecar
    return fetch(url, options);
  }

  /** Resolves the target execution block's beacon slot from its timestamp. */
  private getSlotNumber(blockHash: `0x${string}`, l1BlockTimestamp: bigint): number | undefined {
    if (this.beaconGenesisTime === undefined || this.beaconSecondsPerSlot === undefined) {
      throw new Error('Beacon configuration not initialized; call start() before retrieving blobs');
    }

    const elapsed = l1BlockTimestamp - this.beaconGenesisTime;
    const secondsPerSlot = BigInt(this.beaconSecondsPerSlot);
    if (elapsed < 0n || elapsed % secondsPerSlot !== 0n || elapsed / secondsPerSlot > BigInt(Number.MAX_SAFE_INTEGER)) {
      this.log.warn('Execution block timestamp does not resolve to a valid beacon slot', {
        blockHash,
        l1BlockTimestamp,
      });
      return undefined;
    }
    const slot = Number(elapsed / secondsPerSlot);
    this.log.debug('Resolved beacon slot from execution block timestamp', {
      eventName: 'beacon_slot_resolution',
      method: 'timestamp',
      success: true,
      blockHash,
      slot,
    });
    return slot;
  }

  /** @internal - exposed for testing */
  public getArchiveClient(): BlobArchiveClient | undefined {
    return this.archiveClient;
  }

  /** Returns true if this client can upload blobs to filestore. */
  public canUpload(): boolean {
    return this.fileStoreUploadClient !== undefined;
  }

  /**
   * Start the blob client.
   * Discovers beacon configuration for custom devnets,
   * then attempts the initial healthcheck upload and starts periodic uploads even if storage is unavailable.
   */
  public async start(): Promise<void> {
    if (this.beaconGenesisTime === undefined) {
      await this.fetchBeaconConfig();
    }

    if (!this.fileStoreUploadClient || this.healthcheckUpload) {
      return;
    }

    await this.startPeriodicHealthcheckUpload();
  }

  /**
   * Start periodic healthcheck upload to the file store to ensure it remains available even if accidentally deleted.
   */
  private async startPeriodicHealthcheckUpload(): Promise<void> {
    const intervalMs =
      (this.config.blobHealthcheckUploadIntervalMinutes ?? DEFAULT_HEALTHCHECK_UPLOAD_INTERVAL_MINUTES) * 60 * 1000;
    const initialUpload = promiseWithResolvers<void>();
    this.healthcheckUpload = new RunningPromise(
      async () => {
        await this.uploadWithRetry('healthcheck', () => this.fileStoreUploadClient!.uploadHealthcheck());
        initialUpload.resolve();
      },
      this.log,
      intervalMs,
    );
    this.healthcheckUpload.start();
    await initialUpload.promise;
  }

  /**
   * Fetches and caches beacon genesis time and slot duration from the first available consensus host.
   * These static values enable timestamp-based slot resolution, eliminating the per-fetch headers call.
   */
  private async fetchBeaconConfig(): Promise<void> {
    const { l1ConsensusHostUrls } = this.config;
    if (!l1ConsensusHostUrls || l1ConsensusHostUrls.length === 0) {
      return;
    }

    for (let i = 0; i < l1ConsensusHostUrls.length; i++) {
      try {
        const { url: genesisUrl, ...genesisOptions } = getBeaconNodeFetchOptions(
          `${l1ConsensusHostUrls[i]}/eth/v1/beacon/genesis`,
          this.config,
          i,
        );
        const { url: specUrl, ...specOptions } = getBeaconNodeFetchOptions(
          `${l1ConsensusHostUrls[i]}/eth/v1/config/spec`,
          this.config,
          i,
        );

        const [genesisRes, specRes] = await Promise.all([
          this.fetch(genesisUrl, genesisOptions),
          this.fetch(specUrl, specOptions),
        ]);

        if (genesisRes.ok && specRes.ok) {
          const genesis = beaconGenesisSchema.parse(await genesisRes.json());
          const spec = beaconSpecSchema.parse(await specRes.json());
          this.beaconGenesisTime = genesis.data.genesis_time;
          this.beaconSecondsPerSlot = spec.data.SECONDS_PER_SLOT;
          this.log.debug(`Fetched beacon genesis config`, {
            eventName: 'beacon_config_loaded',
            genesisTime: this.beaconGenesisTime,
            secondsPerSlot: this.beaconSecondsPerSlot,
          });
          return;
        }
      } catch (err) {
        this.log.debug('Failed to fetch beacon config from host', {
          eventName: 'beacon_config_host_failed',
          hostIndex: i,
          err,
        });
      }
    }
    throw new Error('Failed to load beacon configuration from all consensus hosts');
  }

  /**
   * Stop the blob client, clearing any periodic tasks.
   * In-flight upload retries are not cancelled. They end once their backoff runs out, their saves are idempotent,
   * and the CLI exits the process after shutdown.
   */
  public stop(): void {
    void this.consensusHostReprobe?.stop();
    void this.healthcheckUpload?.stop();
    this.healthcheckUpload = undefined;
  }
}

async function parseBlobJsonsFromResponse(response: any, logger: Logger): Promise<BlobJson[]> {
  try {
    return await Promise.all((response.data as string[]).map(parseBlobJson));
  } catch (err) {
    logger.error(`Error parsing blob json from response`, err);
    return [];
  }
}

// Blobs will be in this form when requested from the blob client, or from the beacon chain via `getBlobSidecars`:
// https://ethereum.github.io/beacon-APIs/?urls.primaryName=dev#/Beacon/getBlobSidecars
// Here we attempt to parse the response data to Buffer, and check the lengths (via Blob's constructor), to avoid
// throwing an error down the line when calling Blob.fromJson().
async function parseBlobJson(rawHex: string): Promise<BlobJson> {
  const blobBuffer = Buffer.from(rawHex.slice(2), 'hex');
  const blob = await Blob.fromBlobBuffer(blobBuffer);
  return blob.toJSON();
}

// Returns an array that maps each blob hash to the corresponding blob, or undefined if the blob is not found
// or the data does not match the commitment.
async function processFetchedBlobs(
  blobs: BlobJson[],
  blobHashes: Buffer[],
  logger: Logger,
): Promise<(Blob | undefined)[]> {
  const requestedBlobHashes = new Set<string>(blobHashes.map(bufferToHex));
  const hashToBlob = new Map<string, Blob>();
  for (const blobJson of blobs) {
    const hashHex = bufferToHex(computeEthVersionedBlobHash(hexToBuffer(blobJson.kzg_commitment)));
    if (!requestedBlobHashes.has(hashHex) || hashToBlob.has(hashHex)) {
      continue;
    }

    try {
      const blob = await Blob.fromJson(blobJson);
      hashToBlob.set(hashHex, blob);
    } catch (err) {
      // If the above throws, it's likely that the blob commitment does not match the hash of the blob data.
      logger.error(`Error converting blob from json`, err);
    }
  }
  return blobHashes.map(h => hashToBlob.get(bufferToHex(h)));
}

function getBeaconNodeFetchOptions(url: string, config: BlobClientConfig, l1ConsensusHostIndex?: number) {
  const { l1ConsensusHostApiKeys, l1ConsensusHostApiKeyHeaders } = config;
  const l1ConsensusHostApiKey =
    l1ConsensusHostIndex !== undefined && l1ConsensusHostApiKeys && l1ConsensusHostApiKeys[l1ConsensusHostIndex];
  const l1ConsensusHostApiKeyHeader =
    l1ConsensusHostIndex !== undefined &&
    l1ConsensusHostApiKeyHeaders &&
    l1ConsensusHostApiKeyHeaders[l1ConsensusHostIndex];

  let formattedUrl = url;
  let logSafeUrl = url;
  if (l1ConsensusHostApiKey && l1ConsensusHostApiKey.getValue() !== '' && !l1ConsensusHostApiKeyHeader) {
    const separator = formattedUrl.includes('?') ? '&' : '?';
    formattedUrl += `${separator}key=${l1ConsensusHostApiKey.getValue()}`;
    logSafeUrl += `${separator}key=[REDACTED]`;
  }

  return {
    url: formattedUrl,
    logSafeUrl,
    ...(l1ConsensusHostApiKey &&
      l1ConsensusHostApiKeyHeader && {
        headers: {
          [l1ConsensusHostApiKeyHeader]: l1ConsensusHostApiKey.getValue(),
        },
      }),
  };
}
