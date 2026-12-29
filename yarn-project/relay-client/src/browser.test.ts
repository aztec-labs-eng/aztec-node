import { loadInBrowser } from '@aztec-labs/relay-lib/test/browser';
import { fileURLToPath } from 'url';
import { runInContext } from 'vm';

/** Creates a client for a release that nobody deployed. */
const SCRIPT = `(async () => {
  const { RelayClient, EthAddress } = library;
  const info = { l1ChainId: 1, rollupVersion: 6, l1ContractAddresses: { rollupAddress: EthAddress.fromNumber(3) } };
  const node = { getNodeInfo: () => Promise.resolve(info) };
  try {
    await RelayClient.create({ node, l1Client: {}, release: '0.0.1' });
  } catch (err) {
    return err.reason;
  }
})()`;

describe('browser bundle', () => {
  it('creates a client without anything from Node.js', async () => {
    const { page, nodeImports } = await loadInBrowser(
      `
        export * from './index.ts';
        export { EthAddress } from '@aztec-labs/foundation/eth-address';
      `,
      fileURLToPath(new URL('.', import.meta.url)),
    );
    expect(nodeImports).toEqual([]);
    expect(await runInContext(SCRIPT, page)).toBe('unknown_deployment');
  });
});
