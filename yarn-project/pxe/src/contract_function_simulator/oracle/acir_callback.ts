import { isProtocolContract } from '@aztec-labs/protocol-contracts';
import type { ACIRCallback, ACVMField } from '@aztec-labs/simulator/client';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { ORACLE_VERSION_MAJOR, ORACLE_VERSION_MINOR, PROTOCOL_ORACLE_VERSION } from '../../oracle_version.js';
import type { IMiscOracle, IPrivateExecutionOracle, IUtilityExecutionOracle } from './interfaces.js';
import { LEGACY_ORACLE_REGISTRY, type LegacyOracleEntry } from './legacy_oracle_registry.js';
import { type NamedValue, ORACLE_REGISTRY, type OracleRegistryEntry, makeEntry } from './oracle_registry.js';
import { PROTOCOL_ORACLE_REGISTRY, type ProtocolOracleEntry } from './protocol_oracle_registry.js';

export class UnavailableOracleError extends Error {
  constructor(oracleName: string) {
    super(`${oracleName} oracles not available with the current handler`);
  }
}

/**
 * Builds an ACIR callback from the oracle registry and a handler object.
 *
 * Each oracle call is dispatched by matching the oracle name against the registry for serialization, parsing the
 * `aztec_{oracleKind}_{methodName}` convention to resolve the handler, and calling the method directly. Unknown
 * oracle names produce enhanced error messages based on the contract's oracle version.
 */
export function buildACIRCallback(
  handler: OracleHandler,
  options: {
    /**
     * The contract whose function the callback is built for. Protocol contracts are only served the protocol oracles,
     * which no other contract is served.
     */
    contractAddress?: AztecAddress;
    currentRegistry?: Record<string, OracleRegistryEntry>;
    legacyRegistry?: Record<string, LegacyOracleEntry>;
    protocolRegistry?: Record<string, ProtocolOracleEntry>;
  } = {},
): ACIRCallback {
  const {
    contractAddress,
    currentRegistry = ORACLE_REGISTRY,
    legacyRegistry = LEGACY_ORACLE_REGISTRY,
    protocolRegistry = PROTOCOL_ORACLE_REGISTRY,
  } = options;
  const calledByProtocolContract = contractAddress !== undefined && isProtocolContract(contractAddress);
  const target = calledByProtocolContract
    ? buildProtocolOracleCallbacks(handler, protocolRegistry)
    : buildCurrentAndLegacyOracleCallbacks(handler, currentRegistry, legacyRegistry);
  return new Proxy(target, makeUnknownOracleTrap(handler, calledByProtocolContract));
}

function buildCurrentAndLegacyOracleCallbacks(
  handler: OracleHandler,
  currentRegistry: Record<string, OracleRegistryEntry>,
  legacyRegistry: Record<string, LegacyOracleEntry>,
): ACIRCallback {
  const target = {} as ACIRCallback;
  // eslint-disable-next-line aztec-custom/no-unsafe-cast -- methods are looked up by a name parsed from the oracle name at run time
  const handlerMethods = handler as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const [oracleKey, entry] of Object.entries(currentRegistry)) {
    const { oracleKind, methodName } = parseOracleName(oracleKey, 'Oracle');
    target[oracleKey] = async (...inputs: ACVMField[][]) => {
      assertHandlerSupportsOracleKind(handler, oracleKind);
      const named = entry.deserializeParams(inputs);
      const positional = named.map((p: NamedValue) => p.value);
      const result = await handlerMethods[methodName](...positional);
      return entry.serializeReturn(result);
    };
  }

  // Legacy oracle names: served for contracts compiled against a retired oracle version. Each reuses the current
  // handler of its `modernOracle`, or serves the call itself, and reshapes the wire (params and/or return) back to what
  // the old bytecode expects.
  for (const [legacyKey, legacy] of Object.entries(legacyRegistry)) {
    const { oracleKind } = parseOracleName(legacyKey, 'Legacy oracle');
    if (legacyKey in target) {
      throw new Error(`Legacy oracle "${legacyKey}" collides with a live oracle of the same name in the registry`);
    }
    const modernEntry = currentRegistry[legacy.modernOracle];
    const { methodName } = parseOracleName(legacy.modernOracle, 'Oracle');
    // Override only the side whose wire changed; inherit the other from the modern entry.
    const paramOverride = legacy.params;
    const paramSource = paramOverride ? makeEntry({ params: [...paramOverride.legacyType] }) : modernEntry;
    const returnOverride = legacy.returnType;
    const returnSource = returnOverride ? makeEntry({ returnType: returnOverride.legacyType }) : modernEntry;
    target[legacyKey] = async (...inputs: ACVMField[][]) => {
      assertHandlerSupportsOracleKind(handler, oracleKind);
      const legacyArgs = paramSource.deserializeParams(inputs).map(p => p.value);
      const positional = paramOverride ? await paramOverride.mapping(legacyArgs) : legacyArgs;
      const result = legacy.serve
        ? await legacy.serve(handler, positional)
        : await handlerMethods[methodName](...positional);
      return returnSource.serializeReturn(
        returnOverride ? await returnOverride.mapping(result, positional, handler) : result,
      );
    };
  }

  return target;
}

