import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';

import { getKeys, merge, pick, times } from '@aztec-labs/foundation/collection';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { makeBackoff, retry } from '@aztec-labs/foundation/retry';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { getErrorCause } from '@aztec-labs/foundation/types';
import pickBy from 'lodash.pickby';
import {
  type Abi,
  type Account,
  type BaseError,
  type BlockOverrides,
  type ContractFunctionExecutionError,
  type GetCodeReturnType,
  type Hex,
  MethodNotFoundRpcError,
  MethodNotSupportedRpcError,
  RpcRequestError,
  type StateOverride,
  decodeErrorResult,
  formatGwei,
  getContractError,
  hexToBytes,
} from 'viem';

import { getL1RpcErrorCode } from '../client.js';
import type { ViemClient } from '../types.js';
import { type L1TxUtilsConfig, defaultL1TxUtilsConfig, l1TxUtilsConfigMappings } from './config.js';
import {
  ABSOLUTE_MAX_FEE_PER_GAS_WEI,
  BLOCK_TIME_MS,
  MAX_L1_TX_LIMIT,
  MIN_BLOB_REPLACEMENT_BUMP_PERCENTAGE,
  MIN_REPLACEMENT_BUMP_PERCENTAGE,
  WEI_CONST,
} from './constants.js';
import { P75AllTxsPriorityFeeStrategy, type PriorityFeeStrategy } from './fee-strategies/index.js';
import {
  type FeesPerGas,
  type L1BlobInputs,
  L1ReplacementFeeCapError,
  type L1TxConfig,
  type L1TxRequest,
  type TransactionStats,
} from './types.js';
import { getCalldataGasUsage, tryGetCustomErrorNameContractFunction } from './utils.js';

// Change this to the current strategy we want to use
const CurrentStrategy: PriorityFeeStrategy = P75AllTxsPriorityFeeStrategy;

/** Error code returned by eth_simulateV1 for `insufficient funds for gas * price + value`. */
const INSUFFICIENT_FUNDS_RPC_ERROR_CODE = -38014;

/** Returns the lowest fee with which the mempool accepts a replacement of a transaction that had the previous one. */
export function minimumReplacementFee(previous: bigint, bumpPercentage: number): bigint {
  const increase = (previous * BigInt(bumpPercentage)) / 100n;
  return previous + (increase || 1n);
}

/** Returns the highest fee per gas to pay with the given `maxGwei`, in wei. If it is off, there is still a limit. */
export function toEffectiveFeeCapWei(maxGwei: number | undefined): bigint {
  if (maxGwei === undefined || !Number.isFinite(maxGwei) || maxGwei <= 0 || maxGwei >= Number.MAX_SAFE_INTEGER) {
    return ABSOLUTE_MAX_FEE_PER_GAS_WEI;
  }
  const cap = BigInt(Math.trunc(maxGwei * Number(WEI_CONST)));
  return cap > 0n && cap < ABSOLUTE_MAX_FEE_PER_GAS_WEI ? cap : ABSOLUTE_MAX_FEE_PER_GAS_WEI;
}

/**
 * Returns true when an RPC transport error reports the node's upfront funds check
 * (sender balance >= gasLimit * maxFeePerGas) rejecting the request. Matches on the message as well as on the
 * error code, since RPC gateways differ in how they wrap node errors. Apply this only to transport errors: an
 * execution revert string can mention insufficient funds without being this kind of rejection.
 */
export function isInsufficientFundsRpcError(err: unknown): boolean {
  if (getL1RpcErrorCode(err) === INSUFFICIENT_FUNDS_RPC_ERROR_CODE) {
    return true;
  }
  const messages = [err, getErrorCause(err, RpcRequestError)].map(e => (e instanceof Error ? e.message : '')).join(' ');
  return /insufficient funds/i.test(messages);
}

/** Outcome of simulating a single top-level L1 transaction. */
export type L1SimulationResult = {
  /** Gas used by the simulated transaction, as reported for the top-level call (not for the enclosing block). */
  gasUsed: bigint;
  /**
   * Gas the node reports the call as having used before refunds, when it reports it at all (see EIP-7778).
   * It is a better sizing basis than the refunded `gasUsed`, but it is not a guaranteed sufficient gas limit,
   * so callers still pad it. Absent when the node does not report it; an explicit `0` is a reported value.
   */
  maxUsedGas?: bigint;
  /** Return data of the simulated call. */
  result: `0x${string}`;
};

