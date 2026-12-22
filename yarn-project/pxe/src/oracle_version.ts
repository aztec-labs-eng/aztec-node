/// The oracle version constants are used to check that the oracle interface is in sync between PXE and Aztec.nr.
/// We version the oracle interface as `major.minor` where:
///   - `major` = backward-breaking changes (must match exactly between PXE and Aztec.nr)
///   - `minor` = oracle additions (non-breaking; PXE minor >= contract minor)
///
/// The Noir counterparts are in `noir-projects/aztec-nr/aztec/src/oracle/version.nr`.
///
/// @dev Whenever a contract function or Noir test is run, the `aztec_misc_assertCompatibleOracleVersion` oracle is called.
/// If the major version is incompatible, an error is thrown immediately. The minor version is recorded by the PXE and
/// used to provide helpful error messages if a contract calls an oracle that doesn't exist. We don't throw immediately
/// if AZTEC_NR_MINOR > PXE_MINOR because if a contract is updated to use a newer Aztec.nr dependency without actually
/// using any of the new oracles then there is no reason to throw.
export const ORACLE_VERSION_MAJOR = 33;
export const ORACLE_VERSION_MINOR = 17;

/** Whether this PXE's oracle version is `major.minor` or newer. */
export function isOracleVersionAtLeast(major: number, minor: number): boolean {
  return ORACLE_VERSION_MAJOR > major || (ORACLE_VERSION_MAJOR === major && ORACLE_VERSION_MINOR >= minor);
}

/// This hash is computed from `ORACLE_REGISTRY` (each oracle's name, ordered parameter names and
/// types, and return type) and is used to detect when the oracle interface changes. When it does, you need to either:
/// - increment `ORACLE_VERSION_MAJOR` and reset `ORACLE_VERSION_MINOR` to zero if the change is breaking, or
/// - increment only `ORACLE_VERSION_MINOR` if the change is additive (a new oracle was added).
///
/// These constants must be kept in sync between this file and `noir-projects/aztec-nr/aztec/src/oracle/version.nr`.
export const ORACLE_INTERFACE_HASH = '5fa37e7e6ae11ec51ffa95ee9c3f3e7035f121c5d93f957ec531c322761f8f94';

/// The oracle interface served to the protocol contracts, which is versioned separately from the Aztec.nr one above.
/// It is a single number that must match exactly: protocol contracts are only rebuilt when they are redeployed on a
/// protocol upgrade, so it is the protocol version of that upgrade.
export const PROTOCOL_ORACLE_VERSION = 6;

/// This hash is computed from the protocol oracles (each oracle's name, ordered parameter names and types, and return
/// type) and is used to detect when their interface changes. Deployed protocol contracts stop working when it does, so
/// the change can only ship with a protocol upgrade that redeploys them built against the new interface, which sets
/// `PROTOCOL_ORACLE_VERSION` to that upgrade's protocol version.
export const PROTOCOL_ORACLE_INTERFACE_HASH = 'b5334010e76dadd5afb21716f01c301f2023404aed526f959d55a22318f13b98';
