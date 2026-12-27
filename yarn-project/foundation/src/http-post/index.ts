import { Buffer } from 'buffer';

/** Limits of a request, all of which it needs. */
export type HttpPostLimits = {
  /** For the whole answer, not only for its start. */
  timeoutMs: number;
  /** Longest body to read, once it is decompressed. */
  maxBytes: number;
  signal?: AbortSignal;
};

/** The server did not give an answer that fits the limits. The message never has the URL, the headers or the body. */
export class HttpPostError extends Error {
  constructor(
    message: string,
    /** Whether the same request could work right after. */
    public readonly canRetry: boolean,
  ) {
    super(message);
    this.name = 'HttpPostError';
  }
}

/**
 * Sends JSON to a server of the operator, which can be on a private network, and returns the answer whatever its status.
 * Does not follow redirects. The URL must never come from a request, or from anything that its target returns.
 */
export async function postJson(
  url: string,
  body: unknown,
  { timeoutMs, maxBytes, signal }: HttpPostLimits,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    return { status: response.status, body: await readBody(response, maxBytes) };
  } catch (err) {
    if (err instanceof HttpPostError) {
      throw err;
    }
    signal?.throwIfAborted();
    // The errors of fetch, and their causes, can have the host, the port or a header.
    throw timeout.aborted
      ? new HttpPostError(`no answer in ${timeoutMs}ms`, true)
      : new HttpPostError(`the connection failed${describeCode(err)}`, true);
  }
}

async function readBody({ body }: Response, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = body?.getReader();
  try {
    for (let read = await reader?.read(); read && !read.done; read = await reader?.read()) {
      length += read.value.length;
      if (length > maxBytes) {
        throw new HttpPostError(`the answer is longer than ${maxBytes} bytes`, false);
      }
      chunks.push(read.value);
    }
  } finally {
    // Closes the connection if there is something left.
    await reader?.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString();
}

function describeCode(err: unknown): string {
  const cause = err instanceof Error ? err.cause : undefined;
  const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
  return typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? ` with ${code}` : '';
}
