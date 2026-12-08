import { Validator, type Schema, type SchemaDraft } from '@cfworker/json-schema';
import { PrismError } from '@prismtest/core';

import { formatJsonPath, type JsonPathSegment } from './json-path.js';

/**
 * A JSON Schema: an object (`{ type: 'object', required: ['id'] }`) or a
 * boolean schema. Drafts 4, 6, 7, 2019-09 and 2020-12 are supported.
 *
 * @example
 * ```ts
 * import type { JsonSchema } from '@prismtest/api';
 *
 * const order: JsonSchema = {
 *   type: 'object',
 *   required: ['id', 'qty'],
 *   properties: { id: { type: 'string' }, qty: { type: 'integer', minimum: 1 } },
 * };
 * ```
 */
export type JsonSchema = Readonly<Record<string, unknown>> | boolean;

/** The JSON Schema draft to validate with. */
export type JsonSchemaDraft = '4' | '6' | '7' | '2019-09' | '2020-12';

/**
 * Options of {@link validateSchema}.
 *
 * @example
 * ```ts
 * import type { ValidateSchemaOptions } from '@prismtest/api';
 *
 * const opts: ValidateSchemaOptions = { draft: '7' };
 * ```
 */
export interface ValidateSchemaOptions {
  /**
   * The draft. Default: the one the schema's `$schema` names, else 2020-12
   * (which is also what OpenAPI 3.1 uses).
   */
  readonly draft?: JsonSchemaDraft;
}

/**
 * One reason a value does not match a schema.
 *
 * @example
 * ```ts
 * import type { SchemaError } from '@prismtest/api';
 *
 * const e: SchemaError = { path: '$.qty', keyword: 'minimum', schemaPath: '#/properties/qty/minimum', message: '0 is less than 1.' };
 * ```
 */
export interface SchemaError {
  /** Where in the value, as a JSON path: `$`, `$.items[0].id`. */
  readonly path: string;
  /** The schema keyword that failed, for example `required` or `type`. */
  readonly keyword: string;
  /** Where in the schema, as a JSON pointer fragment: `#/properties/qty/minimum`. */
  readonly schemaPath: string;
  /** What is wrong, for example `Instance does not have required property "id".` */
  readonly message: string;
}

/**
 * The result of {@link validateSchema}.
 *
 * @example
 * ```ts
 * import type { SchemaResult } from '@prismtest/api';
 *
 * const ok: SchemaResult = { valid: true, errors: [] };
 * ```
 */
export interface SchemaResult {
  readonly valid: boolean;
  /** The most specific failures, in schema order; empty when `valid`. */
  readonly errors: readonly SchemaError[];
}

const DRAFTS: Readonly<Record<string, SchemaDraft>> = {
  'json-schema.org/draft-04/schema': '4',
  'json-schema.org/draft-06/schema': '7',
  'json-schema.org/draft-07/schema': '7',
  'json-schema.org/draft/2019-09/schema': '2019-09',
  'json-schema.org/draft/2020-12/schema': '2020-12',
  'spec.openapis.org/oas/3.1/dialect/base': '2020-12',
};

function draftOf(schema: JsonSchema, option: JsonSchemaDraft | undefined): SchemaDraft {
  if (option !== undefined) {
    if (!['4', '6', '7', '2019-09', '2020-12'].includes(option)) {
      throw new PrismError({
        code: 'invalid-request',
        message: `validateSchema() option draft must be '4', '6', '7', '2019-09' or '2020-12', but got ${JSON.stringify(option)}.`,
        retryable: false,
      });
    }
    // Draft 6 is draft 7 without if/then/else and a few formats; the validator has no separate mode.
    return option === '6' ? '7' : option;
  }
  const declared = typeof schema === 'object' ? schema['$schema'] : undefined;
  if (typeof declared === 'string') {
    const key = declared.replace(/^https?:\/\//, '').replace(/#$/, '');
    const draft = DRAFTS[key];
    if (draft !== undefined) return draft;
  }
  return '2020-12';
}

// Compiled validators per schema object and draft. The validator writes resolved
// `$ref` data into the schema it is given, so it gets a private copy: user schemas
// are never changed. A schema object must not be mutated after its first use.
const cache = new WeakMap<object, Map<SchemaDraft, Validator>>();

function validatorFor(schema: JsonSchema, draft: SchemaDraft): Validator {
  if (typeof schema === 'boolean') return new Validator(schema, draft, false);
  let byDraft = cache.get(schema);
  const cached = byDraft?.get(draft);
  if (cached !== undefined) return cached;
  let copy: Schema;
  try {
    copy = structuredClone(schema) as Schema;
  } catch (error) {
    throw new PrismError({
      code: 'invalid-request',
      message:
        'The schema is not plain JSON data (it holds a function, a class instance or a symbol), so it cannot be used. ' +
        'Pass the schema as parsed JSON.',
      retryable: false,
      cause: error,
    });
  }
  const validator = new Validator(copy, draft, false);
  if (byDraft === undefined) {
    byDraft = new Map();
    cache.set(schema, byDraft);
  }
  byDraft.set(draft, validator);
  return validator;
}

/** `#/items/0/id` → `$.items[0].id`. Digit-only steps are shown as indexes. */
function pointerToPath(pointer: string): string {
  const raw = pointer.replace(/^#/, '');
  if (raw === '') return '$';
  const segments: JsonPathSegment[] = raw
    .slice(1)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    .map((s) => (/^(0|[1-9]\d*)$/.test(s) ? Number(s) : s));
  return formatJsonPath(segments);
}

// Units that only say "a child failed"; the child carries the useful message.
const WRAPPERS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  'items',
  'prefixItems',
  'additionalItems',
  'contains',
  'unevaluatedItems',
  'unevaluatedProperties',
  'dependentSchemas',
  'dependencies',
  'propertyNames',
  'allOf',
  '$ref',
  '$recursiveRef',
  '$dynamicRef',
  'if',
  'then',
  'else',
]);

