import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./dep-closures.mjs', import.meta.url));
const repoRoot = join(dirname(script), '../..');

// An app whose two tests import dependency packages the way workspace packages import each other: through node_modules
// symlinks and package.json exports pointing at dest/. Each dest/*.d.ts holds only what the compiler would emit for the
// exported signatures.
const fixture = {
  'app/package.json': JSON.stringify({ name: 'app', type: 'module' }),
  'app/tsconfig.json': JSON.stringify({
    compilerOptions: {
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      resolveJsonModule: true,
      allowArbitraryExtensions: true,
    },
  }),
  'app/src/app.test.ts': [
    "import { run } from '@fixture/dep';",
    "import { native } from '@fixture/dep/native';",
    "import { load } from '@fixture/wasm';",
    'run();',
    'native();',
    'load();',
  ].join('\n'),
  'app/src/other.test.ts': ["import { run } from '@fixture/dep';", 'run();'].join('\n'),

  'dep/package.json': JSON.stringify({
    name: '@fixture/dep',
    type: 'module',
    exports: { '.': './dest/index.js', './native': './dest/native.js' },
  }),
  'dep/dest/index.d.ts': 'export declare function run(): number;\n',
  'dep/src/index.ts': [
    '// @dependency ./worker.ts, ../data/table.bin',
    "import artifact from '../artifacts/contract.json' with { type: 'json' };",
    "import config from '../config.json' with { type: 'json' };",
    "import { format } from '@fixture/lib';",
    "import { helper } from './helper.js';",
    'export function run(): number {',
    '  return format(helper() + artifact.value + config.value);',
    '}',
  ].join('\n'),
  'dep/src/helper.ts': 'export function helper(): number {\n  return 1;\n}\n',
  'dep/src/unused.ts': 'export const unused = 1;\n',
  'dep/src/worker.ts': "import { work } from './work.js';\nwork();\n",
  'dep/src/work.ts': 'export function work(): void {}\n',
  'dep/data/table.bin': 'table\n',
  'dep/artifacts/contract.json': '{ "value": 2 }\n',
  'dep/artifacts/contract.d.json.ts': [
    "import type { Artifact } from '../src/artifact_type.js';",
    'declare const artifact: Artifact;',
    'export = artifact;',
  ].join('\n'),
  'dep/src/artifact_type.ts': 'export type Artifact = { value: number };\n',
  'dep/config.json': '{ "value": 3 }\n',
  // A declaration with no source behind it, like a hand-written one for a native addon.
  'dep/dest/native.d.ts': 'export declare function native(): void;\n',

  'lib/package.json': JSON.stringify({ name: '@fixture/lib', type: 'module', exports: { '.': './dest/index.js' } }),
  'lib/dest/index.d.ts': 'export declare function format(value: number): number;\n',
  'lib/src/index.ts': [
    "import { pad } from './pad.js';",
    'export function format(value: number): number {',
    '  return pad(value);',
    '}',
  ].join('\n'),
  'lib/src/pad.ts': 'export function pad(value: number): number {\n  return value;\n}\n',

  // A package compiled from its own directory (rootDir "."), so dest/src/ mirrors src/.
  'wasm/package.json': JSON.stringify({
    name: '@fixture/wasm',
    type: 'module',
    exports: { '.': './dest/src/index.js' },
  }),
  'wasm/dest/src/index.d.ts': 'export declare function load(): void;\n',
  'wasm/src/index.ts': ["import { init } from './init.js';", 'export function load(): void {', '  init();', '}'].join(
    '\n',
  ),
  'wasm/src/init.ts': 'export function init(): void {}\n',
};

let dir;
// The closure of each entry, keyed by the entry's path relative to the fixture.
const closures = new Map();

before(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'dep-closures-')));
  for (const [file, content] of Object.entries(fixture)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), content);
  }
  await mkdir(join(dir, 'node_modules/@fixture'), { recursive: true });
  for (const pkg of ['dep', 'lib', 'wasm']) {
    await symlink(join(dir, pkg), join(dir, 'node_modules/@fixture', pkg));
  }

  const output = execFileSync('node', [script, join(dir, 'app/src/app.test.ts'), join(dir, 'app/src/other.test.ts')], {
    encoding: 'utf8',
  });
  let entry;
  for (const line of output.split('\n')) {
    if (line.startsWith('# ')) {
      entry = relative(dir, join(repoRoot, line.slice(2)));
      closures.set(entry, new Set());
    } else if (line) {
      closures.get(entry).add(relative(dir, join(repoRoot, line)));
    }
  }
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function assertInClosure(file, entry = 'app/src/app.test.ts') {
  assert.ok(closures.get(entry).has(file), `${file} is not in the closure of ${entry}`);
}

function assertNotInClosure(file, entry = 'app/src/app.test.ts') {
  assert.ok(!closures.get(entry).has(file), `${file} is in the closure of ${entry}`);
}

test('follows a dependency into the source its declaration was compiled from', () => {
  assertInClosure('dep/src/index.ts');
  assertNotInClosure('dep/dest/index.d.ts');
});

test('follows a package compiled from its own directory into its source', () => {
  assertInClosure('wasm/src/index.ts');
  assertInClosure('wasm/src/init.ts');
  assertNotInClosure('wasm/dest/src/index.d.ts');
});

test('includes a module the dependency uses only inside a function body', () => {
  assertInClosure('dep/src/helper.ts');
  assertNotInClosure('dep/src/unused.ts');
});

test("follows a dependency's source into a third package through that package's exports", () => {
  assertInClosure('lib/src/index.ts');
  assertInClosure('lib/src/pad.ts');
  assertNotInClosure('lib/dest/index.d.ts');
});

test('includes a JSON file that a declaration stands for, as a leaf', () => {
  assertInClosure('dep/artifacts/contract.json');
  assertNotInClosure('dep/artifacts/contract.d.json.ts');
  assertNotInClosure('dep/src/artifact_type.ts');
});

test('includes a JSON file imported without a declaration', () => {
  assertInClosure('dep/config.json');
});

test('keeps a declaration that has no source', () => {
  assertInClosure('dep/dest/native.d.ts');
});

test("follows the @dependency annotations of a dependency's source", () => {
  assertInClosure('dep/src/worker.ts');
  assertInClosure('dep/src/work.ts');
  assertInClosure('dep/data/table.bin');
});

test('gives an entry whose files another entry visited first its complete closure', () => {
  for (const file of [
    'dep/src/index.ts',
    'dep/src/helper.ts',
    'lib/src/pad.ts',
    'dep/artifacts/contract.json',
    'dep/config.json',
    'dep/src/worker.ts',
    'dep/src/work.ts',
    'dep/data/table.bin',
  ]) {
    assertInClosure(file, 'app/src/other.test.ts');
  }
  assertNotInClosure('wasm/src/index.ts', 'app/src/other.test.ts');
  assertNotInClosure('dep/dest/native.d.ts', 'app/src/other.test.ts');
});
