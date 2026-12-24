import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { zodFor } from '@aztec-labs/foundation/schemas';
import { z } from 'zod';

import type { AztecAddress } from '../aztec-address/index.js';
import { type ApiSchemaFor, optional, schemas } from '../schemas/index.js';

export const RelayerStates = [
  /** Not started yet, or stopped with the node. */
  'stopped',
  /** Checking the vault for the first time, or starting its components. */
  'starting',
  /** Hit an error that may go away, and is trying again. */
  'retrying',
  /** Needs the operator: the vault does not fit this node. */
  'misconfigured',
  'running',
  /** Cannot run until the node restarts, because a component did not stop after an error. */
  'failed',
] as const;

/** What a relayer is doing. Only `running` means that it works. */
export type RelayerState = (typeof RelayerStates)[number];

/** Status of the relayer of a node. Has no keys and no RPC URLs. */
export type RelayerStatus = {
  state: RelayerState;
  /** The last error, which may be from before the relayer got to its current state. */
  lastError?: {
    message: string;
    /** When it happened, as a Unix timestamp in milliseconds. */
    timestamp: number;
  };
  /** The contracts that the relayer works with. Set once they have been checked against the node's rollup. */
  deployment?: {
    l1ChainId: number;
    rollupVersion: number;
    ledger: AztecAddress;
    vault: EthAddress;
  };
  /** L1 accounts that send the transactions of the relayer. */
  publishers: EthAddress[];
  /** L1 address that receives what the relayer earns. */
  payee: EthAddress;
};

const RelayerStatusSchema = zodFor<RelayerStatus>()(
  z.object({
    state: z.enum(RelayerStates),
    lastError: optional(z.object({ message: z.string(), timestamp: z.number() })),
    deployment: optional(
      z.object({
        l1ChainId: z.number(),
        rollupVersion: z.number(),
        ledger: schemas.AztecAddress,
        vault: schemas.EthAddress,
      }),
    ),
    publishers: z.array(schemas.EthAddress),
    payee: schemas.EthAddress,
  }),
);

/** JSON RPC admin interface to the relayer of a node. */
export interface RelayerApi {
  /** Returns what the relayer is doing, and why it is not running if it is not. */
  getStatus(): Promise<RelayerStatus>;
}

/** Schemas for relayer API functions. */
export const RelayerApiSchema: ApiSchemaFor<RelayerApi> = {
  getStatus: z.function({ input: z.tuple([]), output: RelayerStatusSchema }),
};
