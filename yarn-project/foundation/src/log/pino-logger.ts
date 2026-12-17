import { type Color, createColors, isColorSupported } from 'colorette';
import isNode from 'detect-node';
import { pino, symbols } from 'pino';
import type { Writable } from 'stream';

import { compactArray } from '../collection/array.js';
import { getEnv } from '../config/env.js';
import type { EnvVar } from '../config/index.js';
import { parseBooleanEnv } from '../config/parse-env.js';
import { inspect } from '../inspect/index.js';
import { AWSCloudLoggerConfig } from './aws-logger-config.js';
import { convertBigintsToStrings } from './bigint-utils.js';
import { GoogleCloudLoggerConfig } from './gcloud-logger-config.js';
import { type LogFilters, formatLogLevelSpec, getLogLevelFromFilters, parseLogLevelEnvVar } from './log-filters.js';
import type { LogLevel } from './log-levels.js';
import type { LogData, LogFn } from './log_fn.js';

/** Optional bindings to pass to createLogger for additional context. */
export type LoggerBindings = {
  /** Actor label shown in logs (e.g., 'MAIN', 'prover-node'). */
  actor?: string;
  /** Instance identifier for distinguishing multiple instances of the same component. */
  instanceId?: string;
};

const MAX_MODULE_NAME_LENGTH = 256;

// Allow global hooks for providing default bindings.
// Used by withLoggerBindings in pino-logger-server to propagate bindings via AsyncLocalStorage.
type LogBindingsHandler = () => LoggerBindings | undefined;
const logBindingsHandlers: LogBindingsHandler[] = [];

export function addLogBindingsHandler(handler: LogBindingsHandler): void {
  logBindingsHandlers.push(handler);
}

export function removeLogBindingsHandler(handler: LogBindingsHandler) {
  const index = logBindingsHandlers.indexOf(handler);
  if (index !== -1) {
    logBindingsHandlers.splice(index, 1);
  }
}

function getBindingsFromHandlers(): LoggerBindings | undefined {
  for (const handler of logBindingsHandlers) {
    const bindings = handler();
    if (bindings) {
      return bindings;
    }
  }
  return undefined;
}

export function createLogger(module: string, bindings?: LoggerBindings): Logger {
  module = module.slice(0, MAX_MODULE_NAME_LENGTH).replace(/^aztec:/, '');

  const resolvedBindings = { ...getBindingsFromHandlers(), ...bindings };
  const actor = resolvedBindings?.actor;
  const instanceId = resolvedBindings?.instanceId;

  const getPinoLogger = createPinoChild(module, { actor, instanceId });

  // We check manually for isLevelEnabled to avoid calling processLogData unnecessarily.
  // Note that isLevelEnabled is missing from the browser version of pino.
  const logFn = (level: LogLevel, msg: string, data?: unknown) => {
    const pinoLogger = getPinoLogger();
    // Data handlers copy the data into a new object, which would drop a bare error's message and stack.
    const logData = data instanceof Error ? { err: data } : ((data as LogData) ?? {});
    return isLevelEnabled(pinoLogger, level) && pinoLogger[level](processLogData(logData), msg);
  };

  return {
    silent: () => {},
    // TODO(palla/log): Should we move err to data instead of the text message?
    /** Log as fatal. Use when an error has brought down the system. */
    fatal: (msg: string, err?: unknown, data?: unknown) => logFn('fatal', formatErr(msg, err), data),
    /** Log as error. Use for errors in general. */
    error: (msg: string, err?: unknown, data?: unknown) => logFn('error', formatErr(msg, err), data),
    /** Log as warn. Use for when we stray from the happy path. */
    warn: (msg: string, data?: unknown) => logFn('warn', msg, data),
    /** Log as info. Use for providing an operator with info on what the system is doing. */
    info: (msg: string, data?: unknown) => logFn('info', msg, data),
    /** Log as verbose. Use for when we need additional insight on what a subsystem is doing. */
    verbose: (msg: string, data?: unknown) => logFn('verbose', msg, data),
    /** Log as debug. Use for when we need debugging info to troubleshoot an issue on a specific component. */
    debug: (msg: string, data?: unknown) => logFn('debug', msg, data),
    /** Log as trace. Use for when we want to denial-of-service any recipient of the logs. */
    trace: (msg: string, data?: unknown) => logFn('trace', msg, data),
    /** Level of the logger */
    get level() {
      return getPinoLogger().level as LogLevel;
    },
    /** Whether the given level is enabled for this logger. */
    isLevelEnabled: (level: LogLevel) => isLevelEnabled(getPinoLogger(), level),
    /** Module name for the logger. */
    module,
    /** Creates another logger by extending this logger module name and preserving bindings. */
    createChild: (childModule: string) => createLogger(`${module}:${childModule}`, { actor, instanceId }),
    /** Returns the bindings (actor, instanceId) for this logger. */
    getBindings: () => ({ actor, instanceId }),
  };
}

