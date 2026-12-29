import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { dereference, validate, type Schema, type SchemaDraft } from '@cfworker/json-schema';
import { PrismError } from '@prismtest/core';

import { formatJsonPath, type JsonPathSegment } from './json-path.js';
import { HttpResponse, rawRequestOf } from './response.js';
import { leafErrors, pointerSteps, type OutputUnit } from './schema.js';

/**
 * An OpenAPI 3.0 or 3.1 document as parsed JSON (API-4).
 *
 * @example
 * ```ts
 * import type { OpenApiDocument } from '@prismtest/api';
 *
 * const doc: OpenApiDocument = { openapi: '3.1.0', info: { title: 'Orders', version: '1' }, paths: {} };
 * ```
 */
export type OpenApiDocument = Readonly<Record<string, unknown>>;

/**
 * Options of {@link loadOpenApi}.
 *
 * @example
 * ```ts
 * import type { OpenApiOptions } from '@prismtest/api';
 *
 * const opts: OpenApiOptions = { basePath: '/api/v2' };
 * ```
 */
export interface OpenApiOptions {
  /**
   * Path prefix removed from request paths before they are matched against
   * the spec's `paths`, for example `/api/v2`. Default: the path of each
   * `servers[].url` (variables replaced by their `default`), longest first,
   * then no prefix.
   */
  readonly basePath?: string;
}

/**
 * The operation a request was matched to.
 *
 * @example
 * ```ts
 * import type { OpenApiOperation } from '@prismtest/api';
 *
 * const op: OpenApiOperation = { method: 'GET', path: '/orders/{id}', operationId: 'getOrder', pathParams: { id: '42' } };
 * ```
 */
export interface OpenApiOperation {
  /** Upper-case method, for example `GET`. */
  readonly method: string;
  /** The path template as written in the spec, for example `/orders/{id}`. */
  readonly path: string;
  readonly operationId: string | undefined;
  /** Path parameters read from the URL, percent-decoded. */
  readonly pathParams: Readonly<Record<string, string>>;
}

/**
 * Where an {@link OpenApiError} was found: no matching `operation`, an
 * undocumented `status`, the `content-type`, a `header`, the `body`, or a
 * `path`, `query` or `cookie` parameter.
 */
export type OpenApiErrorLocation =
  | 'operation'
  | 'status'
  | 'content-type'
  | 'header'
  | 'body'
  | 'path'
  | 'query'
  | 'cookie';

/**
 * One way a request or response does not match the spec.
 *
 * @example
 * ```ts
 * import type { OpenApiError } from '@prismtest/api';
 *
 * const e: OpenApiError = {
 *   source: 'response',
 *   in: 'body',
 *   name: undefined,
 *   pointer: '/items/0/qty',
 *   path: '$.items[0].qty',
 *   keyword: 'minimum',
 *   schemaPath: '#/components/schemas/Item/properties/qty/minimum',
 *   message: '0 is less than 1.',
 * };
 * ```
 */
export interface OpenApiError {
  /** Whether the request or the response is wrong. */
  readonly source: 'request' | 'response';
  readonly in: OpenApiErrorLocation;
  /** The header or parameter name, for `header`, `path`, `query` and `cookie`. */
  readonly name: string | undefined;
  /**
   * Where in the body or the parameter value, as a JSON pointer (RFC 6901):
   * `''` is the whole value, `/items/0/qty` a nested one.
   */
  readonly pointer: string;
  /** The same place as a JSON path: `$`, `$.items[0].qty`. */
  readonly path: string;
  /** The schema keyword that failed (`required`, `type`, …), or `responses`, `content`, `operation` for spec lookups. */
  readonly keyword: string;
  /**
   * Where in the spec, as a JSON pointer fragment, with `$ref`s followed:
   * `#/components/schemas/Item/properties/qty/minimum`.
   */
  readonly schemaPath: string;
  readonly message: string;
}

/**
 * The result of {@link OpenApiSpec.validateResponse} and
 * {@link OpenApiSpec.validateRequest}.
 *
 * @example
 * ```ts
 * const result = spec.validateResponse(res);
 * if (!result.valid) console.log(result.errors.map(formatOpenApiError));
 * ```
 */
export interface OpenApiResult {
  readonly valid: boolean;
  /** The matched operation; `undefined` when none matched (then `errors` says why). */
  readonly operation: OpenApiOperation | undefined;
  readonly errors: readonly OpenApiError[];
}

/** Header values as a plain object; names are case-insensitive. */
export type OpenApiHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

/**
 * A request to check with {@link OpenApiSpec.validateRequest}. `url` may be
 * relative (`/orders?limit=5`). The body is `json` (any JSON value) or
 * `body` (bytes or text, parsed as JSON when the content type is JSON).
 *
 * @example
 * ```ts
 * import type { OpenApiRequest } from '@prismtest/api';
 *
 * const req: OpenApiRequest = { method: 'POST', url: '/orders', json: { sku: 'TSHIRT-M', qty: 2 } };
 * ```
 */
export interface OpenApiRequest {
  readonly method: string;
  readonly url: string | URL;
  readonly headers?: OpenApiHeaders;
  readonly body?: string | Uint8Array;
  readonly json?: unknown;
}

/**
 * A response to check with {@link OpenApiSpec.validateResponse}, when it is
 * not an `HttpResponse`. `method` and `url` are those of the request.
 *
 * @example
 * ```ts
 * import type { OpenApiResponse } from '@prismtest/api';
 *
 * const res: OpenApiResponse = { method: 'GET', url: '/orders/42', status: 200, json: { id: '42' } };
 * ```
 */
export interface OpenApiResponse extends OpenApiRequest {
  readonly status: number;
}

/**
 * Options of {@link OpenApiSpec.validateResponse}.
 *
 * @example
 * ```ts
 * spec.validateResponse(res, { method: 'GET' }); // a POST answered by a 303 redirect to a GET
 * ```
 */
export interface ValidateResponseOptions {
  /** The method to look the operation up with. Default: the request's. */
  readonly method?: string;
  /** The URL to look the operation up with. Default: the final URL (after redirects). */
  readonly url?: string | URL;
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const BASE_URI = 'https://prism.invalid/openapi.json';

type Json = Record<string, unknown>;
type Direction = 'request' | 'response';

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string, cause?: unknown): PrismError {
  return new PrismError({
    code: 'invalid-request',
    message,
    retryable: false,
    ...(cause === undefined ? {} : { cause }),
  });
}