/** A configured L1 fee ceiling that a bid could not fit under at the latest prices, in wei per gas. */
export type L1FeeAboveCap = {
  /** The fee field whose ceiling is too low. */
  fee: 'maxFeePerGas' | 'maxFeePerBlobGas';
  /** The lowest value of that field that could be included at the latest prices. */
  required: bigint;
  /** The configured ceiling: `L1_GAS_PRICE_MAX` or `L1_BLOB_FEE_PER_GAS_MAX`. */
  limit: bigint;
};

export class ReadOnlyL1TxUtils {
  public config: Required<L1TxUtilsConfig>;
  protected interrupted = false;

  constructor(
    public client: ViemClient,
    protected logger: Logger = createLogger('ethereum:readonly-l1-utils'),
    public readonly dateProvider: DateProvider,
    config?: Partial<L1TxUtilsConfig>,
    protected debugMaxGasLimit: boolean = false,
  ) {
    this.config = merge(defaultL1TxUtilsConfig, pick(config || {}, ...getKeys(l1TxUtilsConfigMappings)));
  }

  public interrupt() {
    this.interrupted = true;
  }

  public restart() {
    this.interrupted = false;
  }

  public getBlock() {
    return this.client.getBlock();
  }

  public getBlockNumber() {
    return this.client.getBlockNumber();
  }

  public getCode(address: EthAddress): Promise<GetCodeReturnType> {
    return this.client.getCode({ address: address.toString() });
  }

  /**
   * Returns the configured fee ceiling that a bid could not fit under at the latest prices, or undefined when the
   * ceilings fit or are off. A bid capped at `maxGwei` can still be included with a tip below the market tip the fee
   * strategy bids, so `maxGwei` only has to cover the base fee plus the node's suggested tip
   * (`eth_maxPriorityFeePerGas`). For a blob tx, `maxBlobGwei` also has to cover the blob base fee.
   */
  public async getFeeAboveCap(isBlobTx: boolean): Promise<L1FeeAboveCap | undefined> {
    const maxFeePerGas = BigInt(Math.trunc(this.config.maxGwei * Number(WEI_CONST)));
    const maxFeePerBlobGas = BigInt(Math.trunc(this.config.maxBlobGwei * Number(WEI_CONST)));
    const [block, suggestedTip, blobBaseFee] = await Promise.all([
      maxFeePerGas > 0n ? this.client.getBlock({ blockTag: 'latest' }) : undefined,
      maxFeePerGas > 0n ? this.client.estimateMaxPriorityFeePerGas() : undefined,
      isBlobTx && maxFeePerBlobGas > 0n ? this.client.getBlobBaseFee() : undefined,
    ]);
    if (block && suggestedTip !== undefined) {
      const required = (block.baseFeePerGas ?? 0n) + suggestedTip;
      if (required > maxFeePerGas) {
        return { fee: 'maxFeePerGas', required, limit: maxFeePerGas };
      }
    }
    if (blobBaseFee !== undefined && blobBaseFee > maxFeePerBlobGas) {
      return { fee: 'maxFeePerBlobGas', required: blobBaseFee, limit: maxFeePerBlobGas };
    }
    return undefined;
  }

