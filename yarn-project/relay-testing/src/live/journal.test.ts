import { times } from '@aztec-labs/foundation/collection';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { Buffer } from 'buffer';
import { readFile, readdir, stat, writeFile } from 'fs/promises';
import { hostname } from 'os';
import { join } from 'path';

import { type L1Operation, type L2Operation, LiveJournal } from './journal.js';
import type { LiveRun } from './run.js';
import { makeLiveApps, makeLiveConfig, makeTemporaryDirectory } from './test/config.js';

const config = makeLiveConfig();
const apps = makeLiveApps();

const l1Operation: L1Operation = {
  chain: 'l1',
  to: EthAddress.fromNumber(9),
  data: '0x1234',
  aztec: 10n ** 21n,
  attempts: [{ hash: '0xaa', nonce: 3, maxCost: 7n }],
};

const l2Operation: L2Operation = {
  chain: 'l2',
  content: 'something',
  attempts: [{ hash: TxHash.random(), expiresAt: 99n, anchorBlockHash: BlockHash.random() }],
  included: { hash: '0xbb', blockNumber: 12n, isFinal: true },
};

const run: LiveRun = {
  id: '1-sweep',
  scenario: 'sweep',
  app: 'vanilla',
  createdAt: 1,
  fromBlock: 10n,
  gasPrice: 11n,
  action: { type: 'sweep', runId: new Fr(1), amount: 2n, deposit: { delayS: 60 } },
  core: { app: AztecAddress.fromBigIntUnsafe(1n), salt: new Fr(2), payloadHash: new Fr(3), a: 4n, b: 5n },
  payloadFields: [new Fr(6)],
  requestId: new Fr(7),
  operators: { ours: { accounts: [EthAddress.fromNumber(1)], payee: EthAddress.fromNumber(2) } },
  balancesBefore: { app: 1n },
  parameters: '{}',
};

describe('journal of the live tests', () => {
  it('has everything after it is closed and opened', async () => {
    await using directory = await makeTemporaryDirectory();
    const journal = await LiveJournal.create(join(directory.path, 'state'), config);
    const withdrawal = { app: 'split', salt: new Fr(5), amount: 6n } as const;
    await journal.saveOperation('one', l1Operation);
    await journal.saveOperation('two', l2Operation);
    await journal.saveRun(run);
    await journal.saveRun({ ...run, parameters: '{"amount":"1"}' });
    await journal.addWithdrawal(withdrawal);
    await journal.saveTransaction('0xaa', Buffer.from('bytes'));
    journal.close();

    const opened = await LiveJournal.open(join(directory.path, 'state'));
    expect(opened.config).toEqual(config);
    expect(opened.getL1Operation('one')).toEqual(l1Operation);
    expect(opened.getL2Operation('two')).toEqual(l2Operation);
    expect(opened.getL1Operation('two')).toBeUndefined();
    expect(opened.getL1Operation('toString')).toBeUndefined();
    expect(opened.runs).toEqual([{ ...run, parameters: '{"amount":"1"}' }]);
    expect(opened.withdrawals).toEqual([withdrawal]);
    expect(await opened.readTransaction('0xaa')).toEqual(Buffer.from('bytes'));
    opened.close();
  });

  it('can only be read by its owner', async () => {
    await using directory = await makeTemporaryDirectory();
    const state = join(directory.path, 'state');
    const journal = await LiveJournal.create(state, config);
    await journal.save(apps);
    await journal.saveTransaction('0xaa', Buffer.from('bytes'));
    const report = await journal.saveReport('1-sweep', '{}');
    const getMode = async (path: string) => (await stat(path)).mode & 0o777;
    for (const path of [join(state, 'journal.json'), join(state, 'transactions', '0xaa'), report]) {
      expect(await getMode(path)).toBe(0o600);
    }
    for (const path of [state, join(state, 'transactions'), join(state, 'reports')]) {
      expect(await getMode(path)).toBe(0o700);
    }
    journal.close();
    expect((await readdir(state)).sort()).toEqual(['journal.json', 'reports', 'transactions']);
  });

  it('is only for one process', async () => {
    await using directory = await makeTemporaryDirectory();
    const journal = await LiveJournal.create(directory.path, config);
    await journal.save(apps);
    await expect(LiveJournal.open(directory.path)).rejects.toThrow('Another process uses the journal');
    await expect(LiveJournal.create(directory.path, config)).rejects.toThrow('Another process uses the journal');
    journal.close();
    (await LiveJournal.open(directory.path)).close();
  });

  it('tells who has the lock, since only a person can know if that process still runs', async () => {
    await using directory = await makeTemporaryDirectory();
    const journal = await LiveJournal.create(directory.path, config);
    const error: Error = await LiveJournal.open(directory.path).catch(err => err);
    expect(error.message).toContain(`process ${process.pid}`);
    expect(error.message).toContain(hostname());
    const [time] = error.message.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/)!;
    expect(Math.abs(Date.now() - Date.parse(time))).toBeLessThan(60_000);
    journal.close();

    // As if a process had been killed before it wrote who it was.
    await writeFile(join(directory.path, 'lock'), '');
    await expect(LiveJournal.open(directory.path)).rejects.toThrow('does not say which');
  });

  it('does not let go of the lock of another process', async () => {
    await using directory = await makeTemporaryDirectory();
    const first = await LiveJournal.create(directory.path, config);
    await first.saveRun(run);
    first.close();
    const second = await LiveJournal.open(directory.path);
    first.close();
    await expect(LiveJournal.open(directory.path)).rejects.toThrow('Another process uses the journal');
    second.close();
  });

  it('saves the same report from several processes at once', async () => {
    await using directory = await makeTemporaryDirectory();
    const journal = await LiveJournal.create(directory.path, config);
    const json = JSON.stringify({ text: 'x'.repeat(100_000) });
    const [path] = await Promise.all(times(20, () => journal.saveReport('1-sweep', json)));
    expect(await readFile(path, 'utf8')).toBe(json);
    expect(await readdir(join(directory.path, 'reports'))).toEqual(['1-sweep.json']);
    journal.close();
  });

  it('is only for what it was created for', async () => {
    await using directory = await makeTemporaryDirectory();
    const first = await LiveJournal.create(directory.path, config);
    await first.save(apps);
    first.close();
    const other = makeLiveConfig({ recipient: EthAddress.fromNumber(99) });
    await expect(LiveJournal.create(directory.path, other)).rejects.toThrow('the same values as before: recipient');
    const { salt, ...rest } = config;
    const journal = await LiveJournal.create(directory.path, { salt, ...rest });
    expect(journal.config).toEqual(config);
    journal.close();
  });

  it('keeps the apps of its setup, whatever a later version has', async () => {
    await using directory = await makeTemporaryDirectory();
    const journal = await LiveJournal.create(directory.path, config);
    await journal.save(apps);
    await journal.save({ ...apps, vanilla: apps.split });
    journal.close();
    expect((await LiveJournal.openToRead(directory.path)).apps).toEqual(apps);
  });

  it('is not replaced if it is damaged or not there', async () => {
    await using directory = await makeTemporaryDirectory();
    await expect(LiveJournal.open(join(directory.path, 'missing'))).rejects.toThrow('There is no journal');
    await expect(LiveJournal.open(directory.path)).rejects.toThrow('There is no journal');

    const path = join(directory.path, 'journal.json');
    await writeFile(path, '{"version":1');
    await expect(LiveJournal.create(directory.path, config)).rejects.toThrow('Do not delete it');
    expect(await readFile(path, 'utf8')).toBe('{"version":1');
  });
});