function escapeStep(step: string): string {
  return step.replace(/~/g, '~0').replace(/\//g, '~1');
}

function toPointer(steps: readonly string[]): string {
  return steps.map((s) => `/${escapeStep(s)}`).join('');
}

/** `#/components/schemas/Order` → its steps; `undefined` for a reference to another document. */
function localRefSteps(ref: string): string[] | undefined {
  if (!ref.startsWith('#')) return undefined;
  return pointerSteps(ref);
}

function at(root: unknown, steps: readonly string[]): unknown {
  let node = root;
  for (const step of steps) {
    if (Array.isArray(node)) node = node[Number(step)];
    else if (isObject(node)) node = node[step];
    else return undefined;
  }
  return node;
}

interface Located {
  readonly node: Json;
  /** Steps from the document root, after following `$ref`s. */
  readonly steps: readonly string[];
}

/** Follows local `$ref`s of an OpenAPI object (parameter, response, …). */
function resolveObject(doc: Json, node: unknown, steps: readonly string[]): Located | undefined {
  let current = node;
  let where = steps;
  for (let hops = 0; hops < 32; hops++) {
    if (!isObject(current)) return undefined;
    const ref = current['$ref'];
    if (typeof ref !== 'string') return { node: current, steps: where };
    const target = localRefSteps(ref);
    if (target === undefined) {
      throw invalid(
        `The OpenAPI spec refers to another document (${JSON.stringify(ref)} at #${toPointer(where)}). ` +
          'Only references inside the spec (#/components/…) are supported; bundle the spec into one file first.',
      );
    }
    current = at(doc, target);
    where = target;
    if (current === undefined) {
      throw invalid(`The OpenAPI spec's $ref ${JSON.stringify(ref)} points to nothing.`);
    }
  }
  throw invalid(`The OpenAPI spec has a $ref cycle at #${toPointer(steps)}.`);
}

// ---------------------------------------------------------------------------
// The schema-only copy given to the validator.
//
// The validator gets a copy that keeps the document's shape (so every
// `#/...` pointer still resolves) but only what holds schemas, with
// `parameters` arrays turned into objects keyed by index and annotations
// (`example`, `x-*`, …) dropped from schemas. OpenAPI 3.0 schemas are
// converted on the way (`nullable`), and `readOnly` / `writeOnly` properties
// are dropped from `required` for the direction being checked.
//
// Only the schemas in it are indexed, each at its own pointer
// (`schemaPositions`): the validator's indexer would take any container
// (`paths`, `responses`, a component map) for a schema, skipping keys that are
// JSON Schema keywords (`default` responses, a component named `type`) and
// reading an `id` key as a schema id.
// ---------------------------------------------------------------------------

const SCHEMA_MAP = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
]);
const SCHEMA_ARRAY = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SCHEMA_ONE = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'propertyNames',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contentSchema',
]);
const ANNOTATIONS = new Set(['example', 'examples', 'xml', 'externalDocs', 'discriminator']);

interface CopyContext {
  readonly doc: Json;
  readonly v30: boolean;
  readonly direction: Direction;
  /** Wrappers made for `nullable` without a `type`: `{ anyOf: [{ type: 'null' }, schema] }`. */
  readonly synthetic: WeakSet<object>;
}

/** Whether the property schema (following local `$ref`s) is `readOnly` / `writeOnly`. */
function hasFlag(ctx: CopyContext, schema: unknown, flag: 'readOnly' | 'writeOnly'): boolean {
  let node = schema;
  for (let hops = 0; hops < 32 && isObject(node); hops++) {
    if (node[flag] === true) return true;
    const ref = node['$ref'];
    // OpenAPI 3.0 ignores siblings of $ref; 3.1 does not, and the flag was checked above.
    if (typeof ref !== 'string') return false;
    const steps = localRefSteps(ref);
    if (steps === undefined) return false;
    node = at(ctx.doc, steps);
  }
  return false;
}

/** A local `$ref`'s target, or the node itself; `undefined` for anything else. */
function follow(doc: Json, node: unknown): Json | undefined {
  let current = node;
  for (let hops = 0; hops < 32 && isObject(current); hops++) {
    const ref = current['$ref'];
    if (typeof ref !== 'string') return current;
    const steps = localRefSteps(ref);
    if (steps === undefined) return undefined;
    current = at(doc, steps);
  }
  return undefined;
}

/**
 * Names of the properties marked `flag` in a schema and in its `allOf`
 * branches (following local `$ref`s), so a `required` in one branch can see
 * a `readOnly` property declared in another (`allOf: [{ $ref: Base }, { required: ['id'] }]`).
 */
function flaggedNames(
  ctx: CopyContext,
  schema: unknown,
  flag: 'readOnly' | 'writeOnly',
  seen = new Set<object>(),
): Set<string> {
  const out = new Set<string>();
  const node = follow(ctx.doc, schema);
  if (node === undefined || seen.has(node)) return out;
  seen.add(node);
  const properties = node['properties'];
  if (isObject(properties)) {
    for (const [name, prop] of Object.entries(properties)) {
      if (hasFlag(ctx, prop, flag)) out.add(name);
    }
  }
  const allOf = node['allOf'];
  if (Array.isArray(allOf)) {
    for (const branch of allOf) {
      for (const name of flaggedNames(ctx, branch, flag, seen)) out.add(name);
    }
  }
  return out;
}

const NO_NAMES: ReadonlySet<string> = new Set();

/**
 * Copies a schema for the validator. `inherited`: property names marked
 * `readOnly` (requests) or `writeOnly` (responses) in the `allOf` siblings of
 * this schema, which its `required` must not demand either.
 */
function copySchema(
  ctx: CopyContext,
  schema: unknown,
  inherited: ReadonlySet<string> = NO_NAMES,
): unknown {
  if (!isObject(schema)) return schema;
  const flag = ctx.direction === 'request' ? 'readOnly' : 'writeOnly';
  const names = new Set([...inherited, ...flaggedNames(ctx, schema, flag)]);
  const out: Json = {};
  for (const [key, value] of Object.entries(schema)) {
    if (ANNOTATIONS.has(key) || key.startsWith('x-')) continue;
    // Draft 4's id keyword is not an OpenAPI 3.0 keyword: two schemas with the same
    // `id` would otherwise clash ("Duplicate schema URI") when indexing.
    if (ctx.v30 && key === 'id' && typeof value === 'string') continue;
    if (key === '$ref' && typeof value === 'string' && (value === '#' || value.startsWith('#/'))) {
      // One spelling for every local reference (raw `{`, RFC 6901 `%7B`, `a%b`, `a%25b`):
      // the one schemas are indexed under, at any depth.
      out[key] = `#${validatorPointer(pointerSteps(value))}`;
      continue;
    }
    if (SCHEMA_MAP.has(key) && isObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copySchema(ctx, v)]));
    } else if (key === 'allOf' && Array.isArray(value)) {
      out[key] = value.map((v) => copySchema(ctx, v, names));
    } else if (SCHEMA_ARRAY.has(key) && Array.isArray(value)) {
      out[key] = value.map((v) => copySchema(ctx, v));
    } else if (key === 'items' && Array.isArray(value)) {
      out[key] = value.map((v) => copySchema(ctx, v));
    } else if (SCHEMA_ONE.has(key)) {
      out[key] = copySchema(ctx, value);
    } else if (key === 'dependencies' && isObject(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, Array.isArray(v) ? [...v] : copySchema(ctx, v)]),
      );
    } else {
      out[key] = structuredClone(value);
    }
  }
  // readOnly properties are not required in requests, writeOnly ones not in responses.
  if (Array.isArray(out['required']) && names.size > 0) {
    out['required'] = (out['required'] as unknown[]).filter(
      (name) => typeof name !== 'string' || !names.has(name),
    );
  }
  if (ctx.v30 && 'nullable' in out) {
    const nullable = out['nullable'] === true;
    delete out['nullable'];
    if (nullable) {
      const type = out['type'];
      if (typeof type === 'string') {
        out['type'] = [type, 'null'];
        if (Array.isArray(out['enum']) && !out['enum'].includes(null)) {
          out['enum'] = [...(out['enum'] as unknown[]), null];
        }
      } else if (type === undefined) {
        // `nullable` next to `allOf`, `oneOf` or a `$ref` (no `type` to extend).
        const wrapper = { anyOf: [{ type: 'null' }, out] };
        ctx.synthetic.add(wrapper);
        return wrapper;
      }
    }
  }
  return out;
}

