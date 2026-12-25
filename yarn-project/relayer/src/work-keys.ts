import type { Fr } from '@aztec-labs/foundation/curves/bn254';

const EXECUTION_PREFIX = 'execute:';

/** Returns the key with which the journal of L1 attempts records the execution of a request. */
export function getExecutionWorkKey(id: Fr): string {
  return `${EXECUTION_PREFIX}${id}`;
}

export function isExecutionWorkKey(key: string): boolean {
  return key.startsWith(EXECUTION_PREFIX);
}

/** Returns the ID of the request that a key is for, or undefined if it is not for an execution. */
export function getExecutedRequestId(key: string): string | undefined {
  return isExecutionWorkKey(key) ? key.slice(EXECUTION_PREFIX.length) : undefined;
}
