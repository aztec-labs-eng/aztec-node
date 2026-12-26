import { ErrorsAbi } from '@aztec-foundation/l1-artifacts/ErrorsAbi';

import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { Logger } from '@aztec-labs/foundation/log';
import {
  type Abi,
  type AbiItem,
  BaseError,
  type ContractEventName,
  ContractFunctionRevertedError,
  type DecodeEventLogReturnType,
  type FormattedTransaction,
  type Hex,
  type Log,
  decodeErrorResult,
  decodeEventLog,
} from 'viem';
import { formatAbiItem, formatAbiParams } from 'viem/utils';

export interface L2Claim {
  claimSecret: Fr;
  claimAmount: Fr;
  messageHash: Hex;
  messageLeafIndex: bigint;
}

export class FormattedViemError extends Error {
  metaMessages?: any[];

  constructor(message: string, metaMessages?: any[], options?: ErrorOptions) {
    super(message, options);
    this.name = 'FormattedViemError';
    this.metaMessages = metaMessages;
  }

  /** Omits raw viem `cause` payloads (e.g. full blob tx hex / ABIs) when serialized by loggers. */
  public toJSON() {
    return {
      ...(this.metaMessages !== undefined && {
        metaMessages: this.metaMessages.map(msg => (typeof msg === 'string' ? truncateErrorMessage(msg) : msg)),
      }),
    };
  }
}

export function extractEvent<
  const TAbi extends Abi | readonly unknown[],
  TEventName extends ContractEventName<TAbi>,
  TEventType = DecodeEventLogReturnType<TAbi, TEventName, Hex[], undefined, true>,
>(
  logs: Log[],
  address: Hex,
  abi: TAbi,
  eventName: TEventName,
  filter?: (log: TEventType) => boolean,
  logger?: Logger,
): TEventType {
  const event = tryExtractEvent(logs, address, abi, eventName, filter, logger);
  if (!event) {
    throw new Error(`Failed to find matching event ${eventName} for contract ${address}`);
  }
  return event;
}

export function tryExtractEvent<
  const TAbi extends Abi | readonly unknown[],
  TEventName extends ContractEventName<TAbi>,
  TEventType = DecodeEventLogReturnType<TAbi, TEventName, Hex[], undefined, true>,
>(
  logs: Log[],
  address: Hex,
  abi: TAbi,
  eventName: TEventName,
  filter?: (log: TEventType) => boolean,
  logger?: Logger,
): TEventType | undefined {
  for (const log of logs) {
    if (log.address.toLowerCase() === address.toLowerCase()) {
      try {
        const decodedEvent = decodeEventLog({ abi, ...log });
        if (decodedEvent.eventName === eventName) {
          const matchingEvent = decodedEvent as TEventType;
          if (!filter || filter(matchingEvent)) {
            return matchingEvent;
          }
        }
      } catch (err) {
        logger?.warn(`Failed to decode event log for contract ${address}: ${err}`);
      }
    }
  }
}

export function prettyLogViemErrorMsg(err: any) {
  if (err instanceof BaseError) {
    const revertError = err.walk(err => err instanceof ContractFunctionRevertedError);
    if (revertError instanceof ContractFunctionRevertedError) {
      const errorName = revertError.data?.errorName ?? '';
      const args =
        revertError.metaMessages && revertError.metaMessages?.length > 1 ? revertError.metaMessages[1].trimStart() : '';
      return `${errorName}${args}`;
    }
  }
  return err?.message ?? err;
}

export function mergeAbis(abis: Abi[]): Abi {
  let merged: Abi = [];
  const seen = new Set<string>();

  for (const abi of abis) {
    for (const item of abi) {
      const key = getAbiItemKey(item);
      if (!seen.has(key)) {
        seen.add(key);
        merged = [...merged, item];
      }
    }
  }

  return merged;
}