function copyMedia(ctx: CopyContext, content: unknown): Json | undefined {
  if (!isObject(content)) return undefined;
  const out: Json = {};
  for (const [type, media] of Object.entries(content)) {
    out[type] =
      isObject(media) && 'schema' in media ? { schema: copySchema(ctx, media['schema']) } : {};
  }
  return out;
}

/** A parameter, header, request body or response: `schema`, `content`, `headers`, or a `$ref`. */
function copyHolder(ctx: CopyContext, holder: unknown): Json {
  if (!isObject(holder)) return {};
  if (typeof holder['$ref'] === 'string') return { $ref: holder['$ref'] };
  const out: Json = {};
  if ('schema' in holder) out['schema'] = copySchema(ctx, holder['schema']);
  const content = copyMedia(ctx, holder['content']);
  if (content !== undefined) out['content'] = content;
  if (isObject(holder['headers'])) {
    out['headers'] = Object.fromEntries(
      Object.entries(holder['headers']).map(([k, v]) => [k, copyHolder(ctx, v)]),
    );
  }
  return out;
}

function copyParameters(ctx: CopyContext, params: unknown): Json | undefined {
  if (!Array.isArray(params)) return undefined;
  return Object.fromEntries(params.map((p, i) => [String(i), copyHolder(ctx, p)]));
}

function copyMap(ctx: CopyContext, map: unknown): Json {
  if (!isObject(map)) return {};
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, copyHolder(ctx, v)]));
}

function copyOperation(ctx: CopyContext, op: unknown): Json {
  if (!isObject(op)) return {};
  const out: Json = {};
  const params = copyParameters(ctx, op['parameters']);
  if (params !== undefined) out['parameters'] = params;
  if (op['requestBody'] !== undefined) out['requestBody'] = copyHolder(ctx, op['requestBody']);
  out['responses'] = copyMap(ctx, op['responses']);
  return out;
}

function copyPathItem(ctx: CopyContext, item: unknown): Json {
  if (!isObject(item)) return {};
  const out: Json = {};
  if (typeof item['$ref'] === 'string') out['$ref'] = item['$ref'];
  const params = copyParameters(ctx, item['parameters']);
  if (params !== undefined) out['parameters'] = params;
  for (const m of METHODS) {
    if (item[m] !== undefined) out[m] = copyOperation(ctx, item[m]);
  }
  return out;
}

function schemaDocument(ctx: CopyContext): Json {
  const { doc } = ctx;
  const paths = isObject(doc['paths']) ? doc['paths'] : {};
  const components = isObject(doc['components']) ? doc['components'] : {};
  const schemas = isObject(components['schemas']) ? components['schemas'] : {};
  const pathItems = isObject(components['pathItems']) ? components['pathItems'] : {};
  return {
    paths: Object.fromEntries(Object.entries(paths).map(([k, v]) => [k, copyPathItem(ctx, v)])),
    components: {
      schemas: Object.fromEntries(Object.entries(schemas).map(([k, v]) => [k, copySchema(ctx, v)])),
      parameters: copyMap(ctx, components['parameters']),
      headers: copyMap(ctx, components['headers']),
      requestBodies: copyMap(ctx, components['requestBodies']),
      responses: copyMap(ctx, components['responses']),
      pathItems: Object.fromEntries(
        Object.entries(pathItems).map(([k, v]) => [k, copyPathItem(ctx, v)]),
      ),
    },
  };
}

/**
 * Where the schemas are in the schema-only copy: `components.schemas.*`, and
 * the `schema` of every parameter, header and media type.
 */
function schemaPositions(root: Json): string[][] {
  const out: string[][] = [];
  // Objects, and arrays (`parameters` in the original document) by index.
  const entries = (node: unknown): [string, unknown][] =>
    Array.isArray(node)
      ? node.map((v, i): [string, unknown] => [String(i), v])
      : isObject(node)
        ? Object.entries(node)
        : [];
  const holder = (node: unknown, steps: string[]): void => {
    if (!isObject(node)) return;
    if ('schema' in node) out.push([...steps, 'schema']);
    for (const [type, media] of entries(node['content'])) {
      if (isObject(media) && 'schema' in media) out.push([...steps, 'content', type, 'schema']);
    }
    for (const [name, h] of entries(node['headers'])) holder(h, [...steps, 'headers', name]);
  };
  const operation = (node: unknown, steps: string[]): void => {
    if (!isObject(node)) return;
    for (const [i, p] of entries(node['parameters'])) holder(p, [...steps, 'parameters', i]);
    if (node['requestBody'] !== undefined) holder(node['requestBody'], [...steps, 'requestBody']);
    for (const [code, r] of entries(node['responses'])) holder(r, [...steps, 'responses', code]);
  };
  const pathItem = (node: unknown, steps: string[]): void => {
    if (!isObject(node)) return;
    for (const [i, p] of entries(node['parameters'])) holder(p, [...steps, 'parameters', i]);
    for (const m of METHODS) operation(node[m], [...steps, m]);
  };
  for (const [path, item] of entries(root['paths'])) pathItem(item, ['paths', path]);
  const components = isObject(root['components']) ? root['components'] : {};
  for (const [name] of entries(components['schemas'])) out.push(['components', 'schemas', name]);
  for (const kind of ['parameters', 'headers', 'requestBodies', 'responses']) {
    for (const [name, h] of entries(components[kind])) holder(h, ['components', kind, name]);
  }
  for (const [name, item] of entries(components['pathItems'])) {
    pathItem(item, ['components', 'pathItems', name]);
  }
  return out;
}

function describeValue(value: unknown): string {
  if (Array.isArray(value)) return 'an array';
  if (value === undefined) return 'undefined';
  return JSON.stringify(value);
}

/**
 * Fails loading when a schema, or a subschema under a schema keyword, is
 * neither an object nor a boolean (`schema: null`, `properties: { a: 'string' }`),
 * with its location, instead of a validator error at the first validation.
 */
function checkSchema(schema: unknown, steps: readonly string[]): void {
  if (typeof schema === 'boolean') return;
  if (!isObject(schema)) {
    throw invalid(
      `The OpenAPI spec's schema at #${toPointer(steps)} is not a schema: it is ${describeValue(schema)}. ` +
        'A schema is an object (or, in 3.1, true or false).',
    );
  }
  for (const [key, value] of Object.entries(schema)) {
    if (SCHEMA_MAP.has(key) && isObject(value)) {
      for (const [name, sub] of Object.entries(value)) checkSchema(sub, [...steps, key, name]);
    } else if ((SCHEMA_ARRAY.has(key) || key === 'items') && Array.isArray(value)) {
      value.forEach((sub, i) => checkSchema(sub, [...steps, key, String(i)]));
    } else if (SCHEMA_ONE.has(key)) {
      checkSchema(value, [...steps, key]);
    }
  }
}

/** The validator's form of a pointer: each step escaped, then percent-encoded. */
function validatorPointer(steps: readonly string[]): string {
  return steps.map((s) => `/${encodeURI(escapeStep(s))}`).join('');
}

