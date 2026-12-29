import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import type { LiveAppAddresses, LiveConfig } from '../journal.js';
import { LIVE_APP_NAMES } from '../run.js';

/** Returns what a journal is for, with addresses that nothing has. */
export function makeLiveConfig(overrides: Partial<LiveConfig> = {}): LiveConfig {
  return {
    l1ChainId: 31337,
    rollup: EthAddress.fromNumber(1),
    rollupVersion: 5,
    ledger: AztecAddress.fromBigIntUnsafe(2n),
    vault: EthAddress.fromNumber(3),
    l1Account: EthAddress.fromNumber(4),
    l2Account: AztecAddress.fromBigIntUnsafe(5n),
    recipient: EthAddress.fromNumber(6),
    recovery: EthAddress.fromNumber(7),
    serverHost: 'relay.test',
    unlistedHost: 'unlisted.test',
    salt: new Fr(8),
    ...overrides,
  };
}

/** Returns addresses for the apps, which nothing has. */
export function makeLiveApps(): LiveAppAddresses {
  const entries = LIVE_APP_NAMES.map((name, i) => [name, AztecAddress.fromBigIntUnsafe(100n + BigInt(i))]);
  return Object.fromEntries(entries);
}

/** Creates an empty directory that goes away with the test. */
export async function makeTemporaryDirectory(): Promise<AsyncDisposable & { path: string }> {
  const path = await mkdtemp(join(tmpdir(), 'relay-live-'));
  return { path, [Symbol.asyncDispose]: () => rm(path, { recursive: true, force: true }) };
}
