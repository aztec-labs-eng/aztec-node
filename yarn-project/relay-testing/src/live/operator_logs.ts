import { compactArray } from '@aztec-labs/foundation/collection';
import { schemas } from '@aztec-labs/foundation/schemas';
import type { Hex } from 'viem';
import { z } from 'zod';

const hexSchema = schemas.HexStringWith0x;

/** What the logs of the nodes of an operator say that the chain does not. */
export type OperatorEvent = {
  /** In milliseconds. */
  time: number;
} & (
  | { type: 'proof-started'; fromCheckpoint: number; toCheckpoint: number }
  /** Sent to one builder for one block, whether or not it took it. */
  | { type: 'proof-offered'; bundleId: string; hash: Hex; targetBlockNumber: bigint; status: string }
  /** Goes after the proof of the same bundle. */
  | { type: 'exit-signed'; bundleId: string; requestId: string; targetBlockNumber: bigint; hash?: Hex }
  /** By whatever way it got to the chain. */
  | { type: 'proof-published'; hash: Hex }
);

const eventSchema = z.union([
  z
    .object({ uuid: z.string(), fromCheckpoint: z.number(), toCheckpoint: z.number(), message: z.string() })
    .refine(({ message }) => message.startsWith('Created EpochSession'))
    .transform(({ fromCheckpoint, toCheckpoint }) => ({
      type: 'proof-started' as const,
      fromCheckpoint,
      toCheckpoint,
    })),
  z
    .object({
      message: z.string().startsWith('Offered the proof of epoch'),
      id: z.string(),
      hash: hexSchema,
      targetBlockNumber: schemas.BigInt,
      status: z.string(),
    })
    .transform(({ id: bundleId, hash, targetBlockNumber, status }) => ({
      type: 'proof-offered' as const,
      bundleId,
      hash,
      targetBlockNumber,
      status,
    })),
  z
    .object({
      message: z.string().startsWith('Signed an exit for relay request'),
      id: z.string(),
      bundleId: z.string(),
      targetBlockNumber: schemas.BigInt,
      hash: hexSchema.optional(),
    })
    .transform(({ id: requestId, bundleId, targetBlockNumber, hash }) => ({
      type: 'exit-signed' as const,
      requestId,
      bundleId,
      targetBlockNumber,
      hash,
    })),
  z
    .object({ message: z.string().startsWith('Published epoch proof'), transactionHash: hexSchema })
    .transform(({ transactionHash: hash }) => ({ type: 'proof-published' as const, hash })),
]);

const objectSchema = z.record(z.string(), z.unknown());

/**
 * Finds what matters to a report in the JSON logs of an operator. It takes a line for each entry, as a node prints them, or
 * an array with all, as Google Cloud exports them. Everything else is ignored, and never gets to a report.
 */
export function parseOperatorLogs(text: string): OperatorEvent[] {
  const all = parseJson(text);
  const entries = Array.isArray(all) ? all : text.split('\n').map(parseJson);
  return compactArray(entries.map(parseEntry)).sort((a, b) => a.time - b.time);
}

function parseEntry(entry: unknown): OperatorEvent | undefined {
  const { data: outer } = objectSchema.safeParse(entry);
  if (!outer) {
    return undefined;
  }
  const { data: payload = outer } = objectSchema.safeParse(outer.jsonPayload);
  const { data: event } = eventSchema.safeParse({ ...payload, message: payload.message ?? payload.msg });
  const time = [payload.time, outer.timestamp, payload.timestamp].map(toMilliseconds).find(ms => ms !== undefined);
  return event && time !== undefined ? { ...event, time } : undefined;
}

function toMilliseconds(value: unknown): number | undefined {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? undefined : time;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