  /**
   * Gets the EIP-1559 fees per gas to send with, derived from the current network fees and bounded by the config
   */
  public async getFeesPerGas(
    gasConfigOverrides?: L1TxConfig,
    isBlobTx: boolean = false,
    attempt: number = 0,
    previousFeesPerGas?: typeof attempt extends 0 ? never : FeesPerGas,
  ): Promise<FeesPerGas> {
    const gasConfig = merge(this.config, gasConfigOverrides);

    // Execute strategy - it handles all RPC calls internally and returns everything we need
    const strategyResult = await retry(
      () =>
        CurrentStrategy.execute(this.client, {
          gasConfig,
          isBlobTx,
          logger: this.logger,
        }),
      'Executing priority fee strategy',
      makeBackoff(times(2, () => 0)),
      this.logger,
      true,
    );

    const { latestBlock, blobBaseFee, priorityFee: strategyPriorityFee, uncappedPriorityFee } = strategyResult;

    // Extract base fee from latest block
    const baseFee = latestBlock.baseFeePerGas ?? 0n;

    // Handle blob base fee
    if (isBlobTx && blobBaseFee === undefined) {
      this.logger?.warn('Failed to get L1 blob base fee', attempt);
    }

    // A speed-up that opted out of the sanity cap bids the market tip; maxGwei below still bounds the whole price.
    const skipSanityCap = attempt > 0 && gasConfigOverrides?.skipTipSanityCapOnSpeedUps;
    let priorityFee = skipSanityCap && uncappedPriorityFee !== undefined ? uncappedPriorityFee : strategyPriorityFee;

    // Apply minimum priority fee floor if configured
    if (gasConfig.minimumPriorityFeePerGas) {
      const minimumPriorityFee = BigInt(Math.trunc(gasConfig.minimumPriorityFeePerGas * Number(WEI_CONST)));
      if (priorityFee < minimumPriorityFee) {
        this.logger?.debug('Applying minimum priority fee floor', {
          calculatedPriorityFee: formatGwei(priorityFee),
          minimumPriorityFeePerGas: gasConfig.minimumPriorityFeePerGas,
          appliedFee: formatGwei(minimumPriorityFee),
        });
        priorityFee = minimumPriorityFee;
      }
    }
    let maxFeePerGas = baseFee;

    let maxFeePerBlobGas = blobBaseFee ?? 0n;

    // Bump base fee so it's valid for next blocks if it stalls
    const numBlocks = Math.ceil(gasConfig.stallTimeMs! / BLOCK_TIME_MS);
    for (let i = 0; i < numBlocks; i++) {
      // each block can go up 12.5% from previous baseFee
      // ceil, (a+b-1)/b, to avoid truncation at small values (e.g. 1 wei blob base fee)
      maxFeePerGas = (maxFeePerGas * (1_000n + 125n) + 999n) / 1_000n;
      // same for blob gas fee
      maxFeePerBlobGas = (maxFeePerBlobGas * (1_000n + 125n) + 999n) / 1_000n;
    }

    if (attempt > 0) {
      const configBump =
        gasConfig.priorityFeeRetryBumpPercentage ?? defaultL1TxUtilsConfig.priorityFeeRetryBumpPercentage!;

      // if this is a blob tx, we have to use the blob bump percentage
      const minBumpPercentage = isBlobTx ? MIN_BLOB_REPLACEMENT_BUMP_PERCENTAGE : MIN_REPLACEMENT_BUMP_PERCENTAGE;

      const bumpPercentage = configBump > minBumpPercentage ? configBump : minBumpPercentage;
      // Calculate minimum required fees based on previous attempt
      // multiply by 100 & divide by 100 to maintain some precision
      const minPriorityFee =
        (previousFeesPerGas!.maxPriorityFeePerGas * (100_00n + BigInt(bumpPercentage * 1_00))) / 100_00n;
      const minMaxFee = (previousFeesPerGas!.maxFeePerGas * (100_00n + BigInt(bumpPercentage * 1_00))) / 100_00n;

      // Apply bump percentage to competitive fee
      const competitivePriorityFee = (priorityFee * (100_00n + BigInt(configBump * 1_00))) / 100_00n;

      this.logger?.debug(`Speed-up attempt ${attempt}: using competitive fee strategy`, {
        networkEstimate: formatGwei(priorityFee),
        competitiveFee: formatGwei(competitivePriorityFee),
        minRequired: formatGwei(minPriorityFee),
        bumpPercentage: configBump,
      });

      // Use maximum between competitive fee and minimum required bump
      priorityFee = competitivePriorityFee > minPriorityFee ? competitivePriorityFee : minPriorityFee;
      const feeSource = priorityFee === competitivePriorityFee ? 'competitive' : 'minimum-bump';

      // Add the final priority fee to maxFeePerGas
      maxFeePerGas += priorityFee;
      maxFeePerGas = maxFeePerGas > minMaxFee ? maxFeePerGas : minMaxFee;

      this.logger?.debug(`Speed-up fee decision: using ${feeSource} fee`, {
        finalPriorityFee: formatGwei(priorityFee),
        skipSanityCap,
      });
    } else {
      // First attempt: apply configured bump percentage to competitive fee
      // multiply by 100 & divide by 100 to maintain some precision
      priorityFee = (priorityFee * (100_00n + BigInt((gasConfig.priorityFeeBumpPercentage || 0) * 1_00))) / 100_00n;
      this.logger?.debug('Initial transaction: using competitive fee from market analysis', {
        networkEstimate: formatGwei(priorityFee),
      });
      maxFeePerGas += priorityFee;
    }

    // maxGwei and maxBlobGwei are hard limits; when disabled (0), ABSOLUTE_MAX_FEE_PER_GAS_WEI still bounds fees.
    const effectiveMaxGwei = toEffectiveFeeCapWei(gasConfig.maxGwei);
    const effectiveMaxBlobGwei = toEffectiveFeeCapWei(gasConfig.maxBlobGwei);

    // Ensure we don't exceed maxGwei
    if (maxFeePerGas > effectiveMaxGwei) {
      maxFeePerGas = effectiveMaxGwei;
    }

    if (attempt > 0 && previousFeesPerGas) {
      const bump = isBlobTx ? MIN_BLOB_REPLACEMENT_BUMP_PERCENTAGE : MIN_REPLACEMENT_BUMP_PERCENTAGE;
      const minimum = minimumReplacementFee(previousFeesPerGas.maxFeePerGas, bump);
      if (effectiveMaxGwei < minimum) {
        throw new L1ReplacementFeeCapError('maxFeePerGas', minimum, effectiveMaxGwei);
      }
    }

    // Ensure priority fee doesn't exceed max fee
    const maxPriorityFeePerGas = priorityFee > maxFeePerGas ? maxFeePerGas : priorityFee;

    if (attempt > 0 && previousFeesPerGas?.maxFeePerBlobGas) {
      const previous = previousFeesPerGas.maxFeePerBlobGas;
      const minimum = minimumReplacementFee(previous, MIN_BLOB_REPLACEMENT_BUMP_PERCENTAGE);
      if (effectiveMaxBlobGwei < minimum) {
        throw new L1ReplacementFeeCapError('maxFeePerBlobGas', minimum, effectiveMaxBlobGwei);
      }

      const bumpPercentage =
        gasConfig.priorityFeeRetryBumpPercentage! > MIN_BLOB_REPLACEMENT_BUMP_PERCENTAGE
          ? gasConfig.priorityFeeRetryBumpPercentage!
          : MIN_BLOB_REPLACEMENT_BUMP_PERCENTAGE;

      // calculate min blob fee based on previous attempt
      const minBlobFee = (previous * (100_00n + BigInt(bumpPercentage * 1_00))) / 100_00n;

      // use max between current network values and min required values
      maxFeePerBlobGas = maxFeePerBlobGas > minBlobFee ? maxFeePerBlobGas : minBlobFee;
    }

    if (maxFeePerBlobGas > effectiveMaxBlobGwei) {
      maxFeePerBlobGas = effectiveMaxBlobGwei;
    }

    this.logger?.trace(
      `Computed L1 gas price max fee ${formatGwei(maxFeePerGas)} and max priority fee ${formatGwei(maxPriorityFeePerGas)}`,
      {
        attempt,
        baseFee: formatGwei(baseFee),
        maxFeePerGas: formatGwei(maxFeePerGas),
        maxPriorityFeePerGas: formatGwei(maxPriorityFeePerGas),
        blobBaseFee: formatGwei(blobBaseFee ?? 0n),
        maxFeePerBlobGas: formatGwei(maxFeePerBlobGas),
      },
    );

    return {
      maxFeePerGas,
      maxPriorityFeePerGas,
      ...(maxFeePerBlobGas && { maxFeePerBlobGas: maxFeePerBlobGas }),
    };
  }

