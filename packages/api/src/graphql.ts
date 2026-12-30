import { maskSecrets } from '@prismtest/core';

import type { HttpResponse } from './response.js';
import type { RequestOptions, SerializedRequest } from './types.js';

/**
 * Options of `api.graphql()`: the GraphQL request (`query`, `variables`,
 * `operationName`, `extensions`), where to send it, and every request option
 * of the HTTP client except the body and the URL query (`headers`,
 * `timeout`, `signal`, `name`, …).
 *
 * @example
 * ```ts
 * import type { GraphQLRequestOptions } from '@prismtest/api';
 *
 * const getOrder: GraphQLRequestOptions = {
 *   query: 'query Order($id: ID!) { order(id: $id) { id state } }',
 *   variables: { id: '42' },
 *   operationName: 'Order',
 * };
 * ```
 */
export interface GraphQLRequestOptions extends Omit<
  RequestOptions,
  'method' | 'query' | 'json' | 'body' | 'form' | 'multipart'
> {
  /** The GraphQL document: one or more operations and fragments. */
  query: string;
  /** Values of the operation's variables, sent as JSON. */
  variables?: Readonly<Record<string, unknown>>;
  /** Which operation of `query` to run; needed when it has more than one. */
  operationName?: string;
  /** Protocol extensions (for example persisted-query hashes), sent as JSON. */
  extensions?: Readonly<Record<string, unknown>>;
  /**
   * The endpoint, relative to the client's `baseURL` or absolute. Default
   * `/graphql`. `query` names the GraphQL document here, so put other URL
   * query parameters in `url` (`url: '/graphql?tenant=a'`); with `GET` the
   * GraphQL parameters are appended to them.
   */
  url?: string | URL;
  /**
   * `POST` (default) sends a JSON body. `GET` puts the request in the URL
   * query (`?query=…&variables=…`), as GraphQL over HTTP allows for queries
   * only: a mutation or subscription with `GET` is refused before sending.
   * URLs are written to logs and reports: `maskUrl` masks the values of
   * secret-named variables (`token`, `password`, `apiKey`, … at any depth),
   * but a secret under another name stays readable, so send secret
   * variables with POST.
   */
  method?: 'POST' | 'GET';
}

/**
 * A GraphQL error as servers send it in the `errors` array (GraphQL spec
 * §7.1.2): a message, and where available the source locations, the path
 * of the field that failed and `extensions` such as a `code`.
 *
 * @example
 * ```ts
 * import type { GraphQLFormattedError } from '@prismtest/api';
 *
 * const error: GraphQLFormattedError = {
 *   message: 'Order 9 not found.',
 *   path: ['order'],
 *   extensions: { code: 'NOT_FOUND' },
 * };
 * ```
 */
export interface GraphQLFormattedError {
  readonly message: string;
  readonly locations?: readonly { readonly line: number; readonly column: number }[];
  readonly path?: readonly (string | number)[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}

/**
 * The body of a GraphQL response: `data` (absent or `null` when the request
 * failed before or during execution), `errors` and `extensions`.
 *
 * @example
 * ```ts
 * import type { GraphQLResult } from '@prismtest/api';
 *
 * const result: GraphQLResult<{ order: { state: string } | null }> = await api
 *   .graphql({ query: '{ order(id: "42") { state } }' })
 *   .result();
 * ```
 */
export interface GraphQLResult<TData = Record<string, unknown>> {
  readonly data?: TData | null;
  readonly errors?: readonly GraphQLFormattedError[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}

/**
 * Thrown by `api.graphql(…).data()` when the response has GraphQL errors or
 * no data, and by {@link parseGraphQLResponse} (and `.result()`) when the
 * body is not a GraphQL response at all. The message names the request
 * (secrets masked), the HTTP status and each error with its path and code;
 * it never quotes the body.
 *
 * @example
 * ```ts
 * import { GraphQLResponseError } from '@prismtest/api';
 *
 * try {
 *   await api.graphql({ query: '{ order(id: "9") { id } }' }).data();
 * } catch (err) {
 *   if (err instanceof GraphQLResponseError) console.log(err.errors[0]?.path); // ['order']
 * }
 * ```
 */
export class GraphQLResponseError extends Error {
  /** The GraphQL errors of the response (empty when the body was not a GraphQL response). */
  readonly errors: readonly GraphQLFormattedError[];
  /** The `data` of the response, `undefined` when there was none. */
  readonly data: unknown;
  /** The HTTP status. */
  readonly status: number;
  /** The request, with secrets masked. */
  readonly request: SerializedRequest;

