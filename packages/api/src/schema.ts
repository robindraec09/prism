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

/**
 * The steps of a validator location (`#/items/0/a%20b`): the validator
 * percent-encodes each step (`encodeURI`) after the `~0`/`~1` escapes.
 *
 * @internal
 */
export function pointerSteps(pointer: string): string[] {
  const raw = pointer.replace(/^#/, '');
  if (raw === '') return [];
  return raw
    .slice(1)
    .split('/')
    .map((s) => {
      let step = s;
      try {
        step = decodeURIComponent(s);
      } catch {
        // Not percent-encoded after all (a location built by hand).
      }
      return unescapePointer(step);
    });
}

/** `#/items/0/id` → `$.items[0].id`. Digit-only steps are shown as indexes. */
function pointerToPath(pointer: string): string {
  const segments: JsonPathSegment[] = pointerSteps(pointer).map((s) =>
    /^(0|[1-9]\d*)$/.test(s) ? Number(s) : s,
  );
  return formatJsonPath(segments);
}

// Units that only say "a child failed"; the child carries the useful message.
// When the child is a `false` schema, the wrapper is what names the culprit, so
// the `false` unit is turned into a "... is not allowed" error (see `falseError`).
const WRAPPERS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  'additionalProperties',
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

// Wrappers whose `false` child sits one step below them: a property or an item.
const PROPERTY_WRAPPERS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  'additionalProperties',
  'unevaluatedProperties',
]);
const ITEM_WRAPPERS: ReadonlySet<string> = new Set([
  'items',
  'prefixItems',
  'additionalItems',
  'unevaluatedItems',
]);

/** @internal One unit of the validator's output. */
export interface OutputUnit {
  readonly instanceLocation: string;
  readonly keyword: string;
  readonly keywordLocation: string;
  readonly error: string;
}

function unescapePointer(step: string): string {
  return step.replace(/~1/g, '/').replace(/~0/g, '~');
}

/**
 * A leaf failure before its instance location is formatted: `instance` is
 * the validator's location (`#/items/0`).
 *
 * @internal
 */
export interface LeafError {
  readonly instance: string;
  readonly keyword: string;
  readonly schemaPath: string;
  readonly message: string;
}

/**
 * A `false` schema unit says only "False boolean schema." (and the validator
 * gives it the instance location as its schema location). The wrapper that
 * applied it, which the validator lists just before it, says which property or
 * item was refused.
 */
function falseError(unit: OutputUnit, wrapper: OutputUnit | undefined): LeafError {
  const parent = wrapper?.instanceLocation;
  const childStep =
    parent !== undefined && unit.instanceLocation.startsWith(`${parent}/`)
      ? unit.instanceLocation.slice(parent.length + 1)
      : undefined;
  if (wrapper !== undefined && childStep !== undefined && !childStep.includes('/')) {
    const step = unescapePointer(childStep);
    const indexed = wrapper.keyword === 'properties' || wrapper.keyword === 'prefixItems';
    const schemaPath = indexed
      ? `${wrapper.keywordLocation}/${childStep}`
      : wrapper.keywordLocation;
    let message: string | undefined;
    if (PROPERTY_WRAPPERS.has(wrapper.keyword)) {
      message = `Property ${JSON.stringify(step)} is not allowed.`;
    } else if (wrapper.keyword === 'propertyNames') {
      message = `Property name ${JSON.stringify(step)} is not allowed.`;
    } else if (ITEM_WRAPPERS.has(wrapper.keyword)) {
      message = `Item ${step} is not allowed.`;
    }
    if (message !== undefined) {
      return { instance: parent ?? '#', keyword: wrapper.keyword, schemaPath, message };
    }
  }
  // `false` under allOf, $ref, if/then/else, dependentSchemas, or the root schema.
  return {
    instance: unit.instanceLocation,
    keyword: 'false',
    schemaPath: wrapper?.keywordLocation ?? '#',
    message: 'No value is allowed here (the schema is false).',
  };
}

const FAILED_PROPERTY =
  /^Property "(.*)" (?:does not match schema|matches pattern ".*" but does not match associated schema)\.$/;
const RECHECKED_PROPERTY =
  /^Property "(.*)" does not match (?:additional|unevaluated) properties schema\.$/;

/**
 * Keeps the leaf failures. Wrapper units ("a child failed") are dropped, and a
 * `false` child is reported through its wrapper ("Property "x" is not allowed").
 * The validator reports a property that failed its own schema once more under
 * `additionalProperties` / `unevaluatedProperties` (it only counts properties
 * that passed as evaluated); that second report and everything under it is
 * noise once the property's own failure is listed, so it is dropped.
 *
 * @internal
 */
export function leafErrors(units: readonly OutputUnit[]): LeafError[] {
  const failedProperties = new Set<string>();
  for (const u of units) {
    if (u.keyword === 'properties' || u.keyword === 'patternProperties') {
      const key = FAILED_PROPERTY.exec(u.error)?.[1];
      if (key !== undefined) failedProperties.add(`${u.instanceLocation}\0${key}`);
    }
  }
  const out: LeafError[] = [];
  const seen = new Set<string>();
  let wrapper: OutputUnit | undefined;
  // The instance location of a re-checked property whose units are skipped.
  let skipUnder: string | undefined;
  for (const u of units) {
    if (skipUnder !== undefined) {
      if (u.instanceLocation === skipUnder || u.instanceLocation.startsWith(`${skipUnder}/`)) {
        continue;
      }
      skipUnder = undefined;
    }
    let error: LeafError;
    if (u.keyword === 'false') {
      error = falseError(u, wrapper);
    } else if (WRAPPERS.has(u.keyword)) {
      wrapper = u;
      if (u.keyword === 'additionalProperties' || u.keyword === 'unevaluatedProperties') {
        const key = RECHECKED_PROPERTY.exec(u.error)?.[1];
        if (key !== undefined && failedProperties.has(`${u.instanceLocation}\0${key}`)) {
          // The validator's locations are escaped, then percent-encoded (`encodeURI`).
          const escaped = encodeURI(key.replace(/~/g, '~0').replace(/\//g, '~1'));
          skipUnder = `${u.instanceLocation}/${escaped}`;
        }
      }
      continue;
    } else {
      error = {
        instance: u.instanceLocation,
        keyword: u.keyword,
        schemaPath: u.keywordLocation,
        message: u.error,
      };
    }
    const id = `${pointerSteps(error.instance).join('/')}\0${error.schemaPath}\0${error.message}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(error);
  }
  // Only wrappers (for example `contains` with no matching item): keep them
  // rather than report nothing.
  if (out.length === 0) {
    return units.map((u) => ({
      instance: u.instanceLocation,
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
    : {
        valid: false,
        errors: leafErrors(result.errors).map(({ instance, ...rest }) => ({
          path: pointerToPath(instance),
          ...rest,
        })),
      };
}