  /**
   * Estimates gas and adds buffer
   */
  public async estimateGas(
    account: Account | Hex,
    request: L1TxRequest,
    _gasConfig?: L1TxUtilsConfig,
    _blobInputs?: L1BlobInputs,
  ): Promise<bigint> {
    const gasConfig = { ...this.config, ..._gasConfig };
    let initialEstimate = 0n;
    if (_blobInputs) {
      // @note requests with blobs also require maxFeePerBlobGas to be set.
      // Use 2x buffer for maxFeePerBlobGas to avoid stale fees and to pass EIP-4844 validation (even if it is a gas estimation call).
      // 1. maxFeePerBlobGas >= blobBaseFee
      // 2. account balance >= gas * maxFeePerGas + maxFeePerBlobGas * blobCount + value
      const feesPerGas = await this.getFeesPerGas(gasConfig, true, 0);
      const bufferedBlobFee = feesPerGas.maxFeePerBlobGas! * 2n;
      initialEstimate = await this.client.estimateGas({
        account,
        ...request,
        ..._blobInputs,
        maxFeePerBlobGas:
          bufferedBlobFee > ABSOLUTE_MAX_FEE_PER_GAS_WEI ? ABSOLUTE_MAX_FEE_PER_GAS_WEI : bufferedBlobFee,
        gas: MAX_L1_TX_LIMIT,
        blockTag: 'latest',
      });

      this.logger?.trace(`Estimated gas for blob tx: ${initialEstimate}`);
    } else {
      initialEstimate = await this.client.estimateGas({
        account,
        ...request,
        gas: MAX_L1_TX_LIMIT,
        blockTag: 'latest',
      });
      this.logger?.trace(`Estimated gas for non-blob tx: ${initialEstimate}`);
    }

    // Add buffer based on either fixed amount or percentage
    const withBuffer = this.bumpGasLimit(initialEstimate, gasConfig);

    return withBuffer;
  }

