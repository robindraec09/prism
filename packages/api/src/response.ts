import type { IncomingHttpHeaders } from 'node:http';
import { inspect } from 'node:util';

import { isSensitiveHeader, maskHeaders, maskUrl, serializeRequest } from './mask.js';
import type { HttpTimings, PreparedRequest, SerializedRequest } from './types.js';

// Set by HttpResponse's static block: reads a response's private mask list.
let maskNamesOf: ((res: HttpResponse) => ReadonlySet<string> | undefined) | undefined;
// Set by HttpResponse's static block: reads a response's private request, unmasked.
let requestOf: ((res: HttpResponse) => PreparedRequest | undefined) | undefined;

/** @internal */
export interface HttpResponseInit {
  status: number;
  statusText: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  encodedBodySize: number;
  bodyDiscarded: boolean;
  url: URL;
  timings: HttpTimings;
  elapsed: number;
  redirects: readonly string[];
  request: PreparedRequest;
  maskNames: ReadonlySet<string> | undefined;
}

/**
 * A response with its body fully read. HTTP error statuses (4xx, 5xx) are
 * normal responses; check `status` or `ok`.
 *
 * `JSON.stringify` and `console.log` of a response mask secrets in the
 * request, URL and headers (`set-cookie` included) and leave the body out.
 *
 * @example
 * ```ts
 * const res = await client.get('/users/42');
 * res.status;                 // 200
 * res.header('content-type'); // 'application/json; charset=utf-8'
 * const user = res.json<{ id: number }>();
 * res.timings.total;          // milliseconds
 * ```
 */
export class HttpResponse {
  /** Status code, for example `200`. */
  readonly status: number;
  /** Reason phrase sent by the server, for example `"OK"`. */
  readonly statusText: string;
  /**
   * The body bytes, decompressed when the response had a supported
   * `content-encoding` (see the `decompress` option). Empty when the body was
   * discarded.
   */
  readonly body: Buffer;
  /**
   * Body size as received, before decompression; the same as
   * `body.length` for an uncompressed body. The `content-length` and
   * `content-encoding` headers are kept as the server sent them, so
   * `res.header('content-length')` matches this value, not `body.length`.
   * Counted in discard mode too.
   */
  readonly encodedBodySize: number;
  /** `true` when the body was read with `responseBody: 'discard'` and not kept. */
  readonly bodyDiscarded: boolean;
  /**
   * Final URL, after redirects. Not masked: it may contain secrets such as
   * `?api_key=`. Log `maskUrl(res.url)` or `JSON.stringify(res)` instead.
   */
  readonly url: string;
  /** Phase timings of the final exchange (the last redirect hop). */
  readonly timings: HttpTimings;
  /** Milliseconds from the first exchange's start to the final body byte, redirects included. */
  readonly elapsed: number;
  /**
   * URLs that answered with a redirect, in order. Empty when there was none.
   * Not masked; use `maskUrl()` or `toJSON()` before logging them.
   */
  readonly redirects: readonly string[];

  readonly #rawHeaders: IncomingHttpHeaders;
  #headers: Readonly<Record<string, string>> | undefined;
  readonly #request: PreparedRequest;
  readonly #maskNames: ReadonlySet<string> | undefined;

  /** @internal Responses are created by the HTTP client. */
  constructor(init: HttpResponseInit) {
    this.status = init.status;
    this.statusText = init.statusText;
    this.body = init.body;
    this.encodedBodySize = init.encodedBodySize;
    this.bodyDiscarded = init.bodyDiscarded;
    this.url = init.url.href;
    this.timings = init.timings;
    this.elapsed = init.elapsed;
    this.redirects = init.redirects;
    this.#rawHeaders = init.headers;
    this.#request = init.request;
    this.#maskNames = init.maskNames;
  }

