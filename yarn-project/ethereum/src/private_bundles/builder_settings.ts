import {
  type ConfigMapping,
  type EnvVar,
  SecretValue,
  booleanConfigHelper,
  enumConfigHelper,
  getConfigFromMappings,
  secretStringConfigHelper,
} from '@aztec-labs/foundation/config';
import { getEnv } from '@aztec-labs/foundation/config/env';
import { type Hex, isHex, size } from 'viem';

import { getEndpointUrlProblem, getServer } from '../private_endpoint.js';

/**
 * What a builder can get: a proof alone, an exit alone, a proof with exits, the proposal that a proof needs, or a proof that
 * only pays with its exits. The last one needs more trust than any other: L1 does not take back the proof if the builder
 * includes it without the check at the end of the bundle.
 */
const BUILDER_USES = ['proof', 'exit', 'joint', 'proposal', 'guarded'] as const;

export type L1BuilderUse = (typeof BUILDER_USES)[number];

/** The uses for bundles with transactions that the builder can leave out. */
const DROPPING_USES: readonly L1BuilderUse[] = ['joint', 'proposal', 'guarded'];

/** A builder that the operator trusts with private transactions, through an endpoint with the API of BuilderNet. */
export type L1Builder = {
  /** Name that the operator gave it, and the only thing of it in logs and journals. */
  id: string;
  /** Can hold credentials. */
  url: SecretValue<string>;
  /** Signs the requests to it and nothing else. */
  authKey: SecretValue<Hex>;
  /** What the operator lets it have. */
  uses: L1BuilderUse[];
  /** Whether it leaves out what `droppingTxHashes` says if it fails. Its answers do not say it. */
  droppingTxHashes: boolean;
  /** Whether it takes blob transactions with their blobs. */
  blobs: boolean;
  /** Whether it takes `refundIdentity`, the address that gets the refunds in place of the one of `authKey`. */
  refundIdentity?: boolean;
};

/** A builder as the operator set it. If it has no key, the node creates one and keeps it. */
export type ListedL1Builder = Omit<L1Builder, 'authKey'> & Partial<Pick<L1Builder, 'authKey'>>;

/** Builders of the node, for the prover and the relayer. Being in the list does not send them anything. */
export type L1BuildersConfig = { l1Builders?: ListedL1Builder[] };

/** The settings of the builders are not safe to start with. The message never has a URL or a key. */
export class PrivateBundleConfigError extends Error {
  constructor(problem: string) {
    super(`Cannot use the L1 builders: ${problem}`);
    this.name = 'PrivateBundleConfigError';
  }
}

/** The relay of Flashbots takes `eth_sendBundle`, but its documentation does not have `droppingTxHashes`. */
const FLASHBOTS_DOMAIN = 'flashbots.net';
/** The only builder whose documentation has `refundIdentity`: https://buildernet.org/docs/api */
const BUILDERNET_DOMAIN = 'buildernet.org';

const PREFIX = 'L1_BUILDER';
const IDS_VARIABLE = 'L1_BUILDER_IDS';

/**
 * Reads the builders of the node from its environment variables: `L1_BUILDER_IDS` has their IDs, and `L1_BUILDER_<ID>_URL`,
 * `_AUTH_KEY`, `_USES`, `_DROPPING_TX_HASHES` and `_BLOBS` have the settings of each. Returns undefined if there is no list,
 * and no builders if the list is empty, which is not the same: only without a list can the node choose others.
 * @throws PrivateBundleConfigError with the variable to fix.
 */
export function getL1BuildersFromEnv(): ListedL1Builder[] | undefined {
  const env = getEnv();
  const ids = compactIds(env[IDS_VARIABLE] ?? '');
  const badId = ids.find((id, i) => !/^[A-Z][A-Z0-9_]*$/.test(id) || ids.indexOf(id) !== i);
  if (badId !== undefined) {
    throw new PrivateBundleConfigError(
      `${IDS_VARIABLE} has to have different IDs, with capital letters, digits and underscores, that start with a letter.`,
    );
  }
  const known = new Set<string>([IDS_VARIABLE]);
  for (const name of ids.flatMap(id => Object.values(getMappings(id)).map(({ env }) => String(env)))) {
    // `A` and `A_URL` are different IDs, and could still share a variable.
    if (known.has(name)) {
      throw new PrivateBundleConfigError(
        `${name} would be a setting of two builders. Change an ID in ${IDS_VARIABLE}.`,
      );
    }
    known.add(name);
  }
  const unknown = Object.keys(env).find(name => name.startsWith(PREFIX) && env[name] && !known.has(name));
  if (unknown) {
    throw new PrivateBundleConfigError(`${unknown} is not a setting of any builder in ${IDS_VARIABLE}.`);
  }
  const builders = ids.map(readBuilder);
  const servers = builders.map(({ url }) => getServer(url.getValue()));
  const duplicate = builders.find((_, i) => servers.indexOf(servers[i]) !== i);
  if (duplicate) {
    throw new PrivateBundleConfigError(`${PREFIX}_${duplicate.id}_URL is on the same server as another builder.`);
  }
  return env[IDS_VARIABLE] === undefined ? undefined : builders;
}

