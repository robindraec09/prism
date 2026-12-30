import { inspect } from 'node:util';

import { serializeRequest } from './mask.js';
import type { PreparedRequest, RedirectPolicy, ResponseBodyMode, StreamBody } from './types.js';

/**
 * The prepared request the client hands to middleware. A class so that
 * logging it masks secrets.
 *
 * @internal
 */
export class PreparedRequestImpl implements PreparedRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: Buffer | StreamBody | undefined;
  timeout: number;
  redirect: RedirectPolicy;
  maxRedirects: number;
  signal: AbortSignal | undefined;
  name: string | undefined;
  tags: Readonly<Record<string, string>>;
  maxBodySize: number;
  responseBody: ResponseBodyMode;
  decompress: boolean;
  attempt: number | undefined;
  readonly #maskNames: ReadonlySet<string> | undefined;

  constructor(init: PreparedRequest, maskNames: ReadonlySet<string> | undefined) {
    this.method = init.method;
    this.url = init.url;
    this.headers = init.headers;
    this.body = init.body;
    this.timeout = init.timeout;
    this.redirect = init.redirect;
    this.maxRedirects = init.maxRedirects;
    this.signal = init.signal;
    this.name = init.name;
    this.tags = init.tags;
    this.maxBodySize = init.maxBodySize;
    this.responseBody = init.responseBody;
    this.decompress = init.decompress;
    this.attempt = init.attempt;
    this.#maskNames = maskNames;
  }

  /** Returns a copy with `changes` applied that keeps the masking settings. */
  with(changes: Partial<PreparedRequest>): PreparedRequestImpl {
    return new PreparedRequestImpl({ ...this, ...changes }, this.#maskNames);
  }

  toJSON(): unknown {
    return serializeRequest(this, this.#maskNames);
  }

  [inspect.custom](depth: number, options: object, inspectFn: typeof inspect): string {
    return `PreparedRequest ${inspectFn(this.toJSON(), { ...options, depth })}`;
  }
}

/**
 * Returns a copy of a request with `changes` applied. Keeps the masking
 * settings of requests built by the client; plain objects made by middleware
 * are copied as plain objects.
 *
 * @internal
 */
export function withChanges(
  req: PreparedRequest,
  changes: Partial<PreparedRequest>,
): PreparedRequest {
  return req instanceof PreparedRequestImpl ? req.with(changes) : { ...req, ...changes };
}

const UPPER = /[A-Z]/;

/**
 * Returns headers with lower-case names. Middleware may set mixed-case names
 * (`req.headers.Authorization = ...`); every rule that looks headers up by
 * name (credential stripping, content-length) relies on this. Returns the
 * same object when all names are already lower-case. For duplicate names
 * the last one wins.
 *
 * @internal
 */
export function lowerCaseHeaders(headers: Record<string, string>): Record<string, string> {
  let clean = true;
  for (const name in headers) {
    if (UPPER.test(name)) {
      clean = false;
      break;
    }
  }
  if (clean) {
    return headers;
  }
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name.toLowerCase()] = value;
  }
  return out;
}
