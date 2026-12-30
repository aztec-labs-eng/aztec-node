import type { Logger } from '@aztec-labs/foundation/log';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { getErrorCause } from '@aztec-labs/foundation/types';
import {
  BaseError,
  type Chain,
  type FallbackTransport,
  type HDAccount,
  HttpRequestError,
  type HttpTransport,
  type LocalAccount,
  type PrivateKeyAccount,
  RpcRequestError,
  TimeoutError,
  createPublicClient,
  createWalletClient,
  fallback,
  hexToBigInt,
  hexToNumber,
  http,
  isHex,
  publicActions,
  shouldThrow,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { createEthereumChain, isAnvilTestChain } from './chain.js';
import type { L1RpcGraderConfig } from './l1_reader.js';
import { L1RpcGrader } from './l1_rpc_grader.js';
import type { ExtendedViemWalletClient, ViemPublicClient } from './types.js';

type Config = {
  /** List of URLs of Ethereum RPC nodes that services will connect to (comma separated). */
  l1RpcUrls: string[];
  /** The chain ID of the ethereum host. */
  l1ChainId: number;
  /** The polling interval viem uses in ms */
  viemPollingIntervalMS?: number;
  /** Timeout for HTTP requests to the L1 RPC node in ms. */
  l1HttpTimeoutMS?: number;
};

export type { Config as EthereumClientConfig };

/** Error exposed by L1 RPC transports without including provider URLs in its message. */
export class L1RpcError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'L1RpcError';
  }
}

/**
 * Error of a transaction that an L1 node rejected after another one, or the same one before, did not answer to it. So L1
 * can still have it.
 */
export class UnansweredL1SendError extends L1RpcError {
  constructor(cause: unknown) {
    super('An L1 RPC rejected a transaction that an earlier request can have sent', { cause });
    this.name = 'UnansweredL1SendError';
  }
}

/**
 * Error thrown by a single L1 RPC URL that answered null to a call where null is never a valid answer. It carries no
 * error code, so viem's fallback moves on to the next URL and its retry layer treats it as transient.
 */
export class L1RpcNullResultError extends BaseError {
  constructor(method: string) {
    super(`L1 RPC returned null for ${method}`, { name: 'L1RpcNullResultError' });
  }
}

const NEVER_NULL_METHODS = new Set([
  'eth_blockNumber',
  'eth_chainId',
  'eth_gasPrice',
  'eth_blobBaseFee',
  'eth_maxPriorityFeePerGas',
  'eth_getBalance',
  'eth_getTransactionCount',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_call',
  'eth_estimateGas',
  'eth_feeHistory',
  'eth_getLogs',
  'eth_simulateV1',
  'eth_sendRawTransaction',
  'web3_clientVersion',
  'trace_transaction',
]);

// A pending block, a block by number or hash, a transaction or a receipt can legitimately be null, and callers rely
// on viem's not-found errors for those. A custom JS tracer can also return null, so only the call tracer is covered.
function isNullNeverValid(method: string, params: unknown): boolean {
  if (NEVER_NULL_METHODS.has(method)) {
    return true;
  }
  const args: unknown[] = Array.isArray(params) ? params : [];
  switch (method) {
    case 'eth_getBlockByNumber':
      return args[0] === 'latest' || args[0] === 'finalized' || args[0] === 'safe';
    case 'debug_traceTransaction':
      return (args[1] as { tracer?: unknown } | undefined)?.tracer === 'callTracer';
    default:
      return false;
  }
}

/**
 * Wraps the transport for a single L1 RPC URL so that a null result for a call where null is never a valid answer
 * throws {@link L1RpcNullResultError}. Inside a viem `fallback`, that makes the fallback try the next URL instead of
 * handing the null back to the caller. The inner transport's `config` and `value` are kept as they are.
 */
export function failOverOnNullResult(transport: HttpTransport): HttpTransport {
  return params => {
    const inner = transport(params);
    const request = (async (args, options) => {
      const result = await inner.request(args, options);
      if (result == null && isNullNeverValid(args.method, args.params)) {
        throw new L1RpcNullResultError(args.method);
      }
      return result;
    }) as typeof inner.request;
    return { ...inner, request };
  };
}