/**
 * Returns a logger for the given module. If loggerOrBindings is already a Logger, returns it directly.
 * Otherwise, creates a new logger with the given module name and bindings.
 */
export function resolveLogger(module: string, loggerOrBindings?: Logger | LoggerBindings): Logger {
  if (loggerOrBindings && 'info' in loggerOrBindings) {
    return loggerOrBindings as Logger;
  }
  return createLogger(module, loggerOrBindings);
}

// Allow global hooks for processing log data.
// Used for injecting OTEL trace_id in telemetry client.
type LogDataHandler = (data: LogData) => LogData;
const logDataHandlers: LogDataHandler[] = [];

export function addLogDataHandler(handler: LogDataHandler): void {
  logDataHandlers.push(handler);
}

export function removeLogDataHandler(handler: LogDataHandler): void {
  const index = logDataHandlers.indexOf(handler);
  if (index !== -1) {
    logDataHandlers.splice(index, 1);
  }
}

function processLogData(data: LogData): LogData {
  return logDataHandlers.reduce((accum, handler) => handler(accum), data);
}

// Patch isLevelEnabled missing from pino/browser.
function isLevelEnabled(logger: pino.Logger<'verbose', boolean>, level: LogLevel): boolean {
  return typeof logger.isLevelEnabled === 'function'
    ? logger.isLevelEnabled(level)
    : logger.levels.values[level] >= logger.levels.values[logger.level];
}

// Load log levels from environment variables. These exports reflect the startup configuration;
// the current values (mutable via setLogLevel) are tracked separately below.
const defaultLogLevel = getEnv().NODE_ENV === 'test' ? 'silent' : 'info';
export const [logLevel, logFilters] = parseLogLevelEnvVar(getEnv().LOG_LEVEL, defaultLogLevel);

let currentLogLevel: LogLevel = logLevel;
let currentLogFilters: LogFilters = logFilters;

// Bumped on every setLogLevel. Pino children fix their level at creation and do not follow later changes to the
// parent, so each child compares this against the generation it last synced to and recomputes its level lazily on
// its next use. This avoids keeping a registry of every live logger, since some code paths create short-lived ones.
let logLevelGeneration = 0;

/**
 * Creates a pino child logger with the current per-module filter level applied. Returns an accessor rather than the
 * logger itself: every use must go through it so the child picks up levels changed via setLogLevel.
 * Internal to the logging module: use createLogger unless a raw pino instance is required.
 */
export function createPinoChild(module: string, bindings: LoggerBindings = {}): () => pino.Logger<'verbose'> {
  const { actor, instanceId } = bindings;
  const child = logger.child(
    { module, ...(actor && { actor }), ...(instanceId && { instanceId }) },
    { level: getLogLevelFromFilters(currentLogFilters, module) },
  );
  let syncedGeneration = logLevelGeneration;
  return () => {
    if (syncedGeneration !== logLevelGeneration) {
      child.level = getLogLevelFromFilters(currentLogFilters, module) ?? currentLogLevel;
      syncedGeneration = logLevelGeneration;
    }
    return child;
  };
}

/**
 * Updates the log level and per-module filters of all loggers created via createLogger, and of loggers created
 * afterwards. Accepts the same format as the `LOG_LEVEL` env var (e.g. `info` or `debug;trace:sequencer,p2p`).
 * Only affects the current thread: worker threads and spawned processes such as prover agents keep their own
 * configuration.
 * @param spec - Log level spec in `LOG_LEVEL` env var format. Throws if invalid, leaving current levels untouched.
 */