  async getTransactionStats(txHash: string): Promise<TransactionStats | undefined> {
    const tx = await this.client.getTransaction({ hash: txHash as Hex });
    if (!tx) {
      return undefined;
    }
    const calldata = hexToBytes(tx.input);
    return {
      sender: tx.from.toString(),
      transactionHash: tx.hash,
      calldataSize: calldata.length,
      calldataGas: getCalldataGasUsage(calldata),
    };
  }

  public async tryGetErrorFromRevertedTx(
    data: Hex,
    args: {
      args: readonly any[];
      functionName: string;
      abi: Abi;
      address: Hex;
    },
    blobInputs: (L1BlobInputs & { maxFeePerBlobGas: bigint }) | undefined,
    stateOverride: StateOverride = [],
  ) {
    try {
      await this.client.simulateContract({
        ...args,
        account: this.client.account,
        stateOverride,
      });
      this.logger?.trace('Simulated blob tx', { blobInputs });
      // If the above passes, we have a blob error. We cannot simulate blob txs, and failed txs no longer throw errors.
      // Strangely, the only way to throw the revert reason as an error and provide blobs is prepareTransactionRequest.
      // See: https://github.com/wevm/viem/issues/2075
      // This throws a EstimateGasExecutionError with the custom error information:
      const request = blobInputs
        ? {
            account: this.client.account,
            to: args.address,
            data,
            blobs: blobInputs.blobs,
            kzg: blobInputs.kzg,
            maxFeePerBlobGas: blobInputs.maxFeePerBlobGas,
          }
        : {
            account: this.client.account,
            to: args.address,
            data,
          };
      this.logger?.trace('Preparing tx', { request });
      await this.client.prepareTransactionRequest(request);
      this.logger?.trace('Prepared tx');
      return undefined;
    } catch (simulationErr: any) {
      // If we don't have a ContractFunctionExecutionError, we have a blob related error => use getContractError to get the error msg.
      const contractErr =
        simulationErr.name === 'ContractFunctionExecutionError'
          ? simulationErr
          : getContractError(simulationErr as BaseError, {
              args: [],
              abi: args.abi,
              functionName: args.functionName,
              address: args.address,
            });
      if (contractErr.name === 'ContractFunctionExecutionError') {
        const execErr = contractErr as ContractFunctionExecutionError;
        return tryGetCustomErrorNameContractFunction(execErr);
      }
      this.logger?.error(`Error getting error from simulation`, simulationErr);
    }
  }

