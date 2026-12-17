import { Buffer } from 'buffer';
import { type ZodObject, type ZodRawShape, type ZodType, type ZodTypeAny, z } from 'zod';

import { pick } from '../collection/object.js';
import { isHex, withoutHexPrefix } from '../string/index.js';
import type { ZodFor } from './types.js';

export const hexSchema = z.string().refine(isHex, 'Not a valid hex string').transform(withoutHexPrefix);

// Copied from zod internals, which was copied from https://stackoverflow.com/questions/7860392/determine-if-string-is-in-base64-using-javascript
const base64Regex = /^([0-9a-zA-Z+/]{4})*(([0-9a-zA-Z+/]{2}==)|([0-9a-zA-Z+/]{3}=))?$/;

const isByte = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;

/**
 * Byte array checked as a whole, so a malformed array yields a single issue rather than one per element. A buffer has
 * no natural size bound to declare with `.max()`, so this is what keeps an oversized array of junk from allocating
 * memory proportional to its length.
 */
const byteArraySchema = z.custom<number[]>(
  value => Array.isArray(value) && value.every(isByte),
  'Not a valid byte array',
);

/** Schema for a buffer represented as a base64 string or a Buffer object. */
export const bufferSchema: ZodFor<Buffer> = z.union([
  // Serialization from base64 string.
  z
    .string()
    // We only test the str for base64 if it's shorter than 1024 bytes, otherwise we've run into maximum
    // stack size exceeded errors when trying to validate excessively long strings (such as contract bytecode).
    .refine(str => str.length > 1024 || base64Regex.test(str), 'Not a valid base64 string')
    .transform(data => Buffer.from(data, 'base64')),
  // Serialization from Buffer-annotated object.
  z
    .object({
      type: z.literal('Buffer'),
      data: byteArraySchema,
    })
    .transform(({ data }) => Buffer.from(data)),
  // Serialization from Buffer
  z.instanceof(Buffer),
]);

export type ZodNullableOptional<T extends ZodTypeAny> = ZodType<z.output<T> | undefined, z.input<T> | null | undefined>;

/**
 * Declares a parameter as optional. Use this over z.optional in order to accept nulls as undefineds.
 * This is required as JSON does not have an undefined type, and null is used to represent it, so we
 * need to convert nulls to undefineds as we parse.
 *
 * A wrapped `.default(...)` must fire when the field arrives as null, so normalize null and undefined
 * to undefined before the schema runs. A default schema is fed the value directly; wrapping it in
 * `.optional()` would short-circuit undefined past the default. A schema without a default is made
 * optional so a missing value is accepted.
 */
export function optional<T extends ZodTypeAny>(schema: T) {
  // Both null and undefined mean "absent" and normalize to undefined. JSON has no undefined, so a
  // skipped argument arrives as null, and a wrapped `.default(...)` must still fire on it. `.nullish()`
  // short-circuits null before a wrapped default, so a default schema is fed the normalized value
  // directly; the cast keeps the same caller-facing type as the plain optional case.
  const asOptional = schema.nullish().transform(value => value ?? undefined);
  if (schema instanceof z.ZodDefault) {
    // eslint-disable-next-line aztec-custom/no-unsafe-cast -- preprocess has unknown input, so its type loses that the field is optional
    return z.preprocess(value => value ?? undefined, schema) as unknown as typeof asOptional;
  }
  return asOptional;
}

type ToJsonIs<T, TRet> = T extends { toJSON(): TRet } ? T : never;

type HexHydratable = { fromString(str: string): any } | { fromBuffer(buf: Buffer): any };

type HexInstanceOf<TClass> = TClass extends
  | { fromString(str: string): infer TInstance }
  | { fromBuffer(buf: Buffer): infer TInstance }
  ? ToJsonIs<TInstance, string>
  : never;

/**
 * Creates a schema that accepts a hex string and uses it to hydrate an instance. Validation and hydration run in a
 * single zod transform rather than a chain of refinements, since each extra zod layer is measurable when parsing
 * thousands of field elements from a JSON-RPC response.
 * @param klazz - Class that implements either fromString or fromBuffer.
 * @returns A schema for the class.
 */
export function hexSchemaFor<TClass extends HexHydratable>(
  klazz: TClass,
  refinement?: (input: string) => boolean,
): ZodType<HexInstanceOf<TClass>, string> {
  const construct =
    'fromString' in klazz
      ? (str: string) => klazz.fromString(str)
      : (str: string) => klazz.fromBuffer(Buffer.from(withoutHexPrefix(str), 'hex'));
  return z.string().transform((str, ctx) => {
    const fail = (message: string) => {
      ctx.addIssue({ code: 'custom', message });
      return z.NEVER;
    };
    if (refinement && !refinement(str)) {
      return fail('Not a valid instance');
    }
    if (!isHex(str)) {
      return fail('Not a valid hex string');
    }
    return construct(str);
  });
}

