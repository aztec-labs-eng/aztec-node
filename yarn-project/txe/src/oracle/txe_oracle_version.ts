/**
 * The TXE oracle version constants are used to check that the oracle interface used for tests is in sync between
 * TXE and Aztec.nr. This is separate from the contract oracle version in `pxe/src/oracle_version.ts`, which covers
 * oracles used during contract execution by PXE.
 *
 * The Noir counterparts are in `noir-projects/aztec-nr/aztec/src/test/helpers/txe_oracles.nr`.
 */
<<<<<<< HEAD
export const TXE_ORACLE_VERSION_MAJOR = 13;
=======
export const TXE_ORACLE_VERSION_MAJOR = 15;
>>>>>>> 44a520dea2 (feat!: separate salts and ephemeral keys from message ciphertexts (#893))
export const TXE_ORACLE_VERSION_MINOR = 0;

/**
 * This hash is computed from the TXE-specific entries in `TXE_ORACLE_REGISTRY` and is used to
 * detect when those interfaces change. When it does, bump:
 *   - TXE_ORACLE_VERSION_MAJOR (and reset MINOR to 0) for breaking changes, or
 *   - TXE_ORACLE_VERSION_MINOR for additive changes (new oracle method added).
 */
<<<<<<< HEAD
export const TXE_ORACLE_INTERFACE_HASH = '0dfe793773ca2e5ebaa385c9fac6287548d3ff3ff114afec3205c6086d513cc2';
=======
export const TXE_ORACLE_INTERFACE_HASH = 'f7a8255dfe5746c8996aa51d53c1efa261b7f71159ad57e1c7008c577d2d46f5';
>>>>>>> 44a520dea2 (feat!: separate salts and ephemeral keys from message ciphertexts (#893))