  public async simulate(
    request: L1TxRequest & { gas?: bigint; from?: Hex },
    blockOverrides: BlockOverrides<bigint, number> = {},
    stateOverrides: StateOverride = [],
    abi: Abi = RollupAbi,
    _gasConfig?: L1TxUtilsConfig & { fallbackGasEstimate?: bigint },
  ): Promise<L1SimulationResult> {
    const gasConfig = { ...this.config, ..._gasConfig };

    const call: any = {
      to: request.to!,
      data: request.data,
      ...(request.from && { from: request.from }),
    };

    return await this._simulate(call, blockOverrides, stateOverrides, gasConfig, abi);
  }

  protected async _simulate(
    call: any,
    blockOverrides: BlockOverrides<bigint, number> = {},
    stateOverrides: StateOverride = [],
    gasConfig: L1TxUtilsConfig & { fallbackGasEstimate?: bigint },
    abi: Abi,
  ): Promise<L1SimulationResult> {
    const simulateBlocks = () =>
      this.client.simulateBlocks({
        validation: false,
        blocks: [
          {
            blockOverrides,
            stateOverrides,
            calls: [call],
          },
        ],
      });

    // Only the request itself is wrapped, so that transport-level rejections are never confused with an
    // execution revert (whose decoded revert string could well mention insufficient funds too).
    let result: Awaited<ReturnType<typeof simulateBlocks>>;
    try {
      result = await simulateBlocks();
    } catch (err) {
      if (getErrorCause(err, MethodNotFoundRpcError) || getErrorCause(err, MethodNotSupportedRpcError)) {
        if (gasConfig.fallbackGasEstimate) {
          this.logger?.warn(
            `Node does not support eth_simulateV1 API. Using fallback gas estimate: ${gasConfig.fallbackGasEstimate}`,
          );
          return { gasUsed: gasConfig.fallbackGasEstimate, result: '0x' as `0x${string}` };
        }
        this.logger?.error('Node does not support eth_simulateV1 API');
      }
      if (isInsufficientFundsRpcError(err)) {
        const rpcError = getErrorCause(err, RpcRequestError);
        const providerMessage = rpcError?.details ?? (err instanceof Error ? err.message : String(err));
        const gas = call?.gas !== undefined ? `, gas ${call.gas}` : '';
        throw new Error(
          `L1 node rejected the eth_simulateV1 request with an insufficient funds error before executing it ` +
            `(sender ${call?.from ?? 'unknown'}${gas}): ${providerMessage}`,
          { cause: err },
        );
      }
      throw err;
    }

    const simulatedCall = result[0].calls[0];
    if (simulatedCall.status === 'failure') {
      this.logger?.error('L1 transaction simulation failed', simulatedCall.error);
      const decodedError = decodeErrorResult({ abi, data: simulatedCall.data });

      throw new Error(
        `L1 transaction simulation failed with error ${decodedError.errorName}(${decodedError.args?.join(',')})`,
      );
    }
    this.logger?.debug(`L1 transaction simulation succeeded`, { ...simulatedCall });
    // The transaction gas limit must cover the top-level call, not the enclosing simulated block: under
    // multidimensional gas accounting a block's gasUsed is the max across dimensions while a transaction is
    // charged for their sum, so block gas can be lower than what the transaction itself needs.
    return {
      gasUsed: simulatedCall.gasUsed,
      maxUsedGas: simulatedCall.maxUsedGas,
      result: simulatedCall.data as `0x${string}`,
    };
  }

  public bumpGasLimit(gasLimit: bigint, _gasConfig?: L1TxUtilsConfig): bigint {
    const gasConfig = { ...this.config, ..._gasConfig };
    const bumpedGasLimit = gasLimit + (gasLimit * BigInt((gasConfig?.gasLimitBufferPercentage || 0) * 1_00)) / 100_00n;

    const cleanGasConfig = pickBy(gasConfig, (_, key) => key in l1TxUtilsConfigMappings);
    this.logger?.trace(`Bumping gas limit from ${gasLimit} to ${bumpedGasLimit}`, {
      gasLimit,
      gasConfig: cleanGasConfig,
      bumpedGasLimit,
    });
    return bumpedGasLimit;
  }
}
