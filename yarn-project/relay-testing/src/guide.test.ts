import { unique } from '@aztec-labs/foundation/collection';
import { readTestData } from '@aztec-labs/foundation/testing/files';

// @dependency ../../relayer/docs/app-developer-guide.md
const GUIDE = 'yarn-project/relayer/docs/app-developer-guide.md';
const TYPESCRIPT = 'yarn-project/relay-testing/src/guide.ts';
// @dependency ../../../noir-projects/noir-contracts/contracts/test/relay_sweep_app_contract/src/main.nr
const SWEEP_APP = 'noir-projects/noir-contracts/contracts/test/relay_sweep_app_contract/src/main.nr';
// @dependency ../../../noir-projects/noir-contracts/contracts/test/relay_scenario_app_contract/src/main.nr
const SCENARIO_APP = 'noir-projects/noir-contracts/contracts/test/relay_scenario_app_contract/src/main.nr';

/** Where the bindings of the app are in the guide, and in this repo. */
const BINDINGS = ['./generated/SweepApp.js', '@aztec-labs/noir-test-contracts.js/SweepApp'] as const;

const IMPORT = /^import (type )?\{([^}]*)\} from '([^']+)';\n+/gm;

const read = (path: string) => readTestData(path).toString();
const readSamples = (language: string) =>
  [...read(GUIDE).matchAll(new RegExp(`^\`\`\`${language}\\n(.*?)^\`\`\`$`, 'gms'))].map(([, code]) => code);

const withoutIndentation = (code: string) => code.replace(/^ +/gm, '');

/** Lists what some code imports, as `module: name`. */
const listImports = (code: string) =>
  [...code.matchAll(IMPORT)].flatMap(([, , names, from]) =>
    names
      .split(',')
      .map(name => name.trim().replace(/^type /, ''))
      .filter(name => name !== '')
      .map(name => `${from}: ${name}`),
  );

// The code of the guide is compiled here, since nothing compiles a guide.
describe('guide for app developers', () => {
  it('has the TypeScript of the sample app', () => {
    const samples = readSamples('ts').map(sample => sample.replace(...BINDINGS));
    const compiled = read(TYPESCRIPT);
    expect(samples).not.toHaveLength(0);
    for (const sample of samples) {
      expect(compiled).toContain(sample.replace(IMPORT, ''));
    }
    expect(unique(samples.flatMap(listImports)).sort()).toEqual(listImports(compiled).sort());
  });

  it('has Noir of the apps for tests', () => {
    const [app, ...fragments] = readSamples('noir');
    const withoutDocs = read(SWEEP_APP)
      .replace(/^mod test;\n+/, '')
      .replace(/^\/\/\/ .*\n/gm, '');
    expect(app).toEqual(withoutDocs);
    for (const fragment of fragments) {
      expect(withoutIndentation(read(SCENARIO_APP))).toContain(withoutIndentation(fragment));
    }
  });
});
