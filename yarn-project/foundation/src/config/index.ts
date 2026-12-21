import { Fq, Fr } from '../curves/bn254/field.js';
import { createConsoleLogger } from '../log/console.js';
import { getEnv } from './env.js';
import type { EnvVar } from './env_var.js';
import { type NetworkNames, getActiveNetworkName } from './network_name.js';
import { parseBooleanEnv } from './parse-env.js';
import { SecretValue } from './secret_value.js';

export { SecretValue, getActiveNetworkName };
export type { EnvVar, NetworkNames };
export type { NetworkConfig, NetworkConfigMap } from './network_config.js';
export { NetworkConfigMapSchema, NetworkConfigSchema } from './network_config.js';

export interface ConfigMapping<T> {
  env?: EnvVar;
  /** Parse an env-var string into `T`. Throws on invalid input. */
  parseEnv?: (val: string) => T;
  defaultValue?: T;
  printDefault?: (val: any) => string;
  description: string;
  isBoolean?: boolean;
  fallback?: EnvVar[];
  /**
   * List of deprecated env vars that are still supported but will log a warning.
   * These should also be included in the fallback array for parsing.
   */
  deprecatedFallback?: {
    env: EnvVar;
    message?: string;
    /** Convert a legacy value to the syntax accepted by parseEnv. */
    transform?: (value: string) => string;
  }[];
}

/** The part of a mapping that a config helper supplies: a parser for the env value, and optionally a default. */
type ConfigParser<T> = { parseEnv: (val: string) => T } & Pick<ConfigMapping<T>, 'defaultValue'>;

export function isBooleanConfigValue<T>(obj: T, key: keyof T): boolean {
  return typeof obj[key] === 'boolean';
}

type IsPlainString<V> = [NonNullable<V>] extends [string] ? (string extends NonNullable<V> ? true : false) : false;

/**
 * Without `parseEnv` the raw env string becomes the value, so a mapping that reads an env var must declare `parseEnv`
 * unless its field is a plain `string`.
 */
type ParsedFromEnv<V> =
  IsPlainString<V> extends true
    ? unknown
    : { parseEnv: (val: string) => V } | { env?: undefined; fallback?: undefined };

export type ConfigMappingsType<T> = {
  [K in keyof T]-?: ConfigMapping<Required<T>[K]> & ParsedFromEnv<Required<T>[K]>;
};

/**
 * Shared utility function to get a value from environment variables with fallback support.
 * This can be used by both getConfigFromMappings and CLI utilities.
 *
 * @param env - The primary environment variable name
 * @param fallback - Optional array of fallback environment variable names
 * @param parseFunc - Optional function to parse the environment variable value
 * @param defaultValue - Optional default value to use if no environment variable is set
 * @param deprecatedFallback - Deprecated aliases, with optional value migrations
 * @returns The parsed value from environment variables or the default value
 */
export function getValueFromEnvWithFallback<T>(
  env: EnvVar | undefined,
  parseFunc: ((val: string) => T) | undefined,
  defaultValue: T | undefined,
  fallback?: EnvVar[],
  deprecatedFallback?: ConfigMapping<T>['deprecatedFallback'],
): T | undefined {
  let value: string | undefined;

  // Try primary env var
  if (env) {
    value = getEnv()[env];
  }

  // If primary not found, try fallbacks
  if (!value && fallback && fallback.length > 0) {
    for (const fallbackEnv of fallback) {
      const fallbackVal = getEnv()[fallbackEnv];
      if (fallbackVal !== undefined && fallbackVal !== '') {
        const transform = deprecatedFallback?.find(entry => entry.env === fallbackEnv)?.transform;
        value = transform?.(fallbackVal) ?? fallbackVal;
        break;
      }
    }
  }

  for (const { env: deprecatedEnv, message } of deprecatedFallback ?? []) {
    if (getEnv()[deprecatedEnv]) {
      createConsoleLogger('[DEPRECATED]')(
        message ?? `Environment variable ${deprecatedEnv} is deprecated. Please use ${env} instead.`,
        { deprecatedEnvVar: deprecatedEnv, newEnvVar: env },
      );
    }
  }

  // Parse the value if needed. Empty strings are treated as "not set".
  if (value !== undefined && value !== '') {
    return parseFunc ? parseFunc(value) : (value as unknown as T);
  }

  // Return default if no env var found
  return defaultValue;
}

