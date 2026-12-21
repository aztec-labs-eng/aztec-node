/** Returns the stderr captured by a failed `execFileSync` call, or the error itself as a string if there is none. */
export function getExecErrorOutput(err: unknown): string {
  const stderr = typeof err === 'object' && err !== null && 'stderr' in err ? err.stderr : undefined;
  return String(stderr ?? err);
}
