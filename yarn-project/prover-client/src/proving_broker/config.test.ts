import { getConfigFromMappings } from '@aztec-labs/foundation/config';

import { type ProverAgentConfig, proverAgentConfigMappings } from './config.js';

describe('prover agent config', () => {
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    env = process.env;
    process.env = {};
  });

  afterEach(() => {
    process.env = env;
  });

  it('parses PROVER_TEST_DELAY_TYPE regardless of case', () => {
    process.env.PROVER_TEST_DELAY_TYPE = 'Realistic';

    const config = getConfigFromMappings<ProverAgentConfig>(proverAgentConfigMappings);

    expect(config.proverTestDelayType).toBe('realistic');
  });

  it('rejects an unknown PROVER_TEST_DELAY_TYPE, naming the variable and the accepted values', () => {
    process.env.PROVER_TEST_DELAY_TYPE = 'realstic';

    expect(() => getConfigFromMappings<ProverAgentConfig>(proverAgentConfigMappings)).toThrow(
      /PROVER_TEST_DELAY_TYPE.*must be one of fixed, realistic/,
    );
  });
});