  /** @internal */
  constructor(
    message: string,
    res: HttpResponse,
    errors: readonly GraphQLFormattedError[],
    data: unknown,
  ) {
    super(maskSecrets(message));
    this.name = 'GraphQLResponseError';
    this.errors = errors;
    this.data = data;
    this.status = res.status;
    this.request = res.request;
  }
}

/**
 * Formats a GraphQL error path as a readable string: `orders[0].sku`.
 *
 * @example
 * ```ts
 * import { formatGraphQLPath } from '@prismtest/api';
 *
 * formatGraphQLPath(['orders', 0, 'sku']); // 'orders[0].sku'
 * ```
 */
export function formatGraphQLPath(path: readonly (string | number)[]): string {
  let out = '';
  for (const step of path) {
    out += typeof step === 'number' ? `[${step}]` : out === '' ? step : `.${step}`;
  }
  return out;
}

/**
 * One line for a GraphQL error: its path, message and code, for example
 * `order: Order 9 not found. (NOT_FOUND)`.
 *
 * @example
 * ```ts
 * import { formatGraphQLError } from '@prismtest/api';
 *
 * formatGraphQLError({ message: 'Order 9 not found.', path: ['order'], extensions: { code: 'NOT_FOUND' } });
 * // 'order: Order 9 not found. (NOT_FOUND)'
 * ```
 */
export function formatGraphQLError(error: GraphQLFormattedError): string {
  const where =
    error.path !== undefined && error.path.length > 0 ? `${formatGraphQLPath(error.path)}: ` : '';
  const code = error.extensions?.code;
  return `${where}${error.message}${typeof code === 'string' ? ` (${code})` : ''}`;
}

/**
 * What `toHaveGraphQLError()` looks for: every property given must match the
 * same error.
 *
 * @example
 * ```ts
 * import type { GraphQLErrorMatch } from '@prismtest/api';
 *
 * const notFound: GraphQLErrorMatch = { path: 'order', code: 'NOT_FOUND', message: /not found/ };
 * ```
 */
export interface GraphQLErrorMatch {
  /** The message equals this string, or matches this RegExp. */
  readonly message?: string | RegExp;
  /**
   * The error's path, as an array (`['orders', 0, 'sku']`) or in the form
   * {@link formatGraphQLPath} writes (`'orders[0].sku'`).
   */
  readonly path?: readonly (string | number)[] | string;
  /** `extensions.code` equals this. */
  readonly code?: string;
}

/** Whether `error` matches `expected`. A RegExp must have no `g`/`y` flag. @internal */
export function matchesGraphQLError(
  error: GraphQLFormattedError,
  expected: GraphQLErrorMatch,
): boolean {
  const { message, path, code } = expected;
  if (message !== undefined) {
    if (typeof message === 'string' ? error.message !== message : !message.test(error.message)) {
      return false;
    }
  }
  if (path !== undefined) {
    const want = typeof path === 'string' ? path : formatGraphQLPath(path);
    if (error.path === undefined || formatGraphQLPath(error.path) !== want) return false;
  }
  if (code !== undefined && error.extensions?.code !== code) return false;
  return true;
}

/**
 * The first `limit` errors on one line each, joined with `; `, and how many
 * more there are, without a final period (the caller ends the sentence).
 * @internal
 */
export function formatGraphQLErrors(errors: readonly GraphQLFormattedError[], limit = 5): string {
  const shown = errors.slice(0, limit).map(formatGraphQLError).join('; ');
  return errors.length > limit
    ? `${shown} (+${errors.length - limit} more)`
    : shown.replace(/\.$/, '');
}

function isPath(value: unknown): value is (string | number)[] {
  return (
    Array.isArray(value) &&
    value.every(
      (step) => typeof step === 'string' || (typeof step === 'number' && Number.isInteger(step)),
    )
  );
}

function checkError(value: unknown): GraphQLFormattedError | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const error = value as Record<string, unknown>;
  if (typeof error.message !== 'string') return undefined;
  if (error.path !== undefined && !isPath(error.path)) return undefined;
  if (
    error.extensions !== undefined &&
    (typeof error.extensions !== 'object' ||
      error.extensions === null ||
      Array.isArray(error.extensions))
  ) {
    return undefined;
  }
  return error as unknown as GraphQLFormattedError;
}

/** What {@link readGraphQL} found. @internal */
export type GraphQLRead =
  | { readonly ok: true; readonly result: GraphQLResult<unknown> }
  | { readonly ok: false; readonly why: string };

/**
 * Reads a response as a GraphQL response without throwing: the body must be
 * a JSON object with `data` (an object or `null`) and/or `errors` (an array
 * of errors with a string `message`). @internal
 */
export function readGraphQL(res: HttpResponse): GraphQLRead {
  if (res.bodyDiscarded) {
    return { ok: false, why: "the body was discarded (responseBody: 'discard')" };
  }
  const describe = `content-type ${res.header('content-type') ?? 'not set'}, ${res.body.length} bytes`;
  let body: unknown;
  try {
    body = res.json();
  } catch {
    return { ok: false, why: `the body is not JSON (${describe})` };
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return {
      ok: false,
      why: `the body is not a GraphQL response: not a JSON object (${describe})`,
    };
  }
  const { data, errors, extensions } = body as Record<string, unknown>;
  if (data === undefined && errors === undefined) {
    return {
      ok: false,
      why: `the body is not a GraphQL response: it has neither "data" nor "errors" (${describe})`,
    };
  }
  if (data !== undefined && data !== null && (typeof data !== 'object' || Array.isArray(data))) {
    return {
      ok: false,
      why: `the body is not a GraphQL response: "data" is not an object (${describe})`,
    };
  }
  let checked: GraphQLFormattedError[] | undefined;
  if (errors !== undefined) {
    if (!Array.isArray(errors)) {
      return {
        ok: false,
        why: `the body is not a GraphQL response: "errors" is not an array (${describe})`,
      };
    }
    checked = [];
    for (const item of errors) {
      const error = checkError(item);
      if (error === undefined) {
        return {
          ok: false,
          why: `the body is not a GraphQL response: an entry of "errors" has no string "message" or a malformed "path" (${describe})`,
        };
      }
      checked.push(error);
    }
  }
  return {
    ok: true,
    result: {
      ...(data === undefined ? {} : { data }),
      ...(checked === undefined ? {} : { errors: checked }),
      ...(extensions === undefined ? {} : { extensions: extensions as Record<string, unknown> }),
    },
  };
}

/**
 * Reads a response's body as a GraphQL response (`{ data, errors,
 * extensions }`), whatever its HTTP status. GraphQL errors are returned, not
 * thrown: check `result.errors`.
 *
 * @throws {@link GraphQLResponseError} when the body is not a GraphQL
 * response (not JSON, or neither `data` nor `errors`), for example a proxy's
 * HTML error page.
 *
 * @example
 * ```ts
 * import { parseGraphQLResponse } from '@prismtest/api';
 *
 * const res = await api.post('/graphql', { json: { query: '{ health }' } });
 * const { data, errors } = parseGraphQLResponse<{ health: string }>(res);
 * ```
 */
export function parseGraphQLResponse<TData = Record<string, unknown>>(
  res: HttpResponse,
): GraphQLResult<TData> {
  const read = readGraphQL(res);
  if (!read.ok) {
    throw new GraphQLResponseError(
      `${res.request.method} ${res.request.url} did not return a GraphQL response (HTTP ${res.status}): ${read.why}.`,
      res,
      [],
      undefined,
    );
  }
  return read.result as GraphQLResult<TData>;
}

/**
 * Returns `data` of a GraphQL response, or throws when there is none or the
 * response has errors. @internal
 */
export function graphqlData<TData>(res: HttpResponse): TData {
  const result = parseGraphQLResponse<TData>(res);
  const errors = result.errors ?? [];
  if (errors.length > 0) {
    throw new GraphQLResponseError(
      `${res.request.method} ${res.request.url} returned ${errors.length} GraphQL error${errors.length === 1 ? '' : 's'} (HTTP ${res.status}): ${formatGraphQLErrors(errors)}. Use .result() to read partial data next to the errors.`,
      res,
      errors,
      result.data,
    );
  }
  if (result.data === undefined || result.data === null) {
    throw new GraphQLResponseError(
      `${res.request.method} ${res.request.url} returned no GraphQL data (HTTP ${res.status}).`,
      res,
      errors,
      result.data,
    );
  }
  return result.data;
}

type OperationType = 'query' | 'mutation' | 'subscription';

/**
 * The type of the operation that `operationName` selects in a GraphQL
 * document, found by a light scan (comments, strings and nesting are
 * respected; the document is not validated). `undefined` when it cannot be
 * told, for example a syntax error or an unknown name: the server decides
 * then. @internal
 */
export function graphqlOperationType(
  document: string,
  operationName: string | undefined,
): OperationType | undefined {
  const operations: { type: OperationType; name: string | undefined }[] = [];
  let braces = 0;
  let parens = 0;
  let pending: { type: OperationType; name: string | undefined } | undefined;
  let skippingFragment = false;
  // After `@`, the next name is a directive's (`query @live Name` has no name; `@ live` is legal).
  let directive = false;
  let i = 0;
  const n = document.length;
  while (i < n) {
    const ch = document[i] as string;
    if (ch === '#') {
      while (i < n && document[i] !== '\n' && document[i] !== '\r') i++;
      continue;
    }
    if (ch === '"') {
      if (document.startsWith('"""', i)) {
        const end = document.indexOf('"""', i + 3);
        // `\"""` escapes a triple quote inside a block string.
        let close = end;
        while (close !== -1 && document[close - 1] === '\\')
          close = document.indexOf('"""', close + 3);
        if (close === -1) return undefined;
        i = close + 3;
        continue;
      }
      i++;
      while (i < n && document[i] !== '"') {
        if (document[i] === '\\') i++;
        if (document[i] === '\n') return undefined;
        i++;
      }
      i++;
      continue;
    }
    if (ch === '@') directive = true;
    else if (ch === '(') parens++;
    else if (ch === ')') parens--;
    else if (ch === '{') {
      if (braces === 0 && parens === 0) {
        if (pending !== undefined) operations.push(pending);
        else if (!skippingFragment) operations.push({ type: 'query', name: undefined });
        pending = undefined;
        skippingFragment = false;
      }
      braces++;
    } else if (ch === '}') {
      braces--;
    } else if (/[_A-Za-z]/.test(ch)) {
      const match = /^[_A-Za-z][_0-9A-Za-z]*/.exec(document.slice(i, i + 256)) as RegExpExecArray;
      const word = match[0];
      const isDirective = directive;
      directive = false;
      if (braces === 0 && parens === 0 && !isDirective) {
        if (pending === undefined && !skippingFragment) {
          if (word === 'query' || word === 'mutation' || word === 'subscription') {
            pending = { type: word, name: undefined };
          } else if (word === 'fragment') {
            skippingFragment = true;
          }
        } else if (pending !== undefined && pending.name === undefined) {
          // The first name after the keyword, before variables or directives, is the
          // operation name (directive names were skipped above).
          pending.name = word;
        }
      }
      i += word.length;
      continue;
    }
    i++;
  }
  if (braces !== 0 || parens !== 0) return undefined;
  if (operationName === undefined) {
    return operations.length === 1 ? operations[0]?.type : undefined;
  }
  return operations.find((op) => op.name === operationName)?.type;
}