/**
 * Creates a schema that accepts a base64 string and uses it to hydrate an instance.
 * @param klazz - Class that implements fromBuffer.
 * @returns A schema for the class.
 */
export function bufferSchemaFor<TClass extends { fromBuffer(buf: Buffer): any }>(
  klazz: TClass,
  refinement?: (buf: Buffer) => boolean,
): ZodType<TClass extends { fromBuffer(buf: Buffer): infer TInstance } ? ToJsonIs<TInstance, Buffer> : never, string> {
  return bufferSchema.refine(refinement ?? (() => true), 'Not a valid buffer').transform(klazz.fromBuffer.bind(klazz));
}

/**
 * Creates a schema for a js Map type that matches the serialization used in jsonStringify.
 * @param maxSize - Maximum number of entries. `Infinity` leaves the entry list unbounded, for data that is never parsed
 * from untrusted input.
 */
export function mapSchema<TKey, TValue>(
  key: ZodFor<TKey>,
  value: ZodFor<TValue>,
  maxSize: number,
): ZodFor<Map<TKey, TValue>> {
  return boundedArray(z.tuple([key, value]), maxSize).transform(parsed => new Map(parsed));
}

/**
 * Creates a schema for a js Set type that matches the serialization used in jsonStringify.
 * @param maxSize - Maximum number of entries. `Infinity` leaves the entry list unbounded, for data that is never parsed
 * from untrusted input.
 */
export function setSchema<T>(value: ZodFor<T>, maxSize: number): ZodFor<Set<T>> {
  return boundedArray(value, maxSize).transform(parsed => new Set(parsed));
}

function boundedArray<T extends ZodTypeAny>(item: T, maxSize: number) {
  return Number.isFinite(maxSize) ? z.array(item).max(maxSize) : z.array(item);
}

/**
 * Pipes whose input guard checks the size of the record they feed before it parses any entry, which zod's own checks
 * cannot show. This is the opt-out of the unbounded-container walker, the only reader: it treats a record that is the
 * immediate output of one of these pipes as bounded. Only `boundedRecord` adds to it.
 */
export const sizeCheckedBeforeParse = new WeakSet<z.core.$ZodType>();

/**
 * Creates a record schema that rejects objects with more than `maxKeys` keys before parsing any entry. A record has no
 * size bound zod checks up front, and a `.refine` on the record would only run after every entry was parsed. Input that
 * is not a plain object skips the key count and is rejected by the record itself, so an array is never enumerated.
 */
export function boundedRecord<TKey extends z.core.$ZodRecordKey, TValue extends ZodTypeAny>(
  key: TKey,
  value: TValue,
  maxKeys: number,
) {
  const guarded = z
    .custom<object>(input => !z.core.util.isPlainObject(input) || Object.keys(input).length <= maxKeys, {
      message: `Must have at most ${maxKeys} entries`,
    })
    .pipe(z.record(key, value));
  sizeCheckedBeforeParse.add(guarded);
  return guarded;
}

/**
 * Wraps a recursive schema so that input nested more than `maxDepth` arrays or objects deep fails before zod recurses
 * into it. Parsing deeply nested input through `z.lazy` otherwise overflows the stack.
 */
export function withMaxDepth<T extends ZodTypeAny>(schema: T, maxDepth: number) {
  return z
    .custom<unknown>(input => !isNestedDeeperThan(input, maxDepth), {
      message: `Must not be nested more than ${maxDepth} levels deep`,
    })
    .pipe(schema);
}

// Runs before the inner schema's size caps. Arrays are walked by index, which allocates nothing per element, so a wide
// array costs no memory before `.max()` rejects it. Objects are walked with `for…in`, for which V8 collects the full
// key list before the first iteration, so a wide object costs memory proportional to its key count, the same order as
// the parsed object itself. Recursion is bounded by `maxDepth`.
function isNestedDeeperThan(value: unknown, maxDepth: number, depth = 0): boolean {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  if (depth >= maxDepth) {
    return true;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (isNestedDeeperThan(value[i], maxDepth, depth + 1)) {
        return true;
      }
    }
    return false;
  }
  for (const key in value) {
    if (Object.hasOwn(value, key) && isNestedDeeperThan(Reflect.get(value, key), maxDepth, depth + 1)) {
      return true;
    }
  }
  return false;
}

/** Given an already parsed and validated object, extracts the keys defined in the given schema. Does not validate again. */
export function pickFromSchema<T extends object, S extends ZodObject<ZodRawShape>>(obj: T, schema: S) {
  return pick(obj, ...Object.keys(schema.shape));
}
