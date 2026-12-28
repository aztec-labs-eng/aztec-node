import { inspect } from '@aztec-labs/foundation/inspect';

import { redactConfig, setupEnvironment } from '../spartan/utils/config.js';

describe('configuration of the Spartan tests', () => {
  it('is logged without its secrets', () => {
    const secrets = {
      L1_RPC_URLS_JSON: 'https://rpc.test/secret-of-the-rpc',
      L1_ACCOUNT_MNEMONIC: 'secret words',
      FUNDING_PRIVATE_KEY: '0xsecret',
    };
    const config = setupEnvironment({ NAMESPACE: 'some-network', ...secrets });
    // What the tests use still has them.
    expect(config).toMatchObject(secrets);
    const logged = redactConfig(config);
    expect(inspect(logged)).not.toContain('secret');
    expect(logged.NAMESPACE).toBe('some-network');
    // Whether each one is there still helps to find what is wrong.
    expect(logged.FUNDING_PRIVATE_KEY).toBeDefined();
    expect(logged.AZTEC_ADMIN_API_KEY).toBeUndefined();
  });
});