export function getConfigFromMappings<T>(configMappings: ConfigMappingsType<T>): T {
  const config = {} as T;

  for (const key in configMappings) {
    const { env, parseEnv, defaultValue, fallback, deprecatedFallback } = configMappings[key];
    try {
      (config as any)[key] = getValueFromEnvWithFallback(env, parseEnv, defaultValue, fallback, deprecatedFallback);
    } catch (e: any) {
      throw new Error(`Failed to parse config '${key}' (env: ${env ?? 'none'}): ${e.message}`);
    }
  }

  return config;
}

/**
 * Filters out a service's config mappings to exclude certain keys.
 * @param configMappings - The service's config mappings
 * @param keysToFilter - The keys to filter out
 * @returns The filtered config mappings
 */
export function omitConfigMappings<T, K extends keyof T>(
  configMappings: ConfigMappingsType<T>,
  keysToFilter: K[],
): ConfigMappingsType<Omit<T, K>> {
  return Object.fromEntries(
    Object.entries(configMappings).filter(([key]) => !keysToFilter.includes(key as K)),
  ) as ConfigMappingsType<Omit<T, K>>;
}

/**
 * Generates parseEnv and default values for an integer config value.
 *
 * The default is used only when the environment variable is unset or empty. A set-but-invalid
 * value (non-numeric, fractional, or outside the safe-integer range) throws rather than silently
 * falling back to the default.
 * @param defaultVal - The default value to use when the environment variable is unset
 * @param validationFn - Optional extra validation applied to the parsed value; should throw on invalid input
 * @returns Object with parseEnv and default values for an integer config value
 */
export function numberConfigHelper(defaultVal: number, validationFn?: (val: number) => void): ConfigParser<number> {
  return {
    parseEnv: (val: string): number => {
      const parsed = parseSafeInteger(val);
      validationFn?.(parsed);
      return parsed;
    },
    defaultValue: defaultVal,
  };
}

/**
 * Generates parseEnv and default values for a floating-point config value.
 *
 * The default is used only when the environment variable is unset or empty. A set-but-invalid
 * value (not a finite number) throws rather than silently falling back to the default.
 * @param defaultVal - The default value to use when the environment variable is unset
 * @param validationFn - Optional extra validation applied to the parsed value; should throw on invalid input
 * @returns Object with parseEnv and default values for a floating-point config value
 */
export function floatConfigHelper(defaultVal: number, validationFn?: (val: number) => void): ConfigParser<number> {
  return {
    parseEnv: (val: string): number => {
      const parsed = parseFiniteNumber(val);
      validationFn?.(parsed);
      return parsed;
    },
    defaultValue: defaultVal,
  };
}

/**
 * Generates parseEnv and default values for a 0-1 percentage config value.
 *
 * The default is used only when the environment variable is unset or empty. A set-but-invalid
 * value (not a finite number, or outside the 0-1 range) throws rather than silently falling back
 * to the default.
 * @param defaultVal - The default value to use when the environment variable is unset
 */
export function percentageConfigHelper(defaultVal: number): ConfigParser<number> {
  return {
    parseEnv: (val: string): number => {
      const parsed = parseFiniteNumber(val);
      if (parsed < 0 || parsed > 1) {
        throw new TypeError(`Invalid percentage value: ${parsed} should be between 0 and 1`);
      }

      return parsed;
    },
    defaultValue: defaultVal,
  };
}

/**
 * Generates parseEnv and default values for a numerical config value.
 * @param defaultVal - The default numerical value to use if the environment variable is not set or is invalid
 * @returns Object with parseEnv and default values for a numerical config value
 */
export function bigintConfigHelper(defaultVal: bigint): ConfigParser<bigint>;
export function bigintConfigHelper(): ConfigParser<bigint>;
export function bigintConfigHelper(defaultVal?: bigint): ConfigParser<bigint> {
  return {
    parseEnv: (val: string) => {
      // Handle scientific notation (e.g. "1e+23", "2E23") which BigInt() doesn't accept directly.
      // We parse it losslessly using bigint arithmetic instead of going through float64.
      if (/[eE]/.test(val)) {
        const match = val.match(/^(-?\d+(?:\.(\d+))?)[eE]([+-]?\d+)$/);
        if (!match) {
          throw new Error(`Cannot convert '${val}' to a BigInt`);
        }
        const digits = match[1].replace('.', '');
        const decimalPlaces = match[2]?.length ?? 0;
        const exponent = parseInt(match[3], 10) - decimalPlaces;
        if (exponent < 0) {
          throw new Error(`Cannot convert '${val}' to a BigInt: result is not an integer`);
        }
        return BigInt(digits) * 10n ** BigInt(exponent);
      }
      return BigInt(val);
    },
    defaultValue: defaultVal,
  };
}

