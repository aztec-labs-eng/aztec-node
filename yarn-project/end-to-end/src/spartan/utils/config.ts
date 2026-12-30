import { createLogger } from '@aztec-labs/aztec.js/log';
import { mapValues } from '@aztec-labs/foundation/collection';
import { schemas } from '@aztec-labs/foundation/schemas';
import { z } from 'zod';

const logger = createLogger('e2e:k8s-utils');

const testConfigSchema = z.object({
  NAMESPACE: z.string().default('scenario'),
  REAL_VERIFIER: schemas.Boolean.optional().default(true),
  DEBUG_FORCE_TX_PROOF_VERIFICATION: schemas.Boolean.optional().default(true),
  CREATE_ETH_DEVNET: schemas.Boolean.optional().default(false),
  L1_RPC_URLS_JSON: z.string().optional(),
  L1_ACCOUNT_MNEMONIC: z.string().optional(),
  AZTEC_SLOT_DURATION: z.coerce.number().optional().default(24),
  AZTEC_EPOCH_DURATION: z.coerce.number().optional().default(32),
  AZTEC_PROOF_SUBMISSION_WINDOW: z.coerce.number().optional().default(5),
  AZTEC_LAG_IN_EPOCHS_FOR_VALIDATOR_SET: z.coerce.number().optional().default(2),
  FUNDING_PRIVATE_KEY: z.string().optional(),
  AZTEC_ADMIN_API_KEY: z.string().optional(),
});

export type TestConfig = z.infer<typeof testConfigSchema>;

/** Values that give access to something. The URLs of the RPCs often have a key. */
const SECRET_KEYS: (keyof TestConfig)[] = [
  'L1_RPC_URLS_JSON',
  'L1_ACCOUNT_MNEMONIC',
  'FUNDING_PRIVATE_KEY',
  'AZTEC_ADMIN_API_KEY',
];

/** Returns a configuration that can be logged, which only says whether each secret is set. */
export function redactConfig(config: TestConfig): Record<string, unknown> {
  return mapValues(config, (value, key) => (value && SECRET_KEYS.includes(key) ? '[Redacted]' : value));
}

export function setupEnvironment(env: unknown): TestConfig {
  const config = testConfigSchema.parse(env);
  logger.warn(`Loaded env config`, redactConfig(config));
  return config;
}