function getAbiItemKey(item: AbiItem): string {
  if (item.type === 'function') {
    const signature = formatAbiItem(item);
    const outputs = formatAbiParams(item.outputs);
    const stateMutability = typeof item.stateMutability === 'string' ? item.stateMutability : '';
    return `function:${signature}:${outputs}:${stateMutability}`;
  }

  if (item.type === 'event') {
    const signature = formatAbiItem(item);
    const indexed = (item.inputs ?? []).map(input => ((input as { indexed?: boolean }).indexed ? '1' : '0')).join('');
    const anonymous = item.anonymous ? 'anonymous' : 'not-anonymous';
    return `event:${signature}:${indexed}:${anonymous}`;
  }

  if (item.type === 'error') {
    const signature = formatAbiItem(item);
    return `error:${signature}`;
  }

  if (item.type === 'constructor') {
    const inputs = formatAbiParams(item.inputs);
    const stateMutability = typeof item.stateMutability === 'string' ? item.stateMutability : '';
    return `constructor::${inputs}:${stateMutability}`;
  }

  if (item.type === 'fallback' || item.type === 'receive') {
    const stateMutability = typeof item.stateMutability === 'string' ? item.stateMutability : '';
    return `${item.type}:::${stateMutability}`;
  }

  return 'unknown';
}

/** Returns the data that an error or one of its causes holds, such as that of a revert. */
export function getNestedErrorData(error: unknown): Hex | undefined {
  // If nothing, bail
  if (!error) {
    return undefined;
  }

  // If it's an object with a `data` property, return it
  // (Remember to check TS type-safely or cast as needed)
  if (typeof error === 'object' && error !== null && 'data' in error) {
    const possibleData = error.data;
    if (typeof possibleData === 'string' && possibleData.startsWith('0x')) {
      return possibleData as Hex;
    }
  }

  // If it has a `cause`, recurse
  if (typeof error === 'object' && error !== null && 'cause' in error) {
    return getNestedErrorData(error.cause);
  }

  // Not found
  return undefined;
}

/**
 * Truncates an error message to a safe length for log renderers.
 * LogExplorer can only render up to 2500 characters in its summary view.
 * We cap at 2000 to leave room for decorating context added by callers.
 */
function truncateErrorMessage(message: string): string {
  const MAX = 2000;
  const CHUNK = 950;
  if (message.length <= MAX) {
    return message;
  }
  const truncated = message.length - 2 * CHUNK;
  return message.slice(0, CHUNK) + `...${truncated} characters truncated...` + message.slice(-CHUNK);
}

/**
 * Formats a Viem error into a FormattedViemError instance.
 * @param error - The error to format.
 * @param abi - The ABI to use for decoding.
 * @returns A FormattedViemError instance.
 */
export function formatViemError(error: any, abi: Abi = ErrorsAbi): FormattedViemError {
  // If error is already a FormattedViemError, return it as is
  if (error instanceof FormattedViemError) {
    return error;
  }

  const originalError = error;

  // First try to decode as a custom error using the ABI
  try {
    const data = getNestedErrorData(error);
    if (data) {
      // Try to decode the error data using the ABI
      const decoded = decodeErrorResult({
        abi,
        data,
      });
      if (decoded) {
        return new FormattedViemError(`${decoded.errorName}(${decoded.args?.join(', ') ?? ''})`, error?.metaMessages, {
          cause: originalError,
        });
      }
    }

    // If it's a BaseError, try to get the custom error through ContractFunctionRevertedError
    if (error instanceof BaseError) {
      const revertError = error.walk(err => err instanceof ContractFunctionRevertedError);

      if (revertError instanceof ContractFunctionRevertedError) {
        let errorName = revertError.data?.errorName;
        if (!errorName) {
          errorName = revertError.signature ?? '';
        }
        const args =
          revertError.metaMessages && revertError.metaMessages?.length > 1
            ? revertError.metaMessages[1].trimStart()
            : '';
        return new FormattedViemError(`${errorName}${args}`, error?.metaMessages, { cause: originalError });
      }
    }
  } catch {
    // If decoding fails, we fall back to the original formatting
  }

  // Strip ABI from the error object before formatting
  if (error && typeof error === 'object') {
    // Create a clone to avoid modifying the original
    const errorClone = structuredClone(error);

    // Helper function to recursively remove ABI properties

    // Strip ABIs from the clone
    stripAbis(errorClone);

    // Use the cleaned clone for further processing
    error = errorClone;
  }

  // If it's a regular Error instance, return it with its message
  if (error instanceof Error) {
    const { message, metaMessages }: Error & { metaMessages?: string[] } = error;
    return new FormattedViemError(truncateErrorMessage(message), metaMessages, { cause: originalError });
  }

  return new FormattedViemError(truncateErrorMessage(String(error)), undefined, { cause: originalError });
}