export function setLogLevel(spec: string): void {
  const [newLevel, newFilters] = parseLogLevelEnvVar(spec, defaultLogLevel);
  const previous = getLogLevel();
  currentLogLevel = newLevel;
  currentLogFilters = newFilters;
  logger.level = newLevel;
  logLevelGeneration++;
  logger.info({ module: 'logger' }, `Updated log level from ${previous} to ${getLogLevel()}`);
}

/** Returns the current log level and per-module filters in the `LOG_LEVEL` env var format. */
export function getLogLevel(): string {
  return formatLogLevelSpec(currentLogLevel, currentLogFilters);
}

// Define custom logging levels for pino.
const customLevels = { verbose: 25 };

// Global pino options, tweaked for the active cloud logging backend.
const useGcloudLogging = parseBooleanEnv(getEnv()['USE_GCLOUD_LOGGING' satisfies EnvVar]);
const useAwsLogging = parseBooleanEnv(getEnv()['USE_AWS_LOGGING' satisfies EnvVar]);
const loggingConfig = useGcloudLogging
  ? GoogleCloudLoggerConfig
  : useAwsLogging
    ? AWSCloudLoggerConfig
    : {
        formatters: {},
        messageKey: 'msg',
      };

const redactedPaths = [
  'validatorPrivateKeys',
  // for both the validator and the prover
  'publisherPrivateKeys',
  'peerIdPrivateKey',
  // bot keys
  'l1PrivateKey',
  'senderPrivateKey',
  // blob sink
  'l1ConsensusHostApiKeys',
  // sensitive options used in the CLI
  'privateKey',
  'mnemonic',
  'l1Mnemonic',
  'l1PrivateKey',
];

const pinoOpts: pino.LoggerOptions<keyof typeof customLevels> = {
  customLevels,
  messageKey: loggingConfig.messageKey,
  useOnlyCustomLevels: false,
  level: logLevel,
  redact: {
    paths: [
      ...redactedPaths,
      ...redactedPaths.map(p => `config.${p}`),
      ...redactedPaths.map(p => `cfg.${p}`),
      ...redactedPaths.map(p => `options.${p}`),
      ...redactedPaths.map(p => `opts.${p}`),
    ],
  },
  formatters: {
    log: obj => convertBigintsToStrings(obj) as Record<string, unknown>,
    ...loggingConfig.formatters,
  },
  serializers: { err: serializeError, error: serializeError },
};

export const levels = {
  labels: { ...pino.levels.labels, ...Object.fromEntries(Object.entries(customLevels).map(e => e.reverse())) },
  values: { ...pino.levels.values, ...customLevels },
};

// Transport options for pretty logging to stderr via pino-pretty.
const colorEnv = getEnv()['FORCE_COLOR' satisfies EnvVar];
const useColor = colorEnv === undefined ? isColorSupported : parseBooleanEnv(colorEnv);
const { bold, reset, cyan, magenta, yellow, blue, green, magentaBright, yellowBright, blueBright, greenBright } =
  createColors({ useColor });

// Per-actor coloring: each unique actor gets a different color for easier visual distinction.
// Disabled when LOG_NO_COLOR_PER_ACTOR is set to a truthy value.
const useColorPerActor = useColor && !parseBooleanEnv(getEnv()['LOG_NO_COLOR_PER_ACTOR' satisfies EnvVar]);
const actorColors: Color[] = [yellow, magenta, blue, green, magentaBright, yellowBright, blueBright, greenBright];
const actorColorMap = new Map<string, Color>();
let nextColorIndex = 0;

/** Returns the color function assigned to a given actor, assigning a new one if needed. */
export function getActorColor(actor: string): Color {
  let color = actorColorMap.get(actor);
  if (!color) {
    color = actorColors[nextColorIndex % actorColors.length];
    actorColorMap.set(actor, color);
    nextColorIndex++;
  }
  return color;
}

/** Resets the actor-to-color mapping. Useful for testing. */
export function resetActorColors(): void {
  actorColorMap.clear();
  nextColorIndex = 0;
}