function compactIds(list: string): string[] {
  return list.trim() === '' ? [] : list.split(',').map(id => id.trim());
}

type BuilderVariables = {
  url: SecretValue<string> | undefined;
  authKey: SecretValue<Hex> | undefined;
  uses: L1BuilderUse[] | undefined;
  droppingTxHashes: boolean;
  blobs: boolean;
};

function getMappings(id: string): { [K in keyof BuilderVariables]: ConfigMapping<BuilderVariables[K]> } {
  const toName = (suffix: string): EnvVar => `${PREFIX}_${id}_${suffix}`;
  return {
    url: {
      env: toName('URL'),
      description: 'URL of the endpoint of the builder, with eth_sendBundle as BuilderNet has it.',
      ...secretStringConfigHelper(),
    },
    authKey: {
      env: toName('AUTH_KEY'),
      description:
        'Private key that signs the requests to the builder, and nothing else. Without it, the node creates one and keeps ' +
        'it in DATA_DIRECTORY.',
      parseEnv: parseKey,
    },
    uses: {
      env: toName('USES'),
      description: 'What the builder can get: any of proof, exit, joint, proposal and guarded.',
      parseEnv: value => value.split(',').map(use => parseUse(use)),
    },
    droppingTxHashes: {
      env: toName('DROPPING_TX_HASHES'),
      description: 'Whether the builder leaves out of a bundle what droppingTxHashes says if it fails.',
      ...booleanConfigHelper(false),
    },
    blobs: {
      env: toName('BLOBS'),
      description: 'Whether the builder takes blob transactions with their blobs.',
      ...booleanConfigHelper(false),
    },
  };
}

function readBuilder(id: string): ListedL1Builder {
  let variables: BuilderVariables;
  try {
    variables = getConfigFromMappings<BuilderVariables>(getMappings(id));
  } catch (err) {
    throw new PrivateBundleConfigError(err instanceof Error ? err.message : `the settings of ${id} cannot be read`);
  }
  const { url, authKey, uses, droppingTxHashes, blobs } = variables;
  if (!url || !uses) {
    const missing = !url ? 'URL' : 'USES';
    throw new PrivateBundleConfigError(`set ${PREFIX}_${id}_${missing}, since ${id} is in ${IDS_VARIABLE}.`);
  }
  const refundIdentity = takesRefundIdentity(url);
  const builder = { id, url, authKey, uses, droppingTxHashes, blobs, refundIdentity };
  checkBuilder(builder);
  return builder;
}

function checkBuilder({ id, url, uses, droppingTxHashes, blobs }: ListedL1Builder): void {
  const urlProblem = getEndpointUrlProblem(url.getValue());
  if (urlProblem) {
    throw new PrivateBundleConfigError(`${PREFIX}_${id}_URL ${urlProblem}`);
  }
  if (droppingTxHashes && isOnDomain(url, FLASHBOTS_DOMAIN)) {
    throw new PrivateBundleConfigError(
      `${PREFIX}_${id}_DROPPING_TX_HASHES cannot be set, since the relay of Flashbots does not have that field.`,
    );
  }
  if (!droppingTxHashes && uses.some(use => DROPPING_USES.includes(use))) {
    throw new PrivateBundleConfigError(
      `${PREFIX}_${id}_USES needs ${PREFIX}_${id}_DROPPING_TX_HASHES for ${DROPPING_USES.join(', ')}. Only set it if ` +
        'the builder supports that field.',
    );
  }
  if (!blobs && uses.includes('proposal')) {
    throw new PrivateBundleConfigError(`${PREFIX}_${id}_USES needs ${PREFIX}_${id}_BLOBS for proposal.`);
  }
}

/**
 * Returns whether the documentation of a builder has `refundIdentity`. The others could refuse a bundle with a field that
 * they do not know.
 */
export function takesRefundIdentity(url: SecretValue<string>): boolean {
  return isOnDomain(url, BUILDERNET_DOMAIN);
}

function isOnDomain(url: SecretValue<string>, domain: string): boolean {
  // A host name can end in a dot.
  const hostname = URL.parse(url.getValue())?.hostname.replace(/\.$/, '');
  return hostname === domain || !!hostname?.endsWith(`.${domain}`);
}

function parseUse(value: string): L1BuilderUse {
  const use = enumConfigHelper<L1BuilderUse>([...BUILDER_USES]).parseEnv!(value);
  if (!use) {
    throw new Error(`Each use has to be one of ${BUILDER_USES.join(', ')}`);
  }
  return use;
}

function parseKey(value: string): SecretValue<Hex> {
  if (!isHex(value) || size(value) !== 32) {
    // Without the value, which is a secret even if it is not valid.
    throw new Error('It has to be a private key, with 0x and 64 hexadecimal digits');
  }
  return new SecretValue(value);
}