/**
 * Describes an error in one short text without the URLs that it mentions, since those of RPCs can hold credentials. The
 * messages of viem also have the body of the request, so use this instead of logging its errors.
 */
export function describeErrorWithoutUrls(error: unknown): string {
  // Viem copies the short message of the cause, which is undefined if the cause is not an error of viem.
  if (error instanceof BaseError && !error.shortMessage) {
    return error.cause ? describeErrorWithoutUrls(error.cause) : error.name;
  }
  const message =
    error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : String(error);
  return message.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]');
}

/**
 * Removes hex data from every text in an error, its causes and the objects that they hold. Changes them in place, so that
 * they keep their types. Errors of viem include the body of the request that failed, which can have a transaction that
 * was signed but not meant to be seen.
 */
export function redactFromError(error: unknown, secret: Hex): void {
  // A server can repeat the data in another case or without the prefix.
  const pattern = new RegExp(`(0x)?${secret.slice(2)}`, 'gi');
  const pending = [error];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null || seen.has(value)) {
      continue;
    }
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const property = tryGet(value, key);
      if (typeof property !== 'string') {
        pending.push(property);
        continue;
      }
      const redacted = property.replace(pattern, '[redacted]');
      if (redacted !== property) {
        Reflect.set(value, key, redacted);
      }
    }
  }
}

/** Reads a property, unless it is a getter that throws, which must not hide the error that holds it. */
function tryGet(object: object, key: PropertyKey): unknown {
  try {
    return Reflect.get(object, key);
  } catch {
    return undefined;
  }
}

function stripAbis(obj: any) {
  if (!obj || typeof obj !== 'object') {
    return;
  }

  // Delete ABI property at current level
  if ('abi' in obj) {
    delete obj.abi;
  }

  // Process cause property
  if (obj.cause) {
    stripAbis(obj.cause);
  }

  // Process arrays and objects
  Object.values(obj).forEach(value => {
    if (value && typeof value === 'object') {
      stripAbis(value);
    }
  });
}

/**
 * Best-effort decode of a raw revert payload (`0x...`) against an ABI.
 * Returns a human-readable `ErrorName(arg1, arg2, ...)` string, or `undefined` if the selector
 * is unknown or the payload is empty. Use to surface decoded error names alongside the raw
 * payload in log lines for operators.
 */
export function tryDecodeRevertReason(data: Hex | undefined, abi: Abi): string | undefined {
  if (!data || data === '0x') {
    return undefined;
  }
  try {
    const decoded = decodeErrorResult({ abi, data });
    return `${decoded.errorName}(${decoded.args?.join(', ') ?? ''})`;
  } catch {
    return undefined;
  }
}

export function tryGetCustomErrorName(err: any) {
  try {
    // See https://viem.sh/docs/contract/simulateContract#handling-custom-errors
    if (err.name === 'ViemError' || err.name === 'ContractFunctionExecutionError') {
      const baseError = err as BaseError;
      const revertError = baseError.walk(err => (err as Error).name === 'ContractFunctionRevertedError');
      if (revertError) {
        return (revertError as ContractFunctionRevertedError).data?.errorName;
      }
    }
  } catch {
    return undefined;
  }
}

/**
 * Type guard to check if a transaction is a blob transaction (EIP-4844).
 * Blob transactions have maxFeePerBlobGas and blobVersionedHashes fields.
 */
export function isBlobTransaction(tx: FormattedTransaction): tx is FormattedTransaction & {
  maxFeePerBlobGas: bigint;
  blobVersionedHashes: readonly Hex[];
} {
  return (
    'maxFeePerBlobGas' in tx &&
    tx.maxFeePerBlobGas !== undefined &&
    'blobVersionedHashes' in tx &&
    tx.blobVersionedHashes !== undefined
  );
}

/**
 * Calculates a percentile from an array of bigints
 */
export function calculatePercentile(values: bigint[], percentile: number): bigint {
  if (values.length === 0) {
    return 0n;
  }
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const index = Math.ceil((sorted.length - 1) * (percentile / 100));
  return sorted[index];
}
