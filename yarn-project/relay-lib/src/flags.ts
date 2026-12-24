import { RelayCodecError } from './errors.js';

/** Bits of the flags byte. The two lowest ones determine the last argument of the target call. */
export enum RelayFlag {
  /** The target takes the Outbox witnesses of the referenced messages. */
  WITNESSES = 0x01,
  /** The target takes arguments that the relayer resolves. */
  RESOLVED_ARGS = 0x02,
  /** The executor exposes the request to the target during the call. */
  EXPOSE_CONTEXT = 0x04,
  /** The executor verifies the request's own ledger-to-vault message before the call. */
  REQUIRE_PROVEN = 0x08,
}

/** The flags that determine the last argument of the target call. */
export const ARGS_FLAGS = RelayFlag.WITNESSES | RelayFlag.RESOLVED_ARGS;

const ALL_FLAGS = ARGS_FLAGS | RelayFlag.EXPOSE_CONTEXT | RelayFlag.REQUIRE_PROVEN;

/** Returns whether a flag is set. */
export function hasFlag(flags: number, flag: RelayFlag): boolean {
  return (flags & flag) !== 0;
}

/** Rejects unknown flags, and a witnesses flag that does not match the number of messages. */
export function assertRelayFlags(flags: number, messageCount: number): void {
  if (flags < 0 || flags > ALL_FLAGS) {
    throw new RelayCodecError('unsupported_flags', `Unsupported flags 0x${flags.toString(16)}`);
  }
  if (hasFlag(flags, RelayFlag.WITNESSES) !== messageCount > 0) {
    throw new RelayCodecError(
      'message_flag_mismatch',
      `Flags 0x${flags.toString(16)} do not match a payload with ${messageCount} messages`,
    );
  }
}
