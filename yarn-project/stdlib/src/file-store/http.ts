import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { makeBackoff, retry } from '@aztec-labs/foundation/retry';
import axios, { type AxiosInstance, type AxiosRequestConfig, type AxiosResponse } from 'axios';
import { Buffer } from 'buffer';
import { createWriteStream } from 'fs';
import { mkdir } from 'fs/promises';
import { buffer as readBuffer } from 'node:stream/consumers';
import { dirname } from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

import type { ReadOnlyFileStore } from './interface.js';

/** Options for configuring HttpFileStore behavior. */
export interface HttpFileStoreOptions {
  /** Retry backoff intervals in seconds. Empty array disables retries. Default: [1, 1, 3]. */
  retryBackoff?: number[];
  /** Request timeout in milliseconds. Default: no timeout (axios default). */
  timeoutMs?: number;
}

export class HttpFileStore implements ReadOnlyFileStore {
  private readonly axiosInstance: AxiosInstance;
  private readonly retryBackoff: number[];

  constructor(
    private readonly baseUrl: string,
    private readonly log: Logger = createLogger('stdlib:http-file-store'),
    options?: HttpFileStoreOptions,
  ) {
    this.axiosInstance = axios.create({
      ...(options?.timeoutMs !== undefined && { timeout: options.timeoutMs }),
    });

    this.retryBackoff = options?.retryBackoff ?? [1, 1, 3];
  }

  public async read(pathOrUrl: string): Promise<Buffer> {
    const url = this.getUrl(pathOrUrl);
    try {
      const response = await this.fetch<ArrayBuffer>({ url, method: 'GET', responseType: 'arraybuffer' });
      return Buffer.from(response.data);
    } catch (error) {
      throw new Error(`Error fetching file from ${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Checks for and reads a file within a shared cancellation signal, treating HTTP 404 as missing. */
  public async readIfExists(pathOrUrl: string, signal: AbortSignal): Promise<Buffer | undefined> {
    const url = this.getUrl(pathOrUrl);
    const validateStatus = (status: number) => (status >= 200 && status < 300) || status === 404;
    const head = await this.fetch<unknown>({ url, method: 'HEAD', validateStatus }, signal);
    if (head.status === 404) {
      return undefined;
    }
    return await this.withRetries(
      url,
      async () => {
        let body: Readable | undefined;
        try {
          const response = await this.axiosInstance.get<Readable>(url, {
            responseType: 'stream',
            validateStatus,
            signal,
          });
          body = response.data;
          return response.status === 404 ? undefined : await readBuffer(body);
        } catch (error) {
          if (axios.isAxiosError<Readable>(error)) {
            error.response?.data?.destroy();
          }
          throw error;
        } finally {
          body?.destroy();
        }
      },
      signal,
    );
  }

  public async download(pathOrUrl: string, destPath: string): Promise<void> {
    const url = this.getUrl(pathOrUrl);
    try {
      this.log.debug(`Downloading file from ${url} to ${destPath}`);
      const response = await this.fetch<Readable>({ url, method: 'GET', responseType: 'stream' });
      this.log.debug(`Response ${response.status} (${response.statusText}) from ${url}, writing to ${destPath}`);
      await mkdir(dirname(destPath), { recursive: true });
      await pipeline(response.data, createWriteStream(destPath));
      this.log.debug(`Download of ${url} to ${destPath} complete`);
    } catch (error) {
      throw new Error(`Error fetching file from ${url}`, { cause: error });
    }
  }

  public async exists(pathOrUrl: string): Promise<boolean> {
    const url = this.getUrl(pathOrUrl);
    try {
      await this.fetch<unknown>({ url, method: 'HEAD' });
      return true;
    } catch {
      return false;
    }
  }

  private async fetch<T>(
    config: AxiosRequestConfig & { url: string },
    signal?: AbortSignal,
  ): Promise<AxiosResponse<T>> {
    return await this.withRetries(config.url, () => this.axiosInstance.request<T>({ ...config, signal }), signal);
  }

  private async withRetries<T>(url: string, attempt: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.retryBackoff.length === 0) {
      return await attempt();
    }
    return await retry(
      attempt,
      `Fetching ${url}`,
      makeBackoff(this.retryBackoff),
      this.log,
      /*failSilently=*/ true,
      signal,
    );
  }

  private getUrl(path: string): string {
    return URL.canParse(path) ? path : `${this.baseUrl.replace(/\/$/, '')}/${path}`;
  }
}
