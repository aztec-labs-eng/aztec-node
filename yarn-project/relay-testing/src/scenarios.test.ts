import { parseServerUrl } from '@aztec-labs/relay-lib';
import { Buffer } from 'buffer';

import {
  type ServerScenario,
  encodeServerScenario,
  getServerUrl,
  getServerUrlPrefix,
  parseServerScenario,
} from './scenarios.js';

describe('scenarios of the server', () => {
  it.each<ServerScenario>(['ok', 'wrong-answer', 'delay-1', 'delay-10000', 'fail-1', 'fail-10'])(
    'has %s, and writes it as one word',
    scenario => {
      expect(parseServerScenario(scenario)).toBe(scenario);
      const encoded = encodeServerScenario(scenario);
      expect(Buffer.from(encoded, 'ascii')).toHaveLength(32);
      expect(encoded.split('?')[0]).toBe(scenario);
    },
  );

  it.each(['', 'OK', 'okay', 'delay-0', 'delay-10001', 'delay-1e3', 'fail-11', 'fail--1', 'fail-01', 'toString'])(
    'does not have "%s"',
    name => {
      expect(parseServerScenario(name)).toBeUndefined();
    },
  );

  it('does not write a scenario that the server does not have', () => {
    expect(() => encodeServerScenario('fail-11')).toThrow('no scenario fail-11');
  });

  it.each([
    'a.test',
    'relay-test.example.com',
    `${'a'.repeat(63)}.${'b'.repeat(18)}.c`,
    `${'a'.repeat(63)}.${'b'.repeat(17)}.c`,
  ])('makes URLs on %s that relayers send requests to', host => {
    const prefix = getServerUrlPrefix(host);
    expect(prefix).toHaveLength(93);
    const url = parseServerUrl(`${prefix}${encodeServerScenario('ok')}`);
    expect(url?.hostname).toBe(host);
    expect(url?.pathname).toMatch(/^\/(0*\/)?ok$/);
  });

  it.each(['', 'a.test/path', 'a.test:8080', 'user@a.test', '127.0.0.1', 'A.test', `${'a.'.repeat(50)}test`])(
    'rejects "%s" as a host',
    host => {
      expect(() => getServerUrlPrefix(host)).toThrow(/^(Relayers do not send|Host)/);
    },
  );

  it('ends the URL of the gateway where the contract on L1 needs it', () => {
    expect(getServerUrl('a.test')).toBe('https://a.test/');
  });
});
