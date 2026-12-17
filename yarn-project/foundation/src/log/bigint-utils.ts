/**
 * Converts bigint values to strings recursively in a log object to avoid serialization issues. Errors are returned
 * unchanged, since walking their properties or calling their toJSON would lose their message and stack.
 */
export function convertBigintsToStrings(obj: unknown): unknown {
  if (typeof obj === 'bigint') {
    return String(obj);
  }

  if (Array.isArray(obj)) {
    return obj.map(item => convertBigintsToStrings(item));
  }

  if (obj !== null && typeof obj === 'object') {
    if (obj instanceof Error) {
      return obj;
    }
    const serializable: { toJSON?: unknown } = obj;
    if (typeof serializable.toJSON === 'function') {
      return convertBigintsToStrings(serializable.toJSON());
    }
    const result: Record<string, unknown> = {};
    for (const key in obj) {
      result[key] = convertBigintsToStrings((obj as Record<string, unknown>)[key]);
    }
    return result;
  }

  return obj;
}