function buildProtocolOracleCallbacks(
  handler: OracleHandler,
  protocolRegistry: Record<string, ProtocolOracleEntry>,
): ACIRCallback {
  const target = {} as ACIRCallback;
  for (const [protocolKey, protocol] of Object.entries(protocolRegistry)) {
    const wire = makeEntry({ params: [...protocol.params], returnType: protocol.returnType });
    target[protocolKey] = async (...inputs: ACVMField[][]) => {
      assertHandlerSupportsOracleKind(handler, protocol.oracleKind);
      const args = wire.deserializeParams(inputs).map(p => p.value);
      return wire.serializeReturn(await protocol.serve(handler, args));
    };
  }
  return target;
}

/** Parses an `aztec_{oracleKind}_{method}` oracle name into its parts, throwing if it doesn't follow the convention. */
function parseOracleName(key: string, label: string): { oracleKind: string; methodName: string } {
  const match = key.match(/^aztec_(\w+?)_(.+)$/);
  if (!match) {
    throw new Error(`${label} "${key}" does not follow the aztec_{oracleKind}_{method} convention`);
  }
  return { oracleKind: match[1], methodName: match[2] };
}

/**
 * Proxy trap for the callback table: a known oracle name passes through; an unknown one throws a diagnostic keyed on
 * the contract's oracle version (version unknown, contract newer than this environment, or a same-version mismatch).
 */
function makeUnknownOracleTrap(handler: OracleHandler, calledByProtocolContract: boolean): ProxyHandler<ACIRCallback> {
  return {
    get(obj, prop: string) {
      // Own-property check only: `in` would match inherited `Object.prototype` keys (e.g. `constructor`, `toString`)
      // and return the built-in instead of falling through to the unknown-oracle diagnostic below.
      if (Object.hasOwn(obj, prop)) {
        return (obj as Record<string, unknown>)[prop];
      }

      return () => {
        if (calledByProtocolContract) {
          throw new Error(
            `Oracle '${prop}' not found. It was called by a protocol contract, whose oracles are those of protocol` +
              ` oracle version ${PROTOCOL_ORACLE_VERSION}.`,
          );
        }

        let contractVersion = undefined;
        if (reportsContractOracleVersion(handler)) {
          contractVersion = handler.nonOracleFunctionGetContractOracleVersion();
        }
        if (!contractVersion) {
          throw new Error(
            `Oracle '${prop}' not found and the contract's oracle version is unknown (the version check oracle ` +
              `was not called before '${prop}'). This usually means the contract was not compiled with the ` +
              `#[aztec] macro, which injects the version check as the first oracle call in every private/utility ` +
              `external function. If you're using a custom entry point, ensure assert_compatible_oracle_version() ` +
              `is called before any other oracle calls. See https://docs.aztec.network/errors/8`,
          );
        } else if (contractVersion.minor > ORACLE_VERSION_MINOR) {
          throw new Error(
            `Oracle '${prop}' not found.` +
              ` This usually means the contract requires a newer private execution environment than you have.` +
              ` Upgrade your private execution environment to a compatible version. The contract was compiled with` +
              ` Aztec.nr oracle version ${contractVersion.major}.${contractVersion.minor}, but this private` +
              ` execution environment only supports up to ${ORACLE_VERSION_MAJOR}.${ORACLE_VERSION_MINOR}.` +
              ` See https://docs.aztec.network/errors/8`,
          );
        } else {
          throw new Error(
            `Oracle '${prop}' not found.` +
              ` The contract's oracle version (${contractVersion.major}.${contractVersion.minor}) is compatible` +
              ` with this private execution environment (${ORACLE_VERSION_MAJOR}.${ORACLE_VERSION_MINOR}), so all` +
              ` standard oracles should be available. This could mean the contract was compiled against a modified` +
              ` version of Aztec.nr, or that it references an oracle that does not exist.` +
              ` See https://docs.aztec.network/errors/8`,
          );
        }
      };
    },
  };
}

type OracleHandler = IMiscOracle & (IUtilityExecutionOracle | IPrivateExecutionOracle);

type NonOracleFunctionGetContractOracleVersion = {
  nonOracleFunctionGetContractOracleVersion(): { major: number; minor: number } | undefined;
};

function reportsContractOracleVersion(
  handler: OracleHandler,
): handler is OracleHandler & NonOracleFunctionGetContractOracleVersion {
  return 'nonOracleFunctionGetContractOracleVersion' in handler;
}

function assertHandlerSupportsOracleKind(handler: OracleHandler, oracleKind: string): void {
  switch (oracleKind) {
    case 'misc':
      if (!('isMisc' in handler)) {
        throw new UnavailableOracleError('Misc');
      }
      break;
    case 'utl':
      if (!('isUtility' in handler)) {
        throw new UnavailableOracleError('Utility');
      }
      break;
    case 'prv':
      if (!('isPrivate' in handler)) {
        throw new UnavailableOracleError('Private');
      }
      break;
    default:
      throw new Error(`Unknown oracle kind: ${oracleKind}`);
  }
}