/** Keys that hold data (not schemas or OpenAPI objects) where they are fixed fields. */
const DATA_KEYS = new Set(['example', 'examples', 'default', 'const', 'enum']);
/** Keys whose value maps user-chosen names to objects: a child named `default` is not data. */
const NAME_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'paths',
  'schemas',
  'responses',
  'parameters',
  'headers',
  'requestBodies',
  'securitySchemes',
  'links',
  'callbacks',
  'pathItems',
  'content',
  'webhooks',
]);

/** Finds every `$ref` to another document, so loading fails early with a clear message. */
function findExternalRef(
  node: unknown,
  steps: string[],
  nameMap = false,
): { ref: string; at: string } | undefined {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const found = findExternalRef(node[i], [...steps, String(i)]);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isObject(node)) return undefined;
  for (const [key, value] of Object.entries(node)) {
    // In a name map (`properties`, `responses`, …) every key is a name, even `default`.
    if (!nameMap && (DATA_KEYS.has(key) || key.startsWith('x-'))) continue;
    if (!nameMap && key === '$ref' && typeof value === 'string' && !value.startsWith('#')) {
      return { ref: value, at: `#${toPointer(steps)}` };
    }
    const found = findExternalRef(value, [...steps, key], !nameMap && NAME_MAPS.has(key));
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Whether a 3.1 document uses `$id`, which makes `$ref`s like `order.json` local. */
function usesSchemaIds(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(usesSchemaIds);
  if (!isObject(node)) return false;
  return Object.entries(node).some(
    ([key, value]) => (key === '$id' && typeof value === 'string') || usesSchemaIds(value),
  );
}

// ---------------------------------------------------------------------------
// Values: parameters, headers and bodies.
// ---------------------------------------------------------------------------

const COMPOSITION = ['allOf', 'anyOf', 'oneOf'] as const;

/**
 * The `type`s a schema allows, following local `$ref`s and `allOf`/`anyOf`/
 * `oneOf` branches (for turning parameter strings into values), in order.
 */
function typesOf(doc: Json, schema: unknown, seen = new Set<object>()): readonly string[] {
  const node = follow(doc, schema);
  if (node === undefined || seen.has(node)) return [];
  seen.add(node);
  const type = node['type'];
  if (typeof type === 'string') return node['nullable'] === true ? [type, 'null'] : [type];
  if (Array.isArray(type)) return type.filter((t): t is string => typeof t === 'string');
  const out: string[] = [];
  for (const key of COMPOSITION) {
    const branches = node[key];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      for (const t of typesOf(doc, branch, seen)) if (!out.includes(t)) out.push(t);
    }
  }
  return out;
}

/** The `items` schema of an array schema, through `$ref`s and composition. */
function itemsOf(doc: Json, schema: unknown, seen = new Set<object>()): unknown {
  const node = follow(doc, schema);
  if (node === undefined || seen.has(node)) return undefined;
  seen.add(node);
  if (node['items'] !== undefined) return node['items'];
  for (const key of COMPOSITION) {
    const branches = node[key];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      const items = itemsOf(doc, branch, seen);
      if (items !== undefined) return items;
    }
  }
  return undefined;
}

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** A parameter string as the value its schema expects: `"5"` → `5` for an integer. */
function primitive(value: string, types: readonly string[]): unknown {
  for (const type of types) {
    if ((type === 'integer' || type === 'number') && NUMBER.test(value)) return Number(value);
    if (type === 'boolean' && (value === 'true' || value === 'false')) return value === 'true';
    if (type === 'null' && value === '') return null;
    if (type === 'string') return value;
  }
  return value;
}

/** What a request or response looks like to the validator. */
interface Message {
  readonly method: string;
  readonly url: URL;
  header(name: string): string | undefined;
  /** `undefined`: no body. */
  readonly body: { readonly json: unknown } | { readonly bytes: Buffer } | undefined;
  /** Why the body cannot be read (discarded, streamed). */
  readonly bodyUnavailable?: string;
  readonly status?: number;
}

function headerReader(headers: OpenApiHeaders | undefined): (name: string) => string | undefined {
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === undefined) continue;
    const text = typeof value === 'string' ? value : value.join(', ');
    const lower = key.toLowerCase();
    const prev = map.get(lower);
    map.set(lower, prev === undefined ? text : `${prev}, ${text}`);
  }
  return (name) => map.get(name.toLowerCase());
}

function toUrl(url: string | URL): URL {
  return new URL(url, 'http://localhost');
}

function fromPlain(input: OpenApiRequest, status: number | undefined): Message {
  const header = headerReader(input.headers);
  let body: Message['body'];
  if (input.json !== undefined) body = { json: input.json };
  else if (input.body !== undefined && input.body.length > 0) {
    body = {
      bytes:
        typeof input.body === 'string' ? Buffer.from(input.body, 'utf8') : Buffer.from(input.body),
    };
  }
  return {
    method: input.method,
    url: toUrl(input.url),
    header:
      input.json !== undefined
        ? (name) =>
            header(name) ?? (name.toLowerCase() === 'content-type' ? 'application/json' : undefined)
        : header,
    body,
    ...(status === undefined ? {} : { status }),
  };
}

function isHttpResponse(value: unknown): value is HttpResponse {
  if (value instanceof HttpResponse) return true;
  return (
    isObject(value) &&
    typeof value['status'] === 'number' &&
    typeof value['header'] === 'function' &&
    Buffer.isBuffer(value['body'])
  );
}

function fromResponse(res: HttpResponse, options: ValidateResponseOptions): Message {
  return {
    method: options.method ?? res.request.method,
    url: toUrl(options.url ?? res.url),
    header: (name) => res.header(name),
    body: res.body.length > 0 ? { bytes: res.body } : undefined,
    ...(res.bodyDiscarded
      ? { bodyUnavailable: "the body was discarded (responseBody: 'discard')" }
      : {}),
    status: res.status,
  };
}

function cookieValues(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!out.has(name)) out.set(name, part.slice(eq + 1).trim());
  }
  return out;
}

function mediaType(header: string | undefined): string | undefined {
  const type = header?.split(';')[0]?.trim().toLowerCase();
  return type === undefined || type === '' ? undefined : type;
}

function isJsonMedia(type: string): boolean {
  return /^[^/]+\/(?:[^/]+\+)?json$/.test(type);
}

/** The `content` entry for a media type: exact, then `type/*`, then `*\/*`. */
function pickMedia(content: Json, type: string): string | undefined {
  const keys = Object.keys(content);
  const plain = (k: string): string => mediaType(k) ?? k;
  return (
    keys.find((k) => plain(k) === type) ??
    keys.find((k) => plain(k) === `${type.split('/')[0]}/*`) ??
    keys.find((k) => plain(k) === '*/*')
  );
}

// ---------------------------------------------------------------------------
// Path matching.
// ---------------------------------------------------------------------------

interface PathTemplate {
  readonly path: string;
  readonly regex: RegExp;
  readonly names: readonly string[];
  readonly literal: number;
}

