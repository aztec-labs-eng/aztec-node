import { asyncMap } from '@aztec-labs/foundation/async-map';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { Buffer } from 'buffer';

import { type L1Fixture, type L1Fixtures, computeL1Fixtures } from '../l1_fixtures.js';
import { type L2Fixture, type L2TokenFixtures, computeL2TokenFixtures, computeScenarioApp } from '../l2_fixtures.js';
import type { LiveConfig } from './journal.js';
import { LIVE_APPS, LIVE_APP_NAMES, type LiveAppName } from './run.js';

/** All the contracts of a test deployment. */
export type LiveFixtures = {
  l1: L1Fixtures;
  /** Resolver that sends relayers to a host that is not in their lists. */
  unlistedResolver: L1Fixture;
  l2: L2TokenFixtures;
  apps: Record<LiveAppName, L2Fixture>;
};

/** Computes the contracts of a test deployment. It sends nothing. */
export async function computeLiveFixtures(config: LiveConfig): Promise<LiveFixtures> {
  const { ledger, vault, l1Account, l2Account, recipient, recovery, rollup, serverHost, unlistedHost, salt } = config;
  const l1Params = { operator: l1Account, recipient, rollup, serverHost, salt: salt.toString() };
  const l1 = computeL1Fixtures(l1Params);
  const { resolver: unlistedResolver } = computeL1Fixtures({ ...l1Params, serverHost: unlistedHost });
  const l2 = await computeL2TokenFixtures({ operator: l2Account, salt }, l1);
  const apps = await asyncMap(LIVE_APP_NAMES, async name => {
    const appSalt = await poseidon2Hash([salt, Fr.fromBufferReduce(Buffer.from(name.padStart(32, '\0')))]);
    const params = { operator: l2Account, deployment: { ledger, vault }, recovery, serverHost, salt: appSalt };
    const targets = name === 'unlisted-host' ? { ...l1, resolver: unlistedResolver } : l1;
    return [name, await computeScenarioApp(params, LIVE_APPS[name], targets, l2)] as const;
  });
  return { l1, unlistedResolver, l2, apps: Object.fromEntries(apps) as Record<LiveAppName, L2Fixture> };
}
