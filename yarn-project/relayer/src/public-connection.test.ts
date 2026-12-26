import { Buffer } from 'buffer';
import { type Socket, createSocket } from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';

import { openConnection, resolveAddresses } from './public-connection.js';

const TYPE_A = 1;
const TYPE_AAAA = 28;
const SERVFAIL = 2;

describe('openConnection', () => {
  it.each(['127.0.0.1', '::1', '1.1.1.1'])('rejects %s, since the lookup would not check it', address => {
    const network = { resolve: () => Promise.resolve([]), isAllowed: () => false };
    expect(() => openConnection(address, 1, AbortSignal.abort(), network)).toThrow('blocked-address');
  });
});

describe('resolveAddresses', () => {
  let server: Socket;
  let resolver: Resolver;
  /** What the DNS server has for each type of record. Without an entry, it does not answer. */
  let records: Partial<Record<number, Buffer[] | 'fails'>>;

  beforeEach(async () => {
    records = {};
    server = createSocket('udp4').on('message', (query, { port }) => {
      const type = query.readUInt16BE(query.indexOf(0, 12) + 1);
      const answer = records[type];
      if (answer) {
        server.send(makeAnswer(query, type, answer), port, '127.0.0.1');
      }
    });
    server.bind(0, '127.0.0.1');
    await once(server, 'listening');
    resolver = new Resolver({ timeout: 10_000, tries: 1 });
    resolver.setServers([`127.0.0.1:${server.address().port}`]);
  });

  afterEach(() => {
    resolver.cancel();
    server.close();
  });

  const never = new AbortController().signal;
  const ipv4 = [Buffer.from([1, 2, 3, 4]), Buffer.from([10, 0, 0, 1])];
  const ipv6 = [Buffer.concat([Buffer.from([0x26, 0x06]), Buffer.alloc(13), Buffer.from([1])])];

  it('returns all the addresses of a name', async () => {
    records = { [TYPE_A]: ipv4, [TYPE_AAAA]: ipv6 };
    expect(await resolveAddresses('app.test', never, resolver)).toEqual([
      { address: '1.2.3.4', family: 4 },
      { address: '10.0.0.1', family: 4 },
      { address: '2606::1', family: 6 },
    ]);
  });

  it('works with a name that only has addresses of one family', async () => {
    records = { [TYPE_A]: 'fails', [TYPE_AAAA]: ipv6 };
    expect(await resolveAddresses('app.test', never, resolver)).toEqual([{ address: '2606::1', family: 6 }]);
    records = { [TYPE_A]: ipv4, [TYPE_AAAA]: [] };
    expect(await resolveAddresses('app.test', never, resolver)).toHaveLength(2);
  });

  it('fails if the name has no addresses', async () => {
    records = { [TYPE_A]: [], [TYPE_AAAA]: [] };
    await expect(resolveAddresses('app.test', never, resolver)).rejects.toMatchObject({ code: 'ENODATA' });
  });

  it('stops waiting for the DNS server when the signal aborts', async () => {
    const controller = new AbortController();
    const result = resolveAddresses('app.test', controller.signal, resolver);
    await once(server, 'message');
    controller.abort();
    await expect(result).rejects.toMatchObject({ code: 'ECANCELLED' });
  });
});

/** Answers a query with one question, whose name starts at byte 12. */
function makeAnswer(query: Buffer, type: number, records: Buffer[] | 'fails'): Buffer {
  const addresses = records === 'fails' ? [] : records;
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(0x8180 | (records === 'fails' ? SERVFAIL : 0), 2);
  header.writeUInt16BE(addresses.length, 6);
  header.writeUInt32BE(0, 8);
  const question = query.subarray(12, query.indexOf(0, 12) + 5);
  const answers = addresses.map(address => {
    const record = Buffer.alloc(12);
    record.writeUInt16BE(0xc00c, 0); // The name in the question
    record.writeUInt16BE(type, 2);
    record.writeUInt16BE(1, 4);
    record.writeUInt16BE(address.length, 10);
    return Buffer.concat([record, address]);
  });
  return Buffer.concat([header, question, ...answers]);
}
