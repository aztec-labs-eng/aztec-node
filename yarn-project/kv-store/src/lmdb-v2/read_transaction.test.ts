import { times } from '@aztec-labs/foundation/collection';
import { toArray } from '@aztec-labs/foundation/iterable';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { Buffer } from 'buffer';
import { type Mocked, vi } from 'vitest';

import {
  CURSOR_PAGE_SIZE,
  Database,
  GET_CHUNK_SIZE,
  type LMDBMessageChannel,
  LMDBMessageType,
  type LMDBRequestBody,
  type LMDBResponseBody,
} from './message.js';
import { ReadTransaction } from './read_transaction.js';

describe('ReadTransaction', () => {
  let channel: Mocked<LMDBMessageChannel>;
  let tx: ReadTransaction;

  beforeEach(() => {
    channel = vi.mocked<LMDBMessageChannel>({
      sendMessage: type => Promise.reject(new Error(`Unexpected message ${LMDBMessageType[type]}`)),
    });
    vi.spyOn(channel, 'sendMessage');
    tx = new ReadTransaction(channel);
  });

  it('sends GET requests', async () => {
    const getDeferred = promiseWithResolvers<LMDBResponseBody[LMDBMessageType.GET]>();

    channel.sendMessage.mockReturnValue(getDeferred.promise);

    const resp = tx.get(Buffer.from('test_key1'));

    expect(channel.sendMessage).toHaveBeenCalledWith(LMDBMessageType.GET, {
      db: Database.DATA,
      keys: [Buffer.from('test_key1')],
    });

    getDeferred.resolve({
      values: [[Buffer.from('foo')]],
    });

    expect(await resp).toEqual(Buffer.from('foo'));
  });

  it('reads multiple keys with one database request', async () => {
    const keys = ['b', 'missing', 'a', 'b'].map(key => Buffer.from(key));
    channel.sendMessage.mockResolvedValue({
      values: [[Buffer.from('B')], null, [Buffer.from('A')], [Buffer.from('B')]],
    });
    expect(await tx.getMany(keys)).toEqual([Buffer.from('B'), undefined, Buffer.from('A'), Buffer.from('B')]);
    expect(channel.sendMessage).toHaveBeenCalledTimes(1);
    expect(channel.sendMessage).toHaveBeenCalledWith(LMDBMessageType.GET, { db: Database.DATA, keys });
  });

  it('does not send a database request for an empty bulk read', async () => {
    await expect(tx.getMany([])).resolves.toEqual([]);
    expect(channel.sendMessage).not.toHaveBeenCalled();
  });

  it('splits a large bulk read into bounded GET messages and keeps input order', async () => {
    const keys = times(2 * GET_CHUNK_SIZE + 3, i => Buffer.from(`key${i}`));
    // Echo each requested key back as its value, leaving every odd-numbered key missing.
    const keysOf = (body: LMDBRequestBody[LMDBMessageType] | undefined) => (body && 'keys' in body ? body.keys : []);
    channel.sendMessage.mockImplementation((_type, body) =>
      Promise.resolve({
        values: keysOf(body).map(key => (Number(key.toString().slice(3)) % 2 === 0 ? [key] : null)),
      }),
    );

    const values = await tx.getMany(keys);

    expect(values).toEqual(keys.map((key, i) => (i % 2 === 0 ? key : undefined)));
    const sentKeyCounts = channel.sendMessage.mock.calls.map(([, body]) => keysOf(body).length);
    expect(sentKeyCounts).toEqual([GET_CHUNK_SIZE, GET_CHUNK_SIZE, 3]);
  });

  it('rejects bulk reads after the transaction closes', async () => {
    tx.close();
    await expect(tx.getMany([Buffer.from('a')])).rejects.toThrow('Transaction is closed');
  });

  it('iterates the database', async () => {
    channel.sendMessage
      .mockResolvedValueOnce({
        cursor: 42,
        entries: [[Buffer.from('foo'), [Buffer.from('a value')]]],
        done: false,
      })
      .mockResolvedValueOnce({
        entries: [[Buffer.from('quux'), [Buffer.from('another value')]]],
        done: true,
      })
      .mockResolvedValueOnce({
        ok: true,
      });

    const iterable = tx.iterate(Buffer.from('foo'));
    const entries = await toArray(iterable);

    expect(entries).toEqual([
      [Buffer.from('foo'), Buffer.from('a value')],
      [Buffer.from('quux'), Buffer.from('another value')],
    ]);

    expect(channel.sendMessage).toHaveBeenCalledWith(LMDBMessageType.START_CURSOR, {
      db: Database.DATA,
      key: Buffer.from('foo'),
      count: CURSOR_PAGE_SIZE,
      onePage: false,
      reverse: false,
    });

    expect(channel.sendMessage).toHaveBeenCalledWith(LMDBMessageType.ADVANCE_CURSOR, {
      cursor: 42,
      count: CURSOR_PAGE_SIZE,
    });

    expect(channel.sendMessage).toHaveBeenCalledWith(LMDBMessageType.CLOSE_CURSOR, {
      cursor: 42,
    });
  });

  it('closes the cursor early', async () => {
    channel.sendMessage.mockImplementation(type => {
      if (type === LMDBMessageType.START_CURSOR) {
        return Promise.resolve({
          cursor: 42,
          entries: [[Buffer.from('foo'), [Buffer.from('a value')]]],
          done: false,
        });
      }
      if (type === LMDBMessageType.ADVANCE_CURSOR) {
        return Promise.reject(new Error('SHOULD NOT BE CALLED'));
      }
      if (type === LMDBMessageType.CLOSE_CURSOR) {
        return Promise.resolve({ ok: true });
      }
      return Promise.reject(new Error(`Unexpected message ${LMDBMessageType[type]}`));
    });

    for await (const entry of tx.iterate(Buffer.from('foo'))) {
      expect(entry).toEqual([Buffer.from('foo'), Buffer.from('a value')]);
      break;
    }

    expect(channel.sendMessage).toHaveBeenCalledWith(LMDBMessageType.CLOSE_CURSOR, {
      cursor: 42,
    });
  });

  it('closes the cursor even if in the case of an error', async () => {
    channel.sendMessage.mockImplementation(type => {
      if (type === LMDBMessageType.START_CURSOR) {
        return Promise.resolve({
          cursor: 42,
          entries: [[Buffer.from('foo'), [Buffer.from('a value')]]],
          done: false,
        });
      }
      if (type === LMDBMessageType.ADVANCE_CURSOR) {
        return Promise.reject(new Error('SHOULD NOT BE CALLED'));
      }
      if (type === LMDBMessageType.CLOSE_CURSOR) {
        return Promise.resolve({ ok: true });
      }
      return Promise.reject(new Error(`Unexpected message ${LMDBMessageType[type]}`));
    });

    try {
      for await (const entry of tx.iterate(Buffer.from('foo'))) {
        expect(entry).toEqual([Buffer.from('foo'), Buffer.from('a value')]);
        throw new Error();
      }
    } catch {
      // no op
    }

    expect(channel.sendMessage).toHaveBeenCalledWith(LMDBMessageType.CLOSE_CURSOR, {
      cursor: 42,
    });
  });

  it('handles empty cursors', async () => {
    channel.sendMessage.mockResolvedValueOnce({ cursor: null, entries: [], done: true });

    const arr = await toArray(tx.iterate(Buffer.from('foo')));
    expect(arr).toEqual([]);
    expect(channel.sendMessage).toHaveBeenCalledWith(LMDBMessageType.START_CURSOR, {
      db: Database.DATA,
      key: Buffer.from('foo'),
      count: CURSOR_PAGE_SIZE,
      onePage: false,
      reverse: false,
    });
  });

  it('after close it does not accept requests', async () => {
    tx.close();
    await expect(tx.get(Buffer.from('foo'))).rejects.toThrow('Transaction is closed');
  });
});
