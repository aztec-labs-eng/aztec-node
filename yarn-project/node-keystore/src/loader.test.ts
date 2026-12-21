import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { loadKeystoreFile } from './loader.js';

describe('loadKeystoreFile', () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'keystore-loader-test-'));
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('names the root as the location of a top-level validation error', () => {
    const filePath = join(tempDir, 'top-level-array.json');
    writeFileSync(filePath, JSON.stringify([]));

    expect(() => loadKeystoreFile(filePath)).toThrow(/Schema validation failed: .+ \(root\)$/);
  });
});
