import { Buffer } from 'buffer';
import { mkdtemp, rm, truncate } from 'fs/promises';
import { tmpdir } from 'os';
import { gzipSync } from 'zlib';

import { LocalFileStore } from './local.js';

describe('LocalFileStore', () => {
  let fileStore: LocalFileStore;
  let testDir: string;

  afterAll(async () => {
    try {
      await rm(testDir, { recursive: true, force: true });
    } catch {
      // Silently ignore
    }
  });

  describe('save', () => {
    let data: string;
    let filePath: string;
    let fileUrl: string;

    beforeAll(async () => {
      testDir = await mkdtemp((tmpdir(), 'local-file-store-1-'));
      fileStore = new LocalFileStore(testDir);

      data = 'foobar';
      filePath = 'test.txt';
      fileUrl = await fileStore.save(filePath, Buffer.from(data));
    });

    it('reads using full url', async () => {
      expect(await fileStore.read(fileUrl).then(x => x.toString())).toEqual(data);
    });

    it('reads using path', async () => {
      expect(await fileStore.read(filePath).then(x => x.toString())).toEqual(data);
    });

    it.each([
      ['raw data starting with gzip magic bytes', Buffer.from('1f8b4d24', 'hex')],
      ['a literal gzip stream', gzipSync('already compressed')],
    ])('round-trips %s', async (_name, bytes) => {
      for (const compress of [false, true]) {
        const uri = await fileStore.save('payload.bin', bytes, { compress });
        expect(await new LocalFileStore(testDir).read(uri)).toEqual(bytes);
      }
    });

    it('rejects a truncated gzip file', async () => {
      const uri = await fileStore.save('truncated.bin', Buffer.from('payload'), { compress: true });
      await truncate(new URL(uri), 4);
      await expect(fileStore.read(uri)).rejects.toThrow();
    });

    it('checks file exists with full url', async () => {
      expect(await fileStore.exists(fileUrl)).toBe(true);
    });

    it('checks file exists with path', async () => {
      expect(await fileStore.exists(filePath)).toBe(true);
    });
  });
});