function compileTemplate(path: string): PathTemplate {
  const names: string[] = [];
  let source = '';
  let last = 0;
  for (const m of path.matchAll(/\{([^}/]+)\}/g)) {
    source += escapeRegExp(path.slice(last, m.index));
    source += '([^/]+)';
    names.push(m[1] ?? '');
    last = m.index + m[0].length;
  }
  source += escapeRegExp(path.slice(last));
  return {
    path,
    regex: new RegExp(`^${source}$`),
    names,
    literal: path.replace(/\{[^}/]+\}/g, '').length,
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function basePathsOf(doc: Json, option: string | undefined): string[] {
  const trim = (p: string): string => p.replace(/\/+$/, '');
  if (option !== undefined) return [trim(option.startsWith('/') ? option : `/${option}`), ''];
  const out = new Set<string>();
  const servers = Array.isArray(doc['servers']) ? doc['servers'] : [];
  for (const server of servers) {
    if (!isObject(server) || typeof server['url'] !== 'string') continue;
    const variables = isObject(server['variables']) ? server['variables'] : {};
    const url = server['url'].replace(/\{([^}]+)\}/g, (_, name: string) => {
      const v = variables[name];
      return isObject(v) && typeof v['default'] === 'string' ? v['default'] : '';
    });
    try {
      out.add(trim(new URL(url, 'http://localhost').pathname));
    } catch {
      // A server URL that is not a URL even after substitution: ignore it.
    }
  }
  out.add('');
  return [...out].sort((a, b) => b.length - a.length);
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------------------
// The spec.
// ---------------------------------------------------------------------------

interface SchemaIndex {
  readonly root: Json;
  readonly lookup: Record<string, unknown>;
  readonly synthetic: WeakSet<object>;
}

interface Found {
  readonly operation: OpenApiOperation;
  readonly op: Located;
  readonly pathItem: Located;
}

type Lookup = { found: Found } | { error: string };

/**
 * An OpenAPI 3.0 or 3.1 document ready for validation, from
 * {@link loadOpenApi} (API-4). It finds the operation for a method and URL,
 * and validates responses (status, headers, body) and requests (path, query,
 * header and cookie parameters, body) against it. Compiled schemas are cached,
 * so load a spec once per file and reuse it.
 *
 * Supported: local `$ref`s (`#/components/...`, written raw or
 * percent-encoded as RFC 6901 allows) in schemas and in parameters, request
 * bodies, responses, headers and path items; OpenAPI 3.0
 * schemas (validated as JSON Schema draft 4, with `nullable` turned into a
 * `null` type) and 3.1 schemas (2020-12, or the draft `jsonSchemaDialect`
 * names); `readOnly` properties are not required in requests nor `writeOnly`
 * ones in responses, also when the `required` list and the flagged property
 * are in different `allOf` branches of one schema (not when a `$ref`'d
 * schema's own `required` names a property flagged in a sibling); parameter
 * types read through `$ref`, `allOf`, `anyOf` and `oneOf`. Not supported:
 * `$ref`s to other files or URLs (bundle the spec first), the formats only
 * OpenAPI defines (`int32`, `int64`, `float`, `double`, `byte`, `binary`,
 * `password` are not checked), object-valued parameters with a `schema`
 * (exploded objects; use `content` instead) and the `label`, `matrix` and
 * `deepObject` styles (such parameters are not validated), operation- and
 * path-level `servers`, and schema validation of bodies that are not JSON
 * (their content type is checked).
 *
 * @example
 * ```ts
 * import { expect, loadOpenApi } from '@prismtest/api';
 *
 * const spec = loadOpenApi('./openapi.json');
 * await expect(api.get('/orders/42')).toMatchOpenApi(spec);
 * const result = spec.validateResponse(await api.get('/orders/42'));
 * result.valid; // true
 * ```
 */
export class OpenApiSpec {
  /** The `openapi` version string, for example `3.1.0`. */
  readonly version: string;
  /** The document as given or read. Treat it as read-only. */
  readonly document: OpenApiDocument;
  readonly #doc: Json;
  readonly #v30: boolean;
  readonly #draft: SchemaDraft;
  readonly #templates: readonly PathTemplate[];
  readonly #basePaths: readonly string[];
  readonly #index = new Map<Direction, SchemaIndex>();

  /** @internal Use {@link loadOpenApi}. */
  constructor(document: OpenApiDocument, options: OpenApiOptions = {}) {
    if (!isObject(document)) {
      throw invalid('An OpenAPI spec must be an object (the parsed JSON document).');
    }
    const version = document['openapi'];
    if (typeof version !== 'string' || !/^3\.[01]\./.test(`${version}.`)) {
      const swagger = typeof document['swagger'] === 'string';
      throw invalid(
        swagger
          ? 'This is a Swagger 2.0 document. Only OpenAPI 3.0 and 3.1 are supported: convert it first (for example with swagger2openapi).'
          : `Only OpenAPI 3.0 and 3.1 documents are supported, but "openapi" is ${JSON.stringify(version)}.`,
      );
    }
    if (document['paths'] !== undefined && !isObject(document['paths'])) {
      throw invalid('The OpenAPI spec\'s "paths" must be an object.');
    }
    this.version = version;
    this.document = document;
    this.#doc = document;
    this.#v30 = version.startsWith('3.0');
    this.#draft = this.#v30 ? '4' : dialectDraft(document['jsonSchemaDialect']);
    if (this.#v30 || !usesSchemaIds(document)) {
      const external = findExternalRef(document, []);
      if (external !== undefined) {
        throw invalid(
          `The OpenAPI spec refers to another document (${JSON.stringify(external.ref)} at ${external.at}). ` +
            'Only references inside the spec (#/components/…) are supported; bundle the spec into one file first.',
        );
      }
    }
    for (const steps of schemaPositions(document)) checkSchema(at(document, steps), steps);
    const paths = isObject(document['paths']) ? document['paths'] : {};
    this.#templates = Object.keys(paths)
      .filter((p) => p.startsWith('/'))
      .map(compileTemplate)
      .sort((a, b) => a.names.length - b.names.length || b.literal - a.literal);
    this.#basePaths = basePathsOf(document, options.basePath);
  }

  /**
   * The operation for `method` and `url`, or `undefined` when the spec has
   * none. Concrete paths win over templated ones (`/orders/new` over
   * `/orders/{id}`).
   *
   * @example
   * ```ts
   * spec.findOperation('GET', 'http://localhost:3000/orders/42');
   * // { method: 'GET', path: '/orders/{id}', operationId: 'getOrder', pathParams: { id: '42' } }
   * ```
   */
  findOperation(method: string, url: string | URL): OpenApiOperation | undefined {
    const found = this.#find(method, toUrl(url));
    return 'found' in found ? found.found.operation : undefined;
  }

  /**
   * Validates a response: the status is documented (`200`, then `2XX`, then
   * `default`), required headers are there and match their schemas, the
   * content type is documented, and a JSON body matches its schema. The
   * operation is looked up by the request's method and the final URL.
   *
   * @param res - An `HttpResponse`, or a plain {@link OpenApiResponse}.
   * @param options - Method or URL to look the operation up with instead.
   * @returns `valid`, the matched operation and every error.
   * @throws PrismError `invalid-request` when the spec cannot be used (a `$ref` to nothing).
   *
   * @example
   * ```ts
   * const result = spec.validateResponse(await api.get('/orders/42'));
   * result.errors; // [{ source: 'response', in: 'body', pointer: '/qty', message: '0 is less than 1.', ... }]
   * ```
   */
  validateResponse(
    res: HttpResponse | OpenApiResponse,
    options: ValidateResponseOptions = {},
  ): OpenApiResult {
    const message = isHttpResponse(res)
      ? fromResponse(res, options)
      : fromPlain(
          { ...res, method: options.method ?? res.method, url: options.url ?? res.url },
          res.status,
        );
    return this.#check('response', message);
  }

