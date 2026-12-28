import { InvalidArgumentError } from 'commander';
import { parseEther } from 'viem';

/** Reads an amount with 18 decimals. */
export function parseAmount(value: string): bigint {
  if (!/^\d+(\.\d{1,18})?$/.test(value)) {
    throw new InvalidArgumentError('It is not an amount, such as 1.5.');
  }
  return parseEther(value);
}
