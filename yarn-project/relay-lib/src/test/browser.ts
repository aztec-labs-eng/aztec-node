import { build } from 'esbuild';
import { builtinModules } from 'module';
import { type Context, createContext, runInContext } from 'vm';

/** It checks that `tty.isatty` exists before calling it, so it works with the empty module that bundlers give it. */
const TOLERATED_IMPORT = { importer: '/node_modules/colorette/', builtin: 'tty' };

/**
 * Bundles a module for browsers and loads it in a context that only has what browsers have.
 * @param contents - The module, whose exports are in the global `library`.
 * @param resolveDir - The directory that its imports are relative to.
 * @returns The context, and the modules of Node.js that the bundle needs, with who imports each one.
 */
export async function loadInBrowser(
  contents: string,
  resolveDir: string,
): Promise<{ page: Context; nodeImports: string[] }> {
  const nodeImports: string[] = [];
  const { outputFiles } = await build({
    stdin: { contents, resolveDir },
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
  if (nodeImports.length > 0) {
    return { page: createContext({}), nodeImports };
  }

  const browserGlobals = { TextDecoder, TextEncoder, URL, WebAssembly, atob, btoa, crypto, performance };
  const timers = { setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask };
  const page = createContext({ ...browserGlobals, ...timers, console });
  runInContext('globalThis.self = globalThis; globalThis.window = globalThis;', page);
  runInContext(outputFiles[0].text, page);
  return { page, nodeImports };
}