/**
 * Generates parseEnv for an optional numerical config value.
 * Empty strings are already handled by getValueFromEnvWithFallback.
 * @param validationFn - Optional extra validation applied to the parsed value; should throw on invalid input
 */
export function optionalNumberConfigHelper(
  validationFn?: (val: number) => void,
): Pick<ConfigParser<number>, 'parseEnv'> {
  return {
    parseEnv: (val: string) => {
      const parsed = parseSafeInteger(val);
      validationFn?.(parsed);
      return parsed;
    },
  };
}

/**
 * Generates parseEnv for an enum-like config value. Matching ignores case and surrounding whitespace; any other value
 * throws, listing the accepted ones.
 */
export function enumConfigHelper<T extends string>(values: readonly T[], defaultValue: NoInfer<T>): ConfigParser<T>;
export function enumConfigHelper<T extends string>(values: readonly T[]): Pick<ConfigParser<T>, 'parseEnv'>;
export function enumConfigHelper<T extends string>(values: readonly T[], defaultValue?: NoInfer<T>): ConfigParser<T> {
  return {
    parseEnv: (val: string) => {
      const sanitizedVal = val.trim().toLowerCase();
      const match = values.find(v => v.toLowerCase() === sanitizedVal);
      if (match === undefined) {
        throw new Error(`Invalid config value '${val}' (must be one of ${values.join(', ')})`);
      }
      return match;
    },
    ...(defaultValue !== undefined && { defaultValue }),
  };
}

/**
 * Generates parseEnv and default values for a boolean config value.
 * @param defaultVal - The default value to use if the environment variable is not set or is invalid
 * @returns Object with parseEnv and default values for a boolean config value
 */
export function booleanConfigHelper(
  defaultVal = false,
): Required<
  Pick<ConfigMapping<boolean>, 'parseEnv' | 'defaultValue' | 'isBoolean'> & { parseVal: (val: string) => boolean }
> {
  const parse = (val: string | boolean) => (typeof val === 'boolean' ? val : parseBooleanEnv(val));
  return {
    parseEnv: parse,
    parseVal: parse,
    defaultValue: defaultVal,
    isBoolean: true,
  };
}

export function secretValueConfigHelper<T>(parse: (val: string | undefined) => T): ConfigParser<SecretValue<T>> & {
  parseVal: (val: string) => SecretValue<T>;
} {
  const wrap = (val: string) => new SecretValue(parse(val));
  return {
    parseEnv: wrap,
    parseVal: wrap,
    defaultValue: new SecretValue(parse(undefined)),
  };
}

export { parseBooleanEnv } from './parse-env.js';

export function secretStringConfigHelper(): {
  parseEnv: (val: string) => SecretValue<string>;
  parseVal: (val: string) => SecretValue<string>;
  defaultValue: undefined;
};
export function secretStringConfigHelper(defaultValue: string): {
  parseEnv: (val: string) => SecretValue<string>;
  parseVal: (val: string) => SecretValue<string>;
  defaultValue: SecretValue<string>;
};
export function secretStringConfigHelper(defaultValue?: string): {
  parseEnv: (val: string) => SecretValue<string>;
  parseVal: (val: string) => SecretValue<string>;
  defaultValue: SecretValue<string> | undefined;
} {
  const parse = (val: string) => new SecretValue(val);
  return {
    parseEnv: parse,
    parseVal: parse,
    defaultValue: defaultValue !== undefined ? new SecretValue(defaultValue) : undefined,
  };
}