/** A fallback HTTP transport over L1 RPC URLs, with the grader that orders them when one runs. */
export type L1HttpTransport = FallbackTransport<HttpTransport[]> & {
  /** Present only when the transport was asked to grade its URLs and has two or more. Stop it to stop probing. */
  readonly grader?: L1RpcGrader;
};

/** Options for {@link makeL1HttpTransport}. */
export type L1HttpTransportOptions = {
  /** Timeout for each HTTP request in ms. */
  timeout?: number;
  /**
   * Runs an {@link L1RpcGrader} over the URLs, so that requests skip the ones that lag behind or do not answer. Only
   * long-lived node clients should ask for one, since it probes every URL on an interval until stopped.
   */
  grader?: { config: L1RpcGraderConfig; chainId: number; logger?: Logger };
};

/**
 * Creates a viem fallback HTTP transport for the given L1 RPC URLs. With the `grader` option and two or more URLs, it
 * also starts a grader, and each request then tries the URLs the grader currently considers eligible, in its order.
 */
export function makeL1HttpTransport(rpcUrls: string[], opts?: L1HttpTransportOptions): L1HttpTransport {
  const transports = rpcUrls.map(url => makeL1UrlTransport(url, opts?.timeout));
  const configured = makeL1Fallback(transports);
  if (!opts?.grader || transports.length < 2) {
    return wrapL1RpcTransport(configured);
  }

  const { config, chainId, logger } = opts.grader;
  const probeTransports = transports.map(transport =>
    transport({ retryCount: 0, timeout: config.l1RpcGraderProbeTimeoutMS }),
  );
  const probeHex = async (index: number, method: 'eth_blockNumber' | 'eth_chainId', signal: AbortSignal) => {
    const result = await probeTransports[index].request({ method }, { signal });
    if (!isHex(result)) {
      throw new Error(`L1 RPC returned a non-hex result for ${method}`);
    }
    return result;
  };

  // A request keeps the fallback instance that was current when it started, for all of its attempts and retries.
  // Looking up the URL for each attempt instead could try a URL twice, or skip one, when the order changes mid-request.
  // The grader leaves no URL only when every one of them is on the wrong chain.
  let current: FallbackTransport<HttpTransport[]> | undefined = configured;
  const grader = new L1RpcGrader(
    rpcUrls,
    {
      getBlockNumber: async (index, signal) => hexToBigInt(await probeHex(index, 'eth_blockNumber', signal)),
      getChainId: async (index, signal) => hexToNumber(await probeHex(index, 'eth_chainId', signal)),
    },
    {
      config,
      chainId,
      logger,
      onOrderChange: order =>
        (current = order.length > 0 ? makeL1Fallback(order.map(index => transports[index])) : undefined),
    },
  );
  grader.start();

  const graded: FallbackTransport<HttpTransport[]> = params => {
    // The configured fallback provides the transport's config and value, so the client still lists every URL.
    const base = configured(params);
    let instance = { source: configured, transport: base };
    const request: typeof base.request = (args, options) => {
      if (current === undefined) {
        return Promise.reject(new L1RpcError(`No configured L1 RPC URL is on the expected chain (${chainId})`));
      }
      if (instance.source !== current) {
        instance = { source: current, transport: current(params) };
      }
      return instance.transport.request(args, options);
    };
    return { ...base, request };
  };

  return Object.assign(wrapL1RpcTransport(graded), { grader });
}

/**
 * Creates a fallback over the given per-URL transports. Besides the errors viem's fallback stops at, it stops at a node
 * that already holds a sent tx: that answer is conclusive, and a later URL failing the send for another reason would
 * otherwise hide it. If a URL does not answer to a send and a later one rejects it, it throws
 * {@link UnansweredL1SendError}, since viem only throws the last error.
 */
