/**
 * The TXE oracle version constants are used to check that the oracle interface used for tests is in sync between
 * TXE and Aztec.nr. This is separate from the contract oracle version in `pxe/src/oracle_version.ts`, which covers
 * oracles used during contract execution by PXE.
 *
 * The Noir counterparts are in `noir-projects/aztec-nr/aztec/src/test/helpers/txe_oracles.nr`.
 */
<<<<<<< HEAD
export const TXE_ORACLE_VERSION_MAJOR = 14;
=======
export const TXE_ORACLE_VERSION_MAJOR = 16;
>>>>>>> f66de1c313 (feat!: use P-521 instead of Grumpkin in the hybrid shared secret (#908))
export const TXE_ORACLE_VERSION_MINOR = 0;

/**
 * This hash is computed from the TXE-specific entries in `TXE_ORACLE_REGISTRY` and is used to
 * detect when those interfaces change. When it does, bump:
 *   - TXE_ORACLE_VERSION_MAJOR (and reset MINOR to 0) for breaking changes, or
 *   - TXE_ORACLE_VERSION_MINOR for additive changes (new oracle method added).
 */
<<<<<<< HEAD
export const TXE_ORACLE_INTERFACE_HASH = '0563510c6fce8331aefac07d016ead99a19d4e24909217b7b2f56214854b4c43';
=======
export const TXE_ORACLE_INTERFACE_HASH = 'dcb8d895195a32c08292746e96d0206f677440f61bb74be944cc1149201d063a';
>>>>>>> f66de1c313 (feat!: use P-521 instead of Grumpkin in the hybrid shared secret (#908))
