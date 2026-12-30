// Modified from yarn-project/oxide-client/src/errors.ts of Oxide. See NOTICE.md.

/** The same input will always fail, so there is no use in trying again. */
export class PermanentError extends Error {
  public override readonly name: string = 'PermanentError';
}

/** The portal or its registry is not what this package expects, or not yet. It can change with each L1 block. */
export class PortalError extends Error {
  public override readonly name = 'PortalError';
}

/** An enclave refused a request. It is deterministic, so it would refuse the same one again. */
export class EnclaveRejected extends PermanentError {
  public override readonly name = 'EnclaveRejected';
}

/**
 * No enclave answered, or something in front of it changed the answer. The fleet changes with time, so the same request
 * can work later or with another enclave.
 */
export class EnclaveUnavailable extends Error {
  public override readonly name = 'EnclaveUnavailable';
}
