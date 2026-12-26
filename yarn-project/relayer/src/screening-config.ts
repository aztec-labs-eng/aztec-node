import type { SecretValue } from '@aztec-labs/foundation/config';
import { readFileSync } from 'fs';

import type { CallTracerConfig } from './call-tracer.js';
import type { RelayerConfig, RelayerL1Config } from './config.js';
import { RelayerConfigError } from './errors.js';
import { parseScreeningList } from './screening-list.js';
import type { ScreeningServiceConfig } from './screening-service.js';
import { parseEndpointUrl } from './sender-config.js';

/**
 * How to find the addresses that take part in a call:
 * - `simulateV1`: in the logs of its simulation, which also has the transfers of ETH.
 * - `trace`: in a trace, which also has those that are called and leave no log.
 */
export type ScreeningMethod = (typeof SCREENING_METHODS)[number];

export const SCREENING_METHODS = ['simulateV1', 'trace'] as const;

/** What the relayer checks of each call before it sends it. Has a list, a service, or both. */
export type RelayScreeningConfig = {
  /** Most addresses that can take part in a call. */
  maxAddresses: number;
  /** Addresses that cannot take part in any, in lower case. */
  denylist?: ReadonlySet<string>;
  service?: ScreeningServiceConfig;
  /** Set if the addresses come from traces. */
  tracer?: CallTracerConfig;
};

export const DEFAULT_RELAY_SCREENING_CONFIG: { method: ScreeningMethod; maxAddresses: number } = {
  method: 'simulateV1',
  maxAddresses: 64,
};

/** With more, the service would not have time to answer about all of them. */
export const MAX_SCREENED_ADDRESSES = 256;

/** What an HTTP header can have, without spaces. */
const HEADER_VALUE = /^[\x21-\x7e]+$/;

/**
 * Checks the settings of the screening, and reads the list.
 * @returns Undefined if there is neither a list nor a service, and then the relayer screens nothing.
 * @throws RelayerConfigError with the setting to fix. It never has the URL, the key, or what the list has.
 */
export function resolveRelayScreeningConfig(
  config: Pick<
    RelayerConfig,
    | 'relayerScreeningListFile'
    | 'relayerScreeningUrl'
    | 'relayerScreeningApiKey'
    | 'relayerScreeningChain'
    | 'relayerScreeningVerificationHash'
    | 'relayerScreeningMethod'
    | 'relayerScreeningMaxAddresses'
    | 'relayerScreeningTraceMaxGas'
  > &
    RelayerL1Config,
): RelayScreeningConfig | undefined {
  const { relayerScreeningListFile: listFile, relayerScreeningMaxAddresses: maxAddresses } = config;
  const tracer = resolveTracer(config);
  const service = resolveService(config);
  if (listFile === undefined && !service) {
    if (tracer) {
      throw new RelayerConfigError(
        "RELAYER_SCREENING_METHOD is 'trace', but nothing is screened. Set RELAYER_SCREENING_LIST_FILE or " +
          'RELAYER_SCREENING_URL.',
      );
    }
    return undefined;
  }
  if (!(Number.isInteger(maxAddresses) && maxAddresses > 0 && maxAddresses <= MAX_SCREENED_ADDRESSES)) {
    throw new RelayerConfigError(
      `RELAYER_SCREENING_MAX_ADDRESSES has to be an integer between 1 and ${MAX_SCREENED_ADDRESSES}.`,
    );
  }
  return { maxAddresses, denylist: listFile === undefined ? undefined : readList(listFile), service, tracer };
}

function readList(file: string): ReadonlySet<string> {
  try {
    return parseScreeningList(readFileSync(file, 'utf8'));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new RelayerConfigError(`cannot use the list in RELAYER_SCREENING_LIST_FILE: ${reason}.`);
  }
}

function resolveService({
  relayerScreeningUrl: url,
  relayerScreeningApiKey: apiKey,
  relayerScreeningChain: chain,
  relayerScreeningVerificationHash: verificationHash,
}: Pick<
  RelayerConfig,
  'relayerScreeningUrl' | 'relayerScreeningApiKey' | 'relayerScreeningChain' | 'relayerScreeningVerificationHash'
>): ScreeningServiceConfig | undefined {
  const settings: [string, string | SecretValue<string> | undefined][] = [
    ['RELAYER_SCREENING_API_KEY', apiKey],
    ['RELAYER_SCREENING_CHAIN', chain],
    ['RELAYER_SCREENING_VERIFICATION_HASH', verificationHash],
  ];
  if (!url) {
    const [unused] = settings.find(([, value]) => value !== undefined) ?? [];
    if (unused) {
      throw new RelayerConfigError(`${unused} has no effect without RELAYER_SCREENING_URL.`);
    }
    return undefined;
  }
  parseEndpointUrl('RELAYER_SCREENING_URL', url);
  if (apiKey && !HEADER_VALUE.test(apiKey.getValue())) {
    throw new RelayerConfigError('RELAYER_SCREENING_API_KEY is empty, or has a character that a header cannot have.');
  }
  const [empty] = settings.find(([, value]) => value === '') ?? [];
  if (empty) {
    throw new RelayerConfigError(`${empty} is empty.`);
  }
  return { url, apiKey, chain, verificationHash };
}

function resolveTracer({
  relayerScreeningMethod: method,
  relayerScreeningTraceMaxGas: maxGas,
  l1RpcUrls,
  l1DebugRpcUrls = [],
}: Pick<RelayerConfig, 'relayerScreeningMethod' | 'relayerScreeningTraceMaxGas'> & RelayerL1Config):
  | CallTracerConfig
  | undefined {
  if (method !== 'trace') {
    if (maxGas !== undefined) {
      throw new RelayerConfigError(
        `RELAYER_SCREENING_TRACE_MAX_GAS has no effect if RELAYER_SCREENING_METHOD is '${method}'.`,
      );
    }
    return undefined;
  }
  if (maxGas !== undefined && !(Number.isSafeInteger(maxGas) && maxGas > 0)) {
    throw new RelayerConfigError('RELAYER_SCREENING_TRACE_MAX_GAS has to be an integer above 0.');
  }
  return {
    rpcUrls: l1DebugRpcUrls.length > 0 ? l1DebugRpcUrls : l1RpcUrls,
    maxGas: maxGas === undefined ? undefined : BigInt(maxGas),
  };
}