  /**
   * Validates a request: required path, query, header and cookie parameters
   * are there and match their schemas (strings are read as the schema's type:
   * `?limit=5` is the integer 5; arrays as repeated `?id=1&id=2` or, with
   * `explode: false` and for headers and paths, `1,2`), and the body matches
   * the documented request body.
   *
   * @param req - The request.
   * @returns `valid`, the matched operation and every error.
   *
   * @example
   * ```ts
   * spec.validateRequest({ method: 'POST', url: '/orders', json: { sku: 'TSHIRT-M', qty: 0 } }).errors;
   * // [{ source: 'request', in: 'body', pointer: '/qty', keyword: 'minimum', ... }]
   * ```
   */
  validateRequest(req: OpenApiRequest): OpenApiResult {
    return this.#check('request', fromPlain(req, undefined));
  }

  /** @internal Validates the request an `HttpResponse` was the answer to, as sent. */
  validateSentRequest(res: HttpResponse): OpenApiResult {
    const raw = rawRequestOf(res);
    if (raw === undefined) {
      return {
        valid: false,
        operation: undefined,
        errors: [
          specError(
            'request',
            'operation',
            'operation',
            'The request is not available (the response comes from another copy of @prismtest/api).',
          ),
        ],
      };
    }
    const body = raw.body;
    const header = headerReader(raw.headers);
    return this.#check('request', {
      method: raw.method,
      url: raw.url,
      header,
      body: Buffer.isBuffer(body) && body.length > 0 ? { bytes: body } : undefined,
      ...(body !== undefined && !Buffer.isBuffer(body)
        ? { bodyUnavailable: 'the body was streamed, so it is not kept' }
        : {}),
    });
  }

  #find(method: string, url: URL): Lookup {
    const lower = method.toLowerCase();
    const pathname = url.pathname;
    const what = `${method.toUpperCase()} ${pathname}`;
    for (const base of this.#basePaths) {
      if (base !== '' && pathname !== base && !pathname.startsWith(`${base}/`)) continue;
      const rest = pathname.slice(base.length) || '/';
      for (const t of this.#templates) {
        const m = t.regex.exec(rest);
        if (m === null) continue;
        const pathSteps = ['paths', t.path];
        const pathItem = resolveObject(this.#doc, at(this.#doc, pathSteps), pathSteps);
        if (pathItem === undefined) continue;
        const op = pathItem.node[lower];
        if (!isObject(op)) {
          // The most specific path decides (concrete before templated), as in
          // OpenAPI's path matching: no falling through to `/o/{id}` for `/o/new`.
          const methods = METHODS.filter((x) => isObject(pathItem.node[x])).map((x) =>
            x.toUpperCase(),
          );
          return {
            error: `The spec has no ${method.toUpperCase()} operation for ${t.path} (it has ${methods.join(', ') || 'none'}), so ${what} cannot be checked.`,
          };
        }
        const pathParams: Record<string, string> = {};
        t.names.forEach((name, i) => {
          pathParams[name] = safeDecode(m[i + 1] ?? '');
        });
        const operationId = op['operationId'];
        return {
          found: {
            operation: {
              method: method.toUpperCase(),
              path: t.path,
              operationId: typeof operationId === 'string' ? operationId : undefined,
              pathParams,
            },
            op: { node: op, steps: [...pathItem.steps, lower] },
            pathItem,
          },
        };
      }
    }
    const bases = this.#basePaths.filter((b) => b !== '');
    return {
      error:
        `No path in the spec matches ${what}` +
        (bases.length === 0 ? '' : ` (tried with base path ${bases.join(', ')} and without)`) +
        '. Check the URL, or set the basePath option of loadOpenApi().',
    };
  }

  #schemaIndex(direction: Direction): SchemaIndex {
    let index = this.#index.get(direction);
    if (index === undefined) {
      const synthetic = new WeakSet<object>();
      const root = schemaDocument({ doc: this.#doc, v30: this.#v30, direction, synthetic });
      const lookup = Object.create(null) as Record<string, Schema>;
      const base = new URL(BASE_URI);
      try {
        // Each schema on its own, at its pointer, so `$ref`s to it resolve (see the
        // comment above `SCHEMA_MAP`); the containers around them are never indexed.
        for (const steps of schemaPositions(root)) {
          const schema = at(root, steps);
          if (typeof schema === 'boolean' || isObject(schema)) {
            // Keyed like the validator keys nested schemas (escaped, then `encodeURI`),
            // which is also how every local `$ref` is spelled in the copy (`copySchema`).
            dereference(schema as Schema, lookup, base, validatorPointer(steps));
          }
        }
      } catch (error) {
        throw invalid(
          `The OpenAPI spec's schemas could not be indexed: ${(error as Error).message.split('\n')[0]}`,
          error,
        );
      }
      index = { root, lookup, synthetic };
      this.#index.set(direction, index);
    }
    return index;
  }

  /** Validates `value` against the schema at `steps` (document steps, as in the original). */
  #validateValue(
    direction: Direction,
    value: unknown,
    steps: readonly string[],
    where: { in: OpenApiErrorLocation; name: string | undefined },
  ): OpenApiError[] {
    const index = this.#schemaIndex(direction);
    const schema = at(index.root, steps);
    if (schema === undefined) return [];
    const location = `#${validatorPointer(steps)}`;
    let units: OutputUnit[];
    try {
      const result = validate(
        value,
        schema as Schema,
        this.#draft,
        index.lookup as Record<string, Schema>,
        false,
        null,
        '#',
        location,
      );
      if (result.valid) return [];
      units = result.errors as OutputUnit[];
    } catch (error) {
      const first = (error instanceof Error ? error.message : String(error)).split('\n')[0];
      throw invalid(
        `The OpenAPI spec's schema at #${toPointer(steps)} could not be used: ${first}`,
        error,
      );
    }
    const mapped: OutputUnit[] = [];
    for (const u of units) {
      if (u.keyword === 'false') {
        mapped.push(u);
        continue;
      }
      const schemaPath = specLocation(index, u.keywordLocation, u.keyword);
      if (schemaPath !== undefined) mapped.push({ ...u, keywordLocation: schemaPath });
    }
    return leafErrors(mapped).map((e) => {
      const instance = pointerSteps(e.instance);
      return {
        source: direction,
        in: where.in,
        name: where.name,
        pointer: toPointer(instance),
        path: formatJsonPath(
          instance.map((s): JsonPathSegment => (/^(0|[1-9]\d*)$/.test(s) ? Number(s) : s)),
        ),
        keyword: e.keyword,
        schemaPath: e.schemaPath.startsWith('#') ? e.schemaPath : `#${e.schemaPath}`,
        message: e.message,
      };
    });
  }

  #check(direction: Direction, msg: Message): OpenApiResult {
    const lookup = this.#find(msg.method, msg.url);
    if ('error' in lookup) {
      return {
        valid: false,
        operation: undefined,
        errors: [specError(direction, 'operation', 'operation', lookup.error)],
      };
    }
    const { found } = lookup;
    const errors =
      direction === 'response' ? this.#checkResponse(found, msg) : this.#checkRequest(found, msg);
    return { valid: errors.length === 0, operation: found.operation, errors };
  }

  #checkResponse(found: Found, msg: Message): OpenApiError[] {
    const status = msg.status ?? 0;
    const { op } = found;
    const responsesSteps = [...op.steps, 'responses'];
    const responses = isObject(op.node['responses']) ? op.node['responses'] : {};
    const keys = Object.keys(responses);
    const key =
      keys.find((k) => k === String(status)) ??
      keys.find((k) => k.toUpperCase() === `${Math.floor(status / 100)}XX`) ??
      keys.find((k) => k === 'default');
    const label = `${found.operation.method} ${found.operation.path}`;
    if (key === undefined) {
      return [
        {
          ...specError(
            'response',
            'status',
            'responses',
            `Status ${status} is not documented for ${label} (documented: ${keys.join(', ') || 'none'}).`,
          ),
          schemaPath: `#${toPointer(responsesSteps)}`,
        },
      ];
    }
    const response = resolveObject(this.#doc, responses[key], [...responsesSteps, key]);
    if (response === undefined) return [];
    const errors: OpenApiError[] = [];
    const headers = isObject(response.node['headers']) ? response.node['headers'] : {};
    for (const [name, raw] of Object.entries(headers)) {
      if (name.toLowerCase() === 'content-type') continue; // ignored by the spec
      const h = resolveObject(this.#doc, raw, [...response.steps, 'headers', name]);
      if (h === undefined) continue;
      errors.push(
        ...this.#checkParameter(
          'response',
          h,
          { name, in: 'header', style: 'simple' },
          msg.header(name),
        ),
      );
    }
    errors.push(...this.#checkBody('response', response, msg, label, false));
    return errors;
  }

  #checkRequest(found: Found, msg: Message): OpenApiError[] {
    const errors: OpenApiError[] = [];
    // Operation parameters override path-item parameters with the same name and location.
    const params = new Map<string, Located>();
    for (const owner of [found.pathItem, found.op]) {
      const list = owner.node['parameters'];
      if (!Array.isArray(list)) continue;
      list.forEach((p, i) => {
        const located = resolveObject(this.#doc, p, [...owner.steps, 'parameters', String(i)]);
        if (located === undefined) return;
        const { name, in: where } = located.node;
        if (typeof name !== 'string' || typeof where !== 'string') return;
        params.set(`${where}\0${name}`, located);
      });
    }
    const query = msg.url.searchParams;
    const cookies = cookieValues(msg.header('cookie'));
    for (const param of params.values()) {
      const name = param.node['name'] as string;
      const where = param.node['in'] as string;
      let raw: string | readonly string[] | undefined;
      switch (where) {
        case 'path':
          raw = found.operation.pathParams[name];
          break;
        case 'query':
          raw = query.has(name) ? query.getAll(name) : undefined;
          break;
        case 'header':
          // Accept, Content-Type and Authorization are described elsewhere (OpenAPI 3.x §4.8.12).
          if (['accept', 'content-type', 'authorization'].includes(name.toLowerCase())) continue;
          raw = msg.header(name);
          break;
        case 'cookie':
          raw = cookies.get(name);
          break;
        default:
          continue;
      }
      errors.push(
        ...this.#checkParameter(
          'request',
          param,
          {
            name,
            in: where as OpenApiErrorLocation,
            style:
              typeof param.node['style'] === 'string'
                ? param.node['style']
                : where === 'query' || where === 'cookie'
                  ? 'form'
                  : 'simple',
          },
          raw,
        ),
      );
    }
    const label = `${found.operation.method} ${found.operation.path}`;
    const bodyDef = found.op.node['requestBody'];
    if (bodyDef === undefined) {
      if (msg.body !== undefined) {
        errors.push(
          specError(
            'request',
            'body',
            'requestBody',
            `${label} documents no request body, but the request has one.`,
          ),
        );
      }
      return errors;
    }
    const body = resolveObject(this.#doc, bodyDef, [...found.op.steps, 'requestBody']);
    if (body === undefined) return errors;
    errors.push(...this.#checkBody('request', body, msg, label, body.node['required'] === true));
    return errors;
  }

  /** A parameter or a response header: present when required, value matches. */
  #checkParameter(
    direction: Direction,
    param: Located,
    where: { name: string; in: OpenApiErrorLocation; style: string },
    raw: string | readonly string[] | undefined,
  ): OpenApiError[] {
    const { node } = param;
    const required = node['required'] === true || where.in === 'path';
    const kind =
      where.in === 'header'
        ? direction === 'response'
          ? 'response header'
          : 'header'
        : `${where.in} parameter`;
    if (raw === undefined) {
      if (!required) return [];
      return [
        {
          ...specError(
            direction,
            where.in,
            'required',
            `Required ${kind} "${where.name}" is missing.`,
          ),
          name: where.name,
          schemaPath: `#${toPointer([...param.steps, 'required'])}`,
        },
      ];
    }
    const values = typeof raw === 'string' ? [raw] : raw;
    const first = values[0] ?? '';
    const at_ = { in: where.in, name: where.name };
    // A parameter described with `content` holds one media type, usually JSON.
    if (isObject(node['content'])) {
      const [type] = Object.keys(node['content']);
      if (type === undefined || !isJsonMedia(mediaType(type) ?? '')) return [];
      let value: unknown;
      try {
        value = JSON.parse(first);
      } catch {
        return [
          {
            ...specError(
              direction,
              where.in,
              'content',
              `The ${kind} "${where.name}" is not JSON (${type}).`,
            ),
            name: where.name,
          },
        ];
      }
      return this.#validateValue(
        direction,
        value,
        [...param.steps, 'content', type, 'schema'],
        at_,
      );
    }
    if (!('schema' in node)) return [];
    // label and matrix (path) and deepObject (query) styles are not parsed (see TSDoc).
    if (!['simple', 'form', 'spaceDelimited', 'pipeDelimited'].includes(where.style)) return [];
    const types = typesOf(this.#doc, node['schema']);
    if (types.includes('object') && !types.includes('array')) return []; // not supported (see TSDoc)
    let value: unknown;
    if (types.includes('array')) {
      const explode =
        typeof node['explode'] === 'boolean' ? node['explode'] : where.style === 'form';
      const separator =
        where.style === 'spaceDelimited' ? ' ' : where.style === 'pipeDelimited' ? '|' : ',';
      const items =
        explode && where.in === 'query'
          ? [...values]
          : first === ''
            ? []
            : first.split(where.in === 'header' ? /\s*,\s*/ : separator);
      const itemTypes = typesOf(this.#doc, itemsOf(this.#doc, node['schema']));
      value = items.map((item) => primitive(item, itemTypes));
    } else {
      value = primitive(first, types);
    }
    return this.#validateValue(direction, value, [...param.steps, 'schema'], at_);
  }

  #checkBody(
    direction: Direction,
    holder: Located,
    msg: Message,
    label: string,
    required: boolean,
  ): OpenApiError[] {
    const content = isObject(holder.node['content']) ? holder.node['content'] : undefined;
    const what = direction === 'request' ? 'request body' : 'response body';
    if (msg.bodyUnavailable !== undefined) {
      // Nothing to read; a missing body cannot be told from a discarded one.
      return direction === 'response' && content !== undefined
        ? [
            specError(
              direction,
              'body',
              'content',
              `The ${what} cannot be validated: ${msg.bodyUnavailable}.`,
            ),
          ]
        : [];
    }
    if (msg.body === undefined) {
      if (required) {
        return [
          {
            ...specError(
              direction,
              'body',
              'required',
              `${label} requires a request body, but the request has none.`,
            ),
            schemaPath: `#${toPointer([...holder.steps, 'required'])}`,
          },
        ];
      }
      return [];
    }
    if (content === undefined || Object.keys(content).length === 0) {
      if (direction === 'request') return [];
      if (msg.method.toUpperCase() === 'HEAD') return [];
      return [
        {
          ...specError(
            direction,
            'body',
            'content',
            `The spec documents no body for this response, but it has one.`,
          ),
          schemaPath: `#${toPointer(holder.steps)}`,
        },
      ];
    }
    const type = mediaType(msg.header('content-type'));
    const documented = Object.keys(content).join(', ');
    if (type === undefined) {
      return [
        {
          ...specError(
            direction,
            'content-type',
            'content',
            `The ${what} has no content-type header (documented: ${documented}).`,
          ),
          schemaPath: `#${toPointer([...holder.steps, 'content'])}`,
        },
      ];
    }
    const key = pickMedia(content, type);
    if (key === undefined) {
      return [
        {
          ...specError(
            direction,
            'content-type',
            'content',
            `Content type ${type} is not documented for this ${direction === 'request' ? 'request' : 'response'} (documented: ${documented}).`,
          ),
          schemaPath: `#${toPointer([...holder.steps, 'content'])}`,
        },
      ];
    }
    const media = content[key];
    if (!isObject(media) || !('schema' in media) || !isJsonMedia(type)) return [];
    let value: unknown;
    if ('json' in msg.body) value = msg.body.json;
    else {
      try {
        value = JSON.parse(msg.body.bytes.toString('utf8'));
      } catch {
        return [
          specError(
            direction,
            'body',
            'content',
            `The ${what} is not JSON (content-type ${type}, ${msg.body.bytes.length} bytes).`,
          ),
        ];
      }
    }
    return this.#validateValue(direction, value, [...holder.steps, 'content', key, 'schema'], {
      in: 'body',
      name: undefined,
    });
  }
}