function makeL1Fallback(transports: HttpTransport[]): FallbackTransport<HttpTransport[]> {
  const makeFallback = fallback(transports, { shouldThrow: err => shouldThrow(err) || isAlreadyKnownTxError(err) });
  return config => {
    const transport = makeFallback(config);
    // By their parameters, which viem passes on as they are, since one transport can have many requests at once.
    const unanswered = new WeakSet<WeakKey>();
    transport.value?.onResponse(({ method, params, error }) => {
      if (method === 'eth_sendRawTransaction' && Array.isArray(params) && isUnansweredL1SendError(error)) {
        unanswered.add(params);
      }
    });
    const request: typeof transport.request = async (args, options) => {
      try {
        return await transport.request(args, options);
      } catch (err) {
        const wasUnanswered = Array.isArray(args.params) && unanswered.has(args.params);
        throw wasUnanswered && !isUnansweredL1SendError(err) ? new UnansweredL1SendError(err) : err;
      }
    };
    return { ...transport, request };
  };
}

/** Creates the transport for a single L1 RPC URL, as used inside the fallback and by the grader's probes. */
function makeL1UrlTransport(url: string, timeout: number | undefined): HttpTransport {
  // viem caps response bodies at 10MB by default, which large getLogs or debug trace responses can exceed.
  return failOverOnNullResult(http(url, { batch: false, timeout, maxResponseBodySize: false }));
}

/** Returns the HTTP status from an L1 RPC error's cause chain, if one is available. */
export function getL1RpcHttpStatus(err: unknown): number | undefined {
  return getErrorCause(err, HttpRequestError)?.status;
}

/** Returns true when an L1 RPC error's cause chain contains the given HTTP status. */
export function isL1RpcHttpStatus(err: unknown, status: number): boolean {
  return getL1RpcHttpStatus(err) === status;
}

/** Returns the JSON-RPC error code reported by the L1 node, if the error's cause chain carries one. */
export function getL1RpcErrorCode(err: unknown): number | undefined {
  return getErrorCause(err, RpcRequestError)?.code;
}

/** JSON-RPC codes providers answer with when they rate-limit a caller: 429, -32005 (limit exceeded) and -32007. */
const RATE_LIMIT_RPC_ERROR_CODES = new Set([429, -32005, -32007]);

/**
 * Returns whether an L1 RPC request failed without a definitive answer from the node, so that sending it again may
 * succeed: a timeout, a network failure, an HTTP 408, 429 or 5xx, or a JSON-RPC rate limit. This is the subset of what
 * viem retries that applies to a request whose caller turned viem's retries off.
 */