// String template for messageFormat (used in worker threads and when per-actor coloring is disabled).
const messageFormatString = `${bold('{module}')}{if actor} ${cyan('{actor}')}{end}{if instanceId} ${reset(cyan('{instanceId}'))}{end} ${reset('{msg}')}`;

// Function for messageFormat when per-actor coloring is enabled (can only be used in-process, not worker threads).
type LogObject = { actor?: string; module?: string; instanceId?: string; msg?: string };

/** Formats a log message with per-actor coloring. Actor, module, and instanceId share the same color. */
export function formatLogMessage(log: LogObject, messageKey: string): string {
  const actor = log.actor;
  const module = log.module ?? '';
  const instanceId = log.instanceId;
  const msg = log[messageKey as keyof LogObject] ?? '';

  // Use actor color for actor, module, and instanceId when actor is present
  const color = actor ? getActorColor(actor) : cyan;

  let result = bold(color(module));
  if (actor) {
    result += ' ' + color(actor);
  }
  if (instanceId) {
    result += ' ' + reset(color(instanceId));
  }
  result += ' ' + reset(String(msg));
  return result;
}

// Base options for pino-pretty (shared between transport and direct use).
const pinoPrettyBaseOpts = {
  destination: 2,
  sync: true,
  colorize: useColor,
  ignore: 'module,actor,instanceId,pid,hostname,trace_id,span_id,trace_flags,severity,severityText,severityNumber',
  customLevels: 'fatal:60,error:50,warn:40,info:30,verbose:25,debug:20,trace:10',
  customColors: 'fatal:bgRed,error:red,warn:yellow,info:green,verbose:magenta,debug:blue,trace:gray',
  minimumLevel: 'trace' as const,
  singleLine: !parseBooleanEnv(getEnv()['LOG_MULTILINE' satisfies EnvVar]),
};

/**
 * Pino-pretty options for direct use (e.g., jest/setup.mjs).
 * Includes function-based messageFormat for per-actor coloring when enabled.
 */
export const pinoPrettyOpts = {
  ...pinoPrettyBaseOpts,
  messageFormat: useColorPerActor ? formatLogMessage : messageFormatString,
};

// Transport options use string template only (functions can't be serialized to worker threads).
const prettyTransportOpts = {
  ...pinoPrettyBaseOpts,
  messageFormat: messageFormatString,
};

const prettyTransport: pino.TransportTargetOptions = {
  target: 'pino-pretty',
  options: prettyTransportOpts,
  level: 'trace',
};

// Transport for vanilla stdio logging as JSON.
const stdioTransport: pino.TransportTargetOptions = {
  target: 'pino/file',
  options: { destination: 2 },
  level: 'trace',
};

// Transport for OpenTelemetry logging. While defining this here is an abstraction leakage since this
// should live in the telemetry-client, it is necessary to ensure that the logger is initialized with
// the correct transport. Tweaking transports of a live pino instance is tricky, and creating a new instance
// would mean that all child loggers created before the telemetry-client is initialized would not have
// this transport configured. Note that the target is defined as the export in the telemetry-client,
// since pino will load this transport separately on a worker thread, to minimize disruption to the main loop.
const otlpEndpoint = getEnv()['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT' satisfies EnvVar];
const otlpEnabled = !!otlpEndpoint && !useGcloudLogging;
const otelOpts = { levels };
const otelTransport: pino.TransportTargetOptions = {
  target: '@aztec-labs/telemetry-client/otel-pino-stream',
  options: otelOpts,
  level: 'trace',
};
function makeLogger() {
  if (!isNode) {
    // We are on the browser.
    return pino({ ...pinoOpts, browser: { asObject: false } });
  }
  // If running in a child process then cancel this if statement section by uncommenting below
  // else if (false) {
  else if (getEnv().JEST_WORKER_ID) {
    // We are on jest, so we need sync logging and stream to stderr.
    // We expect jest/setup.mjs to kick in later and replace set up a pretty logger,
    // but if for some reason it doesn't, at least we're covered with a default logger.
    return pino(pinoOpts, pino.destination(2));
  } else {
    // Regular nodejs with transports on worker thread, using pino-pretty for console logging if LOG_JSON
    // is not set, and an optional OTLP transport if the OTLP endpoint is set.
    const targets: pino.TransportSingleOptions[] = compactArray([
      parseBooleanEnv(getEnv().LOG_JSON) ? stdioTransport : prettyTransport,
      otlpEnabled ? otelTransport : undefined,
    ]);
    return pino(pinoOpts, pino.transport({ targets, levels: levels.values }));
  }
}