export function secretFrConfigHelper(): {
  parseEnv: (val: string) => SecretValue<Fr>;
  parseVal: (val: string) => SecretValue<Fr>;
  defaultValue: undefined;
};
export function secretFrConfigHelper(defaultValue: Fr): {
  parseEnv: (val: string) => SecretValue<Fr>;
  parseVal: (val: string) => SecretValue<Fr>;
  defaultValue: SecretValue<Fr>;
};
export function secretFrConfigHelper(defaultValue?: Fr): {
  parseEnv: (val: string) => SecretValue<Fr>;
  parseVal: (val: string) => SecretValue<Fr>;
  defaultValue: SecretValue<Fr> | undefined;
} {
  const parse = (val: string) => new SecretValue(Fr.fromHexString(val));
  return {
    parseEnv: parse,
    parseVal: parse,
    defaultValue: defaultValue !== undefined ? new SecretValue(defaultValue) : undefined,
  };
}

export function secretFqConfigHelper(): {
  parseEnv: (val: string) => SecretValue<Fq>;
  parseVal: (val: string) => SecretValue<Fq>;
  defaultValue: undefined;
};
export function secretFqConfigHelper(defaultValue: Fq): {
  parseEnv: (val: string) => SecretValue<Fq>;
  parseVal: (val: string) => SecretValue<Fq>;
  defaultValue: SecretValue<Fq>;
};
export function secretFqConfigHelper(defaultValue?: Fq): {
  parseEnv: (val: string) => SecretValue<Fq>;
  parseVal: (val: string) => SecretValue<Fq>;
  defaultValue: SecretValue<Fq> | undefined;
} {
  const parse = (val: string) => new SecretValue(Fq.fromHexString(val));
  return {
    parseEnv: parse,
    parseVal: parse,
    defaultValue: defaultValue !== undefined ? new SecretValue(defaultValue) : undefined,
  };
}

/**
 * Parses a string into a safe integer, throwing if the value is numeric but not an integer.
 *
 * Unlike `parseInt`, this does not silently truncate decimals: `'0.8'` throws rather than
 * becoming `0`. A fractional value indicates the caller intended a non-integer where only
 * integers are supported (use `floatConfigHelper`/`percentageConfigHelper` for those).
 * @param value - The string value to parse
 * @returns The parsed integer value
 */
function parseSafeInteger(value: string): number {
  const parsedValue = parseFloat(value);
  if (!Number.isSafeInteger(parsedValue)) {
    throw new Error(`Invalid integer config value '${value}'; expected a whole number`);
  }
  return parsedValue;
}

/**
 * Parses a string into a finite floating-point number, throwing if the value is not a finite number.
 *
 * Invalid input (e.g. `'abc'`, or an overflow to `Infinity`) throws rather than being silently
 * swallowed, so a misconfigured value fails loudly instead of falling back to the config default.
 * @param value - The string value to parse
 * @returns The parsed number
 */
function parseFiniteNumber(value: string): number {
  const parsedValue = parseFloat(value);
  if (!Number.isFinite(parsedValue)) {
    throw new Error(`Invalid number config value '${value}'`);
  }
  return parsedValue;
}

/**
 * Picks specific keys from the given configuration mappings.
 *
 * @template T - The type of the full configuration object.
 * @template K - The keys to pick from the configuration object.
 * @param {ConfigMappingsType<T>} configMappings - The full configuration mappings object.
 * @param {K[]} keys - The keys to pick from the configuration mappings.
 * @returns {ConfigMappingsType<Pick<T, K>>} - A new configuration mappings object containing only the specified keys.
 */
export function pickConfigMappings<T, K extends keyof T>(
  configMappings: ConfigMappingsType<T>,
  keys: K[],
): ConfigMappingsType<Pick<T, K>> {
  return Object.fromEntries(keys.map(key => [key, configMappings[key]])) as ConfigMappingsType<Pick<T, K>>;
}

/**
 * Extracts the default configuration values from the given configuration mappings.
 *
 * @template T - The type of the configuration object.
 * @param {ConfigMappingsType<T>} configMappings - The configuration mappings object.
 * @returns {T} - The configuration object with default values.
 */
export function getDefaultConfig<T>(configMappings: ConfigMappingsType<T>): T {
  const defaultConfig = {} as T;

  for (const key in configMappings) {
    if (configMappings[key] && configMappings[key].defaultValue !== undefined) {
      (defaultConfig as any)[key] = configMappings[key].defaultValue;
    }
  }

  return defaultConfig;
}