export function isTransientL1RpcError(err: unknown): boolean {
  if (getErrorCause(err, TimeoutError)) {
    return true;
  }
  const code = getL1RpcErrorCode(err);
  if (code !== undefined) {
    return RATE_LIMIT_RPC_ERROR_CODES.has(code);
  }
  const httpError = getErrorCause(err, HttpRequestError);
  if (!httpError) {
    return false;
  }
  const status = httpError.status;
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

/**
 * Returns whether the send of a transaction failed without telling if the node has it. Besides the transient errors, a
 * node can take the transaction and answer null.
 */
export function isUnansweredL1SendError(err: unknown): boolean {
  return isTransientL1RpcError(err) || getErrorCause(err, L1RpcNullResultError) !== undefined;
}

/** Returns whether L1 can have a transaction although its send failed, since a node did not answer to it. */
export function mayHaveReachedL1(err: unknown): boolean {
  return isUnansweredL1SendError(err) || getErrorCause(err, UnansweredL1SendError) !== undefined;
}

/**
 * Messages L1 execution clients return from `eth_sendRawTransaction` when their pool already holds the exact tx sent:
 * geth, reth and nethermind say "already known", erigon "ALREADY_EXISTS: already known", besu "Known transaction",
 * and anvil "transaction already imported". The word boundary keeps "unknown transaction" from matching.
 */
const ALREADY_KNOWN_TX_PATTERN = /already known|\bknown transaction\b|already imported/i;

/**
 * Returns whether a send failed because the node already holds this exact tx, which happens when a tx is sent again
 * after a node accepted it but its reply was lost. A "nonce too low" error does not match: it can mean that a different
 * tx took the nonce.
 */
export function isAlreadyKnownTxError(err: unknown): boolean {
  const message = getErrorCause(err, RpcRequestError)?.details;
  return message !== undefined && ALREADY_KNOWN_TX_PATTERN.test(message);
}

function wrapL1RpcTransport(transport: FallbackTransport<HttpTransport[]>): FallbackTransport<HttpTransport[]> {
  const wrappedTransport: FallbackTransport<HttpTransport[]> = parameters => {
    const fallbackTransport = transport(parameters);
    const request: typeof fallbackTransport.request = async (args, options) => {
      try {
        return await fallbackTransport.request(args, options);
      } catch (err) {
        throw err instanceof L1RpcError ? err : new L1RpcError('L1 RPC request failed', { cause: err });
      }
    };
    return { ...fallbackTransport, request };
  };

  return wrappedTransport;
}

/**
 * Returns the individual RPC URLs underlying a viem public client that was constructed with a
 * fallback HTTP transport (see {@link makeL1HttpTransport}). Returns an empty array if the
 * transport shape is not recognized (e.g. mock clients in tests, or non-fallback transports).
 */
export function getRpcUrlsFromClient(client: ViemPublicClient): string[] {
  const transport: {
    transports?: { value?: { url?: string } }[];
    value?: { url?: string };
    url?: string;
  } = client.transport;
  if (Array.isArray(transport?.transports)) {
    return transport.transports.map(t => t?.value?.url).filter((url): url is string => typeof url === 'string');
  }
  const singleUrl = transport?.value?.url ?? transport?.url;
  return typeof singleUrl === 'string' ? [singleUrl] : [];
}

// TODO: Use these methods to abstract the creation of viem clients.

/** Returns a viem public client given the L1 config. */
export function getPublicClient(config: Config): ViemPublicClient {
  const chain = createEthereumChain(config.l1RpcUrls, config.l1ChainId);
  return createPublicClient({
    chain: chain.chainInfo,
    transport: makeL1HttpTransport(config.l1RpcUrls, { timeout: config.l1HttpTimeoutMS }),
    pollingInterval: config.viemPollingIntervalMS,
    // With it, a contract could make the node send requests to any URL, by reverting with the error of ERC-3668.
    ccipRead: false,
  });
}

/** Returns a viem public client after waiting for the L1 RPC node to become available. */
export async function waitForPublicClient(config: Config, logger?: Logger): Promise<ViemPublicClient> {
  const client = getPublicClient(config);
  await waitForRpc(client, config, logger);
  return client;
}

async function waitForRpc(client: ViemPublicClient, config: Config, logger?: Logger) {
  const l1ChainId = await retryUntil(
    async () => {
      let chainId = 0;
      try {
        chainId = await client.getChainId();
      } catch {
        logger?.warn(`Failed to connect to Ethereum node at ${config.l1RpcUrls.join(', ')}. Retrying...`);
      }
      return chainId;
    },
    `L1 RPC url at ${config.l1RpcUrls.join(', ')}`,
    600,
    1,
  );

  if (l1ChainId !== config.l1ChainId) {
    throw new Error(
      `Ethereum node at ${config.l1RpcUrls.join(', ')} has chain ID ${l1ChainId} but expected ${config.l1ChainId}`,
    );
  }
}

export function createExtendedL1Client(
  rpcUrls: string[],
  mnemonicOrPrivateKeyOrHdAccount: string | HDAccount | PrivateKeyAccount | LocalAccount,
  chain: Chain = foundry,
  pollingIntervalMS?: number,
  addressIndex?: number,
  opts?: { httpTimeoutMS?: number },
): ExtendedViemWalletClient {
  const hdAccount =
    typeof mnemonicOrPrivateKeyOrHdAccount === 'string'
      ? mnemonicOrPrivateKeyOrHdAccount.startsWith('0x')
        ? privateKeyToAccount(mnemonicOrPrivateKeyOrHdAccount as `0x${string}`)
        : mnemonicToAccount(mnemonicOrPrivateKeyOrHdAccount, { addressIndex })
      : mnemonicOrPrivateKeyOrHdAccount;

  const extendedClient = createWalletClient({
    account: hdAccount,
    chain,
    transport: makeL1HttpTransport(rpcUrls, { timeout: opts?.httpTimeoutMS }),
    pollingInterval: pollingIntervalMS ?? (isAnvilTestChain(chain.id) ? 100 : undefined),
  }).extend(publicActions);

  return extendedClient;
}