function specError(
  source: Direction,
  where: OpenApiErrorLocation,
  keyword: string,
  message: string,
): OpenApiError {
  return {
    source,
    in: where,
    name: undefined,
    pointer: '',
    path: '$',
    keyword,
    schemaPath: '',
    message,
  };
}

const DIALECTS: Readonly<Record<string, SchemaDraft>> = {
  'spec.openapis.org/oas/3.1/dialect/base': '2020-12',
  'json-schema.org/draft/2020-12/schema': '2020-12',
  'json-schema.org/draft/2019-09/schema': '2019-09',
  'json-schema.org/draft-07/schema': '7',
  'json-schema.org/draft-04/schema': '4',
};

function dialectDraft(dialect: unknown): SchemaDraft {
  if (dialect === undefined) return '2020-12';
  const key =
    typeof dialect === 'string' ? dialect.replace(/^https?:\/\//, '').replace(/#$/, '') : '';
  const draft = DIALECTS[key];
  if (draft === undefined) {
    throw invalid(
      `The OpenAPI spec's jsonSchemaDialect ${JSON.stringify(dialect)} is not supported. ` +
        'Supported: the OpenAPI 3.1 base dialect and JSON Schema drafts 4, 7, 2019-09 and 2020-12.',
    );
  }
  return draft;
}

/**
 * Turns the validator's keyword location (a path through the schema-only
 * copy, through `$ref`s) into a pointer into the spec: every `$ref` step
 * jumps to its target, so `.../schema/$ref/properties/qty/minimum` becomes
 * `#/components/schemas/Order/properties/qty/minimum`. Returns `undefined`
 * for units of the `null` branch added for OpenAPI 3.0 `nullable` (noise: the
 * value was not null, the real schema's errors say why).
 */
function specLocation(
  index: SchemaIndex,
  keywordLocation: string,
  keyword: string,
): string | undefined {
  const steps = pointerSteps(keywordLocation);
  let node: unknown = index.root;
  let out: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] ?? '';
    if (isObject(node) && index.synthetic.has(node) && step === 'anyOf') {
      // The wrapper's own `anyOf` failure, or a step into it.
      if (i === steps.length - 1) return keyword === 'anyOf' ? undefined : `#${toPointer(out)}`;
      if (steps[i + 1] === '0') return undefined;
      node = (node['anyOf'] as unknown[])[1];
      i++;
      continue;
    }
    if (step === '$ref' && isObject(node) && typeof node['$ref'] === 'string') {
      const target = localRefSteps(node['$ref']);
      if (target !== undefined && i < steps.length - 1) {
        node = at(index.root, target);
        out = [...target];
        continue;
      }
    }
    out.push(step);
    node = isObject(node) ? node[step] : Array.isArray(node) ? node[Number(step)] : undefined;
  }
  return `#${toPointer(out)}`;
}