export const logger = makeLogger();

// Log the logger configuration.
logger.verbose(
  {
    module: 'logger',
    ...logFilters.reduce((accum, [module, level]) => ({ ...accum, [`log.${module}`]: level }), {}),
  },
  isNode
    ? `Logger initialized with level ${logLevel}` + (otlpEnabled ? ` with OTLP exporter to ${otlpEndpoint}` : '')
    : `Browser console logger initialized with level ${logLevel}`,
);

/** The logger, including the stream it writes to, which pino keeps under a symbol that its logger type omits. */
const loggerWithStream: typeof logger & { [symbols.streamSym]?: pino.DestinationStream } = logger;

/**
 * Overwrites the logging stream with a different destination.
 * Used by jest/setup.mjs to set up a pretty logger.
 */
export function overwriteLoggingStream(stream: Writable): void {
  loggerWithStream[symbols.streamSym] = stream;
}

/**
 * Registers an additional destination to the pino logger.
 * Use only when working with destinations, not worker transports.
 */
export function registerLoggingStream(stream: Writable): void {
  logger.verbose({ module: 'logger' }, `Registering additional logging stream`);
  const original = loggerWithStream[symbols.streamSym];
  const destination = original
    ? pino.multistream(
        [
          // Set streams to lowest logging level, and control actual logging from the parent logger
          // otherwise streams default to info and refuse to log anything below that.
          { level: 'trace', stream: original },
          { level: 'trace', stream },
        ],
        { levels: levels.values },
      )
    : stream;
  loggerWithStream[symbols.streamSym] = destination;
}

/** Log function that accepts an exception object */
type ErrorLogFn = (msg: string, err?: unknown, data?: LogData) => void;

/**
 * Logger that supports multiple severity levels.
 */
export type Logger = { [K in LogLevel]: LogFn } & {
  /** Fatal log function */
  fatal: ErrorLogFn;
  /** Error log function */
  error: ErrorLogFn;
} & {
  level: LogLevel;
  isLevelEnabled: (level: LogLevel) => boolean;
  module: string;
  createChild: (childModule: string) => Logger;
  /** Returns the bindings (actor, instanceId) for this logger. */
  getBindings: () => LoggerBindings;
};

/**
 * Concatenates a log message and an exception.
 * @param msg - Log message
 * @param err - Error to log
 * @returns A string with both the log message and the error message.
 */
function formatErr(msg: string, err?: unknown): string {
  if (!err) {
    return msg;
  }

  try {
    return `${msg}: ${inspect(err)}`;
  } catch {
    // inspect can crash on error objects with broken property descriptors
    try {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string
      return `${msg}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
    } catch {
      // if even String(err) fails, return the original message with a note about the error
      return `${msg}: [unserializable error]`;
    }
  }
}

/**
 * Serializes an error in log data with its type, message and stack, converting bigints in its fields to strings. Its
 * other fields are the ones its toJSON returns if it defines one, or else all of them, with its cause as a nested
 * object.
 */
function serializeError(err: unknown): unknown {
  let serialized: unknown = err;
  if (err instanceof Error) {
    const basicFields = { type: err.constructor.name, message: err.message, stack: err.stack };
    if ('toJSON' in err && typeof err.toJSON === 'function') {
      // toJSON picks which fields are safe to log, e.g. leaving out circular request objects
      serialized = { ...basicFields, ...err.toJSON() };
    } else {
      try {
        serialized = pino.stdSerializers.errWithCause(err);
      } catch {
        // errWithCause tags each error it walks with a symbol, which throws when the error is frozen
        serialized = basicFields;
      }
    }
  }
  return convertBigintsToStrings(serialized);
}
