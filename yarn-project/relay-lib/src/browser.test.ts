import { build } from 'esbuild';
import { builtinModules } from 'module';
import { fileURLToPath } from 'url';
import { createContext, runInContext } from 'vm';

/** It checks that `tty.isatty` exists before calling it, so it works with the empty module that bundlers give it. */
const TOLERATED_IMPORT = { importer: '/node_modules/colorette/', builtin: 'tty' };

const MAKE_WITHDRAWAL = `
  const { AztecAddress, EthAddress, Fr } = library;
  const deployment = {
    l1ChainId: 1,
    rollupVersion: 6,
    ledger: AztecAddress.fromNumberUnsafe(2),
    vault: EthAddress.fromNumber(3),
  };
  const context = { deployment, app: AztecAddress.fromNumberUnsafe(4), salt: new Fr(5), anchorTimestamp: 1000n };
  const withdrawal = { app: context.app, salt: new Fr(6), amount: 7n, recipient: EthAddress.fromNumber(8) };
`;

const REQUEST_SCRIPT = `
  ${MAKE_WITHDRAWAL}
  const terms = { targetGas: 300000, maxAztecPerGas: 1n, maxPriorityAztecPerGas: 1n, relayTip: 1n, deadline: 2000n };
  const { core, payloadFields } = library.buildFinalizeWithdrawalRequest(context, withdrawal, terms);
  library.decodeRequestPayload(core, payloadFields).fixedArgs.length;
`;

/** Makes a record, and reads its status with an L1 client that does not answer. */
const STATUS_SCRIPT = `(async () => {
  ${MAKE_WITHDRAWAL}
  const made = library.createRelayWithdrawalRecord(deployment, withdrawal, library.TxHash.fromField(new Fr(9)));
  const record = library.parseRelayWithdrawalRecord(library.serializeRelayWithdrawalRecord(made));
  const l1 = { getChainId: () => Promise.reject(new Error('Offline')) };
  const status = await library.getWithdrawalStatus(record, { l1, node: {} });
  return { ...status, text: library.describeWithdrawalStatus(record, status) };
})()`;

describe('browser bundle', () => {
  it('makes requests and reads withdrawals without anything from Node.js', async () => {
    const nodeImports: string[] = [];
    const { outputFiles } = await build({
      stdin: {
        contents: `
          export * from './index.ts';
          export * from './client/index.ts';
          export { Fr } from '@aztec-labs/foundation/curves/bn254';
          export { EthAddress } from '@aztec-labs/foundation/eth-address';
          export { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
          export { TxHash } from '@aztec-labs/stdlib/tx';
        `,
        resolveDir: fileURLToPath(new URL('.', import.meta.url)),
      },
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'iife',
      globalName: 'library',
      logLevel: 'silent',
      define: { 'process.env': '{}' },
      plugins: [
        {
          name: 'node-imports',
          setup({ onResolve, onLoad }) {
            const names = builtinModules.map(name => name.replace('/', '\\/')).join('|');
            onResolve({ filter: new RegExp(`^(node:.*|${names})$`) }, ({ path, importer }) => {
              if (path === TOLERATED_IMPORT.builtin && importer.includes(TOLERATED_IMPORT.importer)) {
                return { path, namespace: 'empty' };
              }
              // Some have a package of the same name for browsers, which esbuild finds.
              if (path !== 'buffer') {
                nodeImports.push(`${path} in ${importer}`);
              }
            });
            onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: 'module.exports = {}' }));
          },
        },
      ],
    });
    expect(nodeImports).toEqual([]);

    const browserGlobals = { TextDecoder, TextEncoder, URL, WebAssembly, atob, btoa, crypto, performance };
    const timers = { setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask };
    const page = createContext({ ...browserGlobals, ...timers, console });
    runInContext('globalThis.self = globalThis; globalThis.window = globalThis;', page);
    runInContext(outputFiles[0].text, page);
    expect(runInContext(REQUEST_SCRIPT, page)).toBe(160);
    const status = await runInContext(STATUS_SCRIPT, page);
    expect(status).toMatchObject({
      status: 'unknown',
      reason: 'l1-failed',
      text: expect.stringMatching(/may be paid/),
    });
  });
});
