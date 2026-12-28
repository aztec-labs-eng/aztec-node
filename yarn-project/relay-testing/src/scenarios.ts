import { parseServerUrl } from '@aztec-labs/relay-lib';

/** Length of the name of a scenario in a request, where it is one word of the arguments on L1. */
const SCENARIO_LENGTH = 32;

/** Length of the part of the URL that comes before the scenario, which the app on L2 has as a string of fixed length. */
const URL_PREFIX_LENGTH = 93;

/** Longest time that the server can take to answer. Relayers wait for less than this. */
export const MAX_DELAY_MS = 10_000;

/** Most times that the server can fail before it answers. */
export const MAX_FAILURES = 10;

/** What the server does in the scenarios without a number. */
const FIXED_SCENARIOS = [
  /** Answers. */
  'ok',
  /** Answers with a JSON that is cut in the middle. */
  'bad-json',
  /** Answers with half a byte. */
  'bad-hex',
  /** Has the answer, but says that it is HTML. */
  'bad-type',
  /** Has the answer, but with status 404. */
  'bad-status',
  /** Answers something else, which only the contracts on L1 can tell. */
  'wrong-answer',
  /** Has the answer, in a response that is longer than what relayers read. */
  'too-large',
] as const;

/**
 * How the server behaves with a request. `delay-<ms>` answers after that time. `fail-<n>` answers with status 503 that
 * many times to each relay request, and then has the answer.
 */
export type ServerScenario = (typeof FIXED_SCENARIOS)[number] | `delay-${number}` | `fail-${number}`;

/** Reads the name of a scenario. Returns undefined if the server does not have it. */
export function parseServerScenario(name: string): ServerScenario | undefined {
  const fixed = FIXED_SCENARIOS.find(scenario => scenario === name);
  if (fixed) {
    return fixed;
  }
  const [, type, digits] = /^(delay|fail)-([1-9]\d{0,5})$/.exec(name) ?? [];
  const value = Number(digits);
  if (type === 'delay' && value <= MAX_DELAY_MS) {
    return `delay-${value}`;
  }
  return type === 'fail' && value <= MAX_FAILURES ? `fail-${value}` : undefined;
}

/** Returns a scenario as the requests have it: the end of a URL, with a query that makes it as long as they need. */
export function encodeServerScenario(scenario: ServerScenario): string {
  if (!parseServerScenario(scenario)) {
    throw new Error(`The server has no scenario ${scenario}`);
  }
  return `${scenario}?`.padEnd(SCENARIO_LENGTH, '0');
}

/** Returns the URL of the server on a host, to which each request adds its scenario. */
export function getServerUrl(host: string): string {
  const url = `https://${host}/`;
  if (!/^[a-z0-9.-]+$/.test(host) || parseServerUrl(url)?.hostname !== host) {
    throw new Error(`Relayers do not send requests to host ${host}`);
  }
  return url;
}

/** Returns the same URL with the length that the app on L2 needs. The server ignores what this adds. */
export function getServerUrlPrefix(host: string): string {
  const url = getServerUrl(host);
  if (url.length > URL_PREFIX_LENGTH) {
    throw new Error(`Host ${host} is too long`);
  }
  return url.length === URL_PREFIX_LENGTH ? url : `${url.padEnd(URL_PREFIX_LENGTH - 1, '0')}/`;
}