  /** `true` for a 2xx status. */
  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  /**
   * Response headers with lower-case names. Repeated headers are joined with
   * `", "`; use {@link HttpResponse.getSetCookie} for `set-cookie`.
   */
  get headers(): Readonly<Record<string, string>> {
    if (this.#headers === undefined) {
      const out: Record<string, string> = {};
      for (const [name, value] of Object.entries(this.#rawHeaders)) {
        if (value !== undefined) {
          out[name] = typeof value === 'string' ? value : value.join(', ');
        }
      }
      this.#headers = Object.freeze(out);
    }
    return this.#headers;
  }

  /**
   * Returns one header by case-insensitive name, or `undefined`.
   *
   * @example
   * ```ts
   * res.header('Content-Type'); // 'application/json'
   * ```
   */
  header(name: string): string | undefined {
    return this.headers[name.toLowerCase()];
  }

  /**
   * Returns each `set-cookie` header as its own string.
   *
   * @example
   * ```ts
   * res.getSetCookie(); // ['sid=abc; HttpOnly', 'theme=dark']
   * ```
   */
  getSetCookie(): string[] {
    const value = this.#rawHeaders['set-cookie'];
    return value === undefined ? [] : [...value];
  }

  /**
   * Decodes the body as text, using the `charset` from `content-type` when
   * it names one, otherwise UTF-8.
   *
   * @throws {@link TypeError} If the body was discarded (`responseBody: 'discard'`).
   *
   * @example
   * ```ts
   * (await client.get('/robots.txt')).text(); // 'User-agent: *\n...'
   * ```
   */
  text(): string {
    if (this.bodyDiscarded) {
      throw new TypeError(
        `The body of ${this.#request.method} ${maskUrl(this.url)} (${this.encodedBodySize} bytes) was discarded ` +
          "because the request used responseBody: 'discard'. Use responseBody: 'buffer' to read it.",
      );
    }
    const charset = /;\s*charset="?([^";\s]+)/i.exec(this.#rawHeaders['content-type'] ?? '')?.[1];
    if (charset !== undefined && !/^utf-?8$/i.test(charset)) {
      try {
        return new TextDecoder(charset).decode(this.body);
      } catch {
        // Unknown charset label: fall back to UTF-8.
      }
    }
    return this.body.toString('utf8');
  }

  /**
   * Parses the body as JSON. Each call parses again, so callers may mutate
   * the result.
   *
   * @typeParam T - The expected shape. Not checked at run time; use schema
   * validation for that.
   * @throws {@link SyntaxError} If the body is not valid JSON. The message
   * names the request, status, content type and body size, but not the body
   * or the parser's message (which quotes the body), since bodies may hold
   * secrets.
   * @throws {@link TypeError} If the body was discarded (`responseBody: 'discard'`).
   *
   * @example
   * ```ts
   * const order = (await client.post('/orders', { json: { qty: 2 } })).json<{ id: string }>();
   * ```
   */
  json<T = unknown>(): T {
    const text = this.text();
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      // Neither the body nor V8's parse error are attached: V8's message quotes the body,
      // bodies can hold tokens (an OAuth form response, say), and `console.log(err)`
      // prints `cause`. Call `res.text()` to look at the body.
      // V8 sometimes reports a position ("... at position 8"); that much is safe to keep.
      const position = /at position (\d+)/.exec((err as Error).message)?.[1];
      throw new SyntaxError(
        `Response body of ${this.#request.method} ${maskUrl(this.url)} (status ${this.status}, ` +
          `content-type ${this.#rawHeaders['content-type'] ?? 'not set'}, ${this.body.length} bytes) ` +
          `is not valid JSON${position === undefined ? '' : ` (parse error at character ${position})`}. ` +
          'Call res.text() to inspect the body.',
      );
    }
  }

  /**
   * Which attempt of the request produced this response, from 1: above 1
   * when the {@link retry} middleware sent it again.
   */
  get attempt(): number {
    return this.#request.attempt ?? 1;
  }

  /** The request that produced this response, masked and without body. */
  get request(): SerializedRequest {
    return serializeRequest(this.#request, this.#maskNames);
  }

  /**
   * The masked form used by `JSON.stringify` and logs. The body is left out
   * (it may hold tokens); only its size is included.
   */
  toJSON(): Record<string, unknown> {
    return {
      status: this.status,
      statusText: this.statusText,
      url: maskUrl(this.url),
      headers: maskHeaders(this.#rawHeaders, this.#maskNames),
      redirects: this.redirects.map((url) => maskUrl(url)),
      timings: this.timings,
      elapsed: this.elapsed,
      request: this.request,
      bodyBytes: this.body.length,
      encodedBodySize: this.encodedBodySize,
      ...(this.bodyDiscarded ? { bodyDiscarded: true } : {}),
    };
  }

  /** @internal Masks secrets in `console.log` and `util.inspect`. */
  [inspect.custom](depth: number, options: object, inspectFn: typeof inspect): string {
    return `HttpResponse ${inspectFn(this.toJSON(), { ...options, depth })}`;
  }

  static {
    maskNamesOf = (res) => (#maskNames in res ? res.#maskNames : undefined);
    requestOf = (res) => (#request in res ? res.#request : undefined);
  }
}

/**
 * Whether logs of `res` mask header `name`: the built-in secret-looking names
 * plus the client's `maskHeaders`. A response from another copy of this
 * package only gets the built-in names.
 *
 * @internal
 */
export function isMaskedResponseHeader(res: HttpResponse, name: string): boolean {
  return isSensitiveHeader(name.toLowerCase(), maskNamesOf?.(res));
}

/**
 * The request `res` answers, as sent: real header values and the body. For
 * checks only (OpenAPI request validation); never log or report it. A
 * response from another copy of this package gives `undefined`.
 *
 * @internal
 */
export function rawRequestOf(res: HttpResponse): PreparedRequest | undefined {
  return requestOf?.(res);
}