/**
 * Loads an OpenAPI 3.0 or 3.1 spec for validation (API-4): a parsed
 * document, or the path (or `file:` URL) of a JSON file, resolved against
 * the working directory. YAML is not read: parse it with a YAML library and
 * pass the object (Prism adds no YAML dependency).
 *
 * @param source - The document, or a JSON file.
 * @param options - Base path of the API in request URLs.
 * @returns The spec, with compiled schemas cached on it.
 * @throws PrismError `invalid-request` when the file cannot be read or parsed,
 *   the document is not OpenAPI 3.0/3.1, it refers to other files, or a
 *   schema in it is not an object or a boolean.
 *
 * @example
 * ```ts
 * import { loadOpenApi } from '@prismtest/api';
 *
 * const spec = loadOpenApi('./openapi.json');
 * const fromObject = loadOpenApi(JSON.parse(text), { basePath: '/v2' });
 * ```
 */
export function loadOpenApi(
  source: OpenApiDocument | string | URL,
  options: OpenApiOptions = {},
): OpenApiSpec {
  if (typeof source !== 'string' && !(source instanceof URL)) {
    return new OpenApiSpec(source, options);
  }
  const file = source instanceof URL ? fileURLToPath(source) : source;
  if (/\.ya?ml$/i.test(file)) {
    throw invalid(
      `${file} is YAML. loadOpenApi() reads JSON files only: parse the YAML yourself (for example with the "yaml" package) and pass the object, or convert the spec to JSON.`,
    );
  }
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw invalid(`The OpenAPI spec ${file} could not be read: ${(error as Error).message}`, error);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw invalid(`The OpenAPI spec ${file} is not valid JSON: ${(error as Error).message}`, error);
  }
  if (!isObject(parsed)) throw invalid(`The OpenAPI spec ${file} is not a JSON object.`);
  return new OpenApiSpec(parsed, options);
}

/**
 * One error as a line of text, for messages and logs:
 * `response body /items/0/qty: 0 is less than 1. (#/components/schemas/Item/properties/qty/minimum)`.
 *
 * @example
 * ```ts
 * import { formatOpenApiError } from '@prismtest/api';
 *
 * console.log(spec.validateResponse(res).errors.map(formatOpenApiError).join('\n'));
 * ```
 */
export function formatOpenApiError(error: OpenApiError): string {
  const where =
    error.in === 'operation' || error.in === 'status' || error.in === 'content-type'
      ? `${error.source}`
      : `${error.source} ${error.in}`;
  const name = error.name === undefined ? '' : ` "${error.name}"`;
  const pointer = error.pointer === '' ? '' : ` ${error.pointer}`;
  const schema = error.schemaPath === '' ? '' : ` (${error.schemaPath})`;
  return `${where}${name}${pointer}: ${error.message}${schema}`;
}