interface OutputUnit {
  readonly instanceLocation: string;
  readonly keyword: string;
  readonly keywordLocation: string;
  readonly error: string;
}

/**
 * Keeps the leaf failures. The validator reports a property that failed its
 * own schema once more under `additionalProperties` (it only counts properties
 * that passed as evaluated), followed by a "False boolean schema" unit; both
 * are noise once the property's own failure is listed.
 */
function leafErrors(units: readonly OutputUnit[]): SchemaError[] {
  const failedProperties = new Set<string>();
  for (const u of units) {
    if (u.keyword === 'properties') {
      const key = /^Property "(.*)" does not match schema\.$/.exec(u.error)?.[1];
      if (key !== undefined) failedProperties.add(`${u.instanceLocation}\0${key}`);
    }
  }
  const out: SchemaError[] = [];
  const seen = new Set<string>();
  for (const u of units) {
    if (WRAPPERS.has(u.keyword) || u.keyword === 'false') continue;
    if (u.keyword === 'additionalProperties') {
      const key = /^Property "(.*)" does not match additional properties schema\.$/.exec(
        u.error,
      )?.[1];
      if (key !== undefined && failedProperties.has(`${u.instanceLocation}\0${key}`)) continue;
    }
    const error: SchemaError = {
      path: pointerToPath(u.instanceLocation),
      keyword: u.keyword,
      schemaPath: u.keywordLocation,
      message:
        u.keyword === 'additionalProperties'
          ? u.error.replace('does not match additional properties schema', 'is not allowed')
          : u.error,
    };
    const id = `${error.path}\0${error.schemaPath}\0${error.message}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(error);
  }
  // Only wrappers (an unusual schema): keep them rather than report nothing.
  if (out.length === 0) {
    return units.map((u) => ({
      path: pointerToPath(u.instanceLocation),
      keyword: u.keyword,
      schemaPath: u.keywordLocation,
      message: u.error,
    }));
  }
  return out;
}

/**
 * Validates a value against a JSON Schema (API-4). Uses
 * `@cfworker/json-schema` (MIT, no dependencies), which supports drafts 4,
 * 7, 2019-09 and 2020-12 (draft 6 is validated as draft 7), local `$ref`s
 * (`#/$defs/...`, `$id`, `$anchor`) and the common `format`s (`date-time`,
 * `email`, `uri`, `uuid`, …). Compiled schemas are cached per schema object,
 * so treat a schema as read-only once it has been used. The schema itself is
 * never modified.
 *
 * @param value - The value, for example `res.json()`.
 * @param schema - The schema.
 * @param options - The draft, when the schema does not name one in `$schema`.
 * @returns `valid` and the most specific errors.
 * @throws PrismError `invalid-request` when the schema cannot be used (not JSON
 *   data, an unresolvable `$ref`).
 *
 * @example
 * ```ts
 * import { validateSchema } from '@prismtest/api';
 *
 * const result = validateSchema({ id: 7 }, { type: 'object', properties: { id: { type: 'string' } } });
 * result.valid; // false
 * result.errors[0]; // { path: '$.id', keyword: 'type', message: 'Instance type "number" is invalid. Expected "string".', ... }
 * ```
 */
export function validateSchema(
  value: unknown,
  schema: JsonSchema,
  options: ValidateSchemaOptions = {},
): SchemaResult {
  if (
    typeof schema !== 'boolean' &&
    (typeof schema !== 'object' || schema === null || Array.isArray(schema))
  ) {
    throw new PrismError({
      code: 'invalid-request',
      message: `A JSON Schema must be an object or a boolean, but got ${Array.isArray(schema) ? 'an array' : String(schema)}. For example: { type: 'object', required: ['id'] }.`,
      retryable: false,
    });
  }
  const validator = validatorFor(schema, draftOf(schema, options.draft));
  let result: { valid: boolean; errors: OutputUnit[] };
  try {
    result = validator.validate(value) as typeof result;
  } catch (error) {
    // For example `Unresolved $ref "other.json"`, followed by a list of known schemas.
    const first = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    throw new PrismError({
      code: 'invalid-request',
      message: `The schema could not be used: ${first} Only references inside the schema (#/$defs/…, $id, $anchor) are resolved.`,
      retryable: false,
      cause: error,
    });
  }
  return result.valid
    ? { valid: true, errors: [] }
    : { valid: false, errors: leafErrors(result.errors) };
}
