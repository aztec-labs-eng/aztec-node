import type { LiveAccountType } from '@aztec-labs/relay-testing/live';
import { isAbsolute } from 'path';
import { z } from 'zod';

// The tests run in another directory than the command that starts them.
const pathSchema = z.string().refine(isAbsolute, 'It has to be an absolute path');

/**
 * What the tests of the relayers need, from the environment. The endpoints are of the network, and not of the namespace
 * that has the relayers. All of it is what `aztec relay-test setup` used.
 */
const relayerTestConfigSchema = z.object({
  /** Separated by commas. */
  RELAY_TEST_L1_RPC_URLS: z.string().transform(urls => urls.split(',').map(url => url.trim())),
  RELAY_TEST_NODE_URL: z.string(),
  RELAY_TEST_MANIFEST: pathSchema,
  /** Where the setup saved what it did. */
  RELAY_TEST_DIRECTORY: pathSchema,
  /** JSON file with the L1 accounts of operators `a` and `b`, as `aztec relay-test run --operators` takes it. */
  RELAY_TEST_OPERATORS: pathSchema,
  RELAY_TEST_L1_PRIVATE_KEY: z.string(),
  RELAY_TEST_L2_ACCOUNT: z.string(),
  RELAY_TEST_L2_ACCOUNT_TYPE: z.enum(['schnorr', 'schnorr_initializerless']).default('schnorr'),
  RELAY_TEST_L2_SIGNING_KEY: z.string(),
});

export type RelayerTestConfig = Omit<z.infer<typeof relayerTestConfigSchema>, 'RELAY_TEST_L2_ACCOUNT_TYPE'> & {
  RELAY_TEST_L2_ACCOUNT_TYPE: LiveAccountType;
};

/** Reads the configuration. The errors have the names of what is missing or wrong, and never the values. */
export function readRelayerTestConfig(env: unknown): RelayerTestConfig {
  const { data, error } = relayerTestConfigSchema.safeParse(env);
  if (!data) {
    const problems = error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`);
    throw new Error(`The tests of the relayers cannot run. ${problems.join('. ')}`);
  }
  return data;
}
