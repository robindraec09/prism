import { PrismError, getLaunchDefaults, registerSecret, type TestInfo } from '@prismtest/core';

import { createHttpClient, type HttpClient } from './client.js';
import { isSensitiveHeader, maskUrl } from './mask.js';
import { exportSession, type ApiSession } from './session.js';
import type { Middleware } from './types.js';

/**
 * The `api` section of the config's `use` (`prism.config.ts`): defaults of
 * the `api` fixture. Plain data, like the rest of `use`.
 *
 * @example
 * ```ts
 * // prism.config.ts
 * import { defineConfig } from 'prismtest';
 *
 * export default defineConfig({
 *   use: {
 *     baseUrl: 'http://localhost:3000',
 *     api: { baseUrl: 'http://localhost:3000/api', headers: { authorization: `Bearer ${process.env.API_TOKEN}` } },
 *   },
 * });
 * ```
 */
export interface ApiConfig {
  /**
   * Base of relative request URLs (`api.get('/orders')`); an absolute
   * `http:` or `https:` URL. Default: `use.baseUrl` when that is an http(s)
   * URL.
   */
  readonly baseUrl?: string;
  /**
   * Headers sent with every request. Values of secret-looking headers
   * (`authorization`, `x-api-key`, names containing `token`, `secret`, …,
   * and names in `maskHeaders`) are registered as secrets, so reports mask
   * them.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** Time limit per request in ms; `0` means none. Default 30 000. */
  readonly timeoutMs?: number;
  /**
   * Keep cookies in a jar per test, so `api.session` can hand them to a UI
   * test (API-8). Default `true`.
   */
  readonly cookies?: boolean;
  /** More header names to mask in logs and to treat as secrets. */
  readonly maskHeaders?: readonly string[];
}

const KEYS: readonly string[] = ['baseUrl', 'headers', 'timeoutMs', 'cookies', 'maskHeaders'];

function invalid(param: string, message: string): PrismError {
  return new PrismError({ code: 'invalid-request', message, retryable: false, details: { param } });
}

function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || typeof value !== 'object') return String(value);
  return Array.isArray(value) ? 'an array' : 'an object';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeUrl(value: string): string {
  return URL.canParse(value) ? maskUrl(value) : value.replace(/^[^/@]*@/, '***@');
}

/**
 * Checks the `use.api` config and throws a `PrismError` `invalid-request`
 * that names the option, the value and an example. `prism test` runs it on
 * the config file; the `api` fixture runs it again in the worker.
 *
 * @param value - The value of `use.api`.
 * @param name - How errors name it. Default `use.api`.
 * @returns The value, typed.
 * @throws PrismError `invalid-request`.
 *
 * @example
 * ```ts
 * import { checkApiConfig } from '@prismtest/api';
 *
 * checkApiConfig({ baseUrl: 'localhost:3000' });
 * // PrismError: use.api.baseUrl must be an absolute http: or https: URL, but got "localhost:3000". …
 * ```
 */
export function checkApiConfig(value: unknown, name = 'use.api'): ApiConfig {
  if (!isPlainObject(value)) {
    throw invalid(
      name,
      `${name} must be an object, but got ${describe(value)}. For example: api: { baseUrl: 'http://localhost:3000/api' }.`,
    );
  }
  for (const [key, v] of Object.entries(value)) {
    if (v === undefined) continue;
    const param = `${name}.${key}`;
    switch (key) {
      case 'baseUrl': {
        const protocol = typeof v === 'string' && URL.canParse(v) ? new URL(v).protocol : undefined;
        if (protocol !== 'http:' && protocol !== 'https:') {
          throw invalid(
            param,
            `${param} must be an absolute http: or https: URL, but got ${typeof v === 'string' ? JSON.stringify(safeUrl(v)) : describe(v)}. For example: baseUrl: 'http://localhost:3000/api'.`,
          );
        }
        break;
      }
      case 'headers':
        if (!isPlainObject(v) || Object.values(v).some((h) => typeof h !== 'string')) {
          throw invalid(
            param,
            `${param} must be an object of strings, but got ${describe(v)}. For example: headers: { accept: 'application/json' }.`,
          );
        }
        break;
      case 'timeoutMs':
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
          throw invalid(
            param,
            `${param} must be a finite number of milliseconds >= 0 (0 means no limit), but got ${describe(v)}. For example: timeoutMs: 10_000.`,
          );
        }
        break;
      case 'cookies':
        if (typeof v !== 'boolean') {
          throw invalid(param, `${param} must be true or false, but got ${describe(v)}.`);
        }
        break;
      case 'maskHeaders':
        if (!Array.isArray(v) || v.some((h) => typeof h !== 'string' || h === '')) {
          throw invalid(
            param,
            `${param} must be an array of header names, but got ${describe(v)}. For example: maskHeaders: ['x-acme-client'].`,
          );
        }
        break;
      default:
        throw invalid(
          param,
          `${param} is not an option of the api fixture. Known options: ${KEYS.join(', ')}.`,
        );
    }
  }
  return value as ApiConfig;
}

/**
 * The client the `api` fixture provides: an {@link HttpClient} plus
 * `session`, the auth session its requests have built up so far.
 *
 * @example
 * ```ts
 * test('signs in', async ({ api }) => {
 *   await api.post('/login', { form: { user: 'ada', password: process.env.PASSWORD } });
 *   api.session.cookies.map((c) => c.name); // ['sid']
 * });
 * ```
 */
export interface ApiClient extends HttpClient {
  /**
   * The client's cookies as an {@link ApiSession} (a snapshot, taken when
   * read), to hand to a UI test with `applySession(app, api.session)`.
   * Throws `invalid-request` when cookies are off (`use.api.cookies: false`).
   */
  readonly session: ApiSession;
}

/**
 * Options of {@link createApiClient}: the `use.api` config plus a signal.
 *
 * @example
 * ```ts
 * import type { ApiClientOptions } from '@prismtest/api';
 *
 * const opts: ApiClientOptions = { baseUrl: 'http://localhost:3000/api', timeoutMs: 5_000 };
 * ```
 */
export interface ApiClientOptions extends ApiConfig {
  /** Aborts every request of the client when it aborts; the fixture passes the test's signal. */
  readonly signal?: AbortSignal;
}

/**
 * Creates the client the `api` fixture uses, from `use.api`-style options:
 * `baseUrl`, `headers`, `timeoutMs`, `cookies` (default on), `maskHeaders`,
 * and a `signal` that aborts every request. Secret-looking header values are
 * registered as secrets.
 *
 * @param options - Checked like `use.api`.
 * @returns The client. Close it with `close()`.
 * @throws PrismError `invalid-request` for invalid options.
 *
 * @example
 * ```ts
 * import { createApiClient } from '@prismtest/api';
 *
 * const api = createApiClient({ baseUrl: 'http://localhost:3000/api' });
 * await api.post('/login', { form: { user: 'ada', password } });
 * const session = api.session;
 * await api.close();
 * ```
 */
export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const { signal, ...config } = options;
  checkApiConfig(config, 'createApiClient() options');
  const extra = new Set((config.maskHeaders ?? []).map((h) => h.toLowerCase()));
  for (const [name, value] of Object.entries(config.headers ?? {})) {
    if (!isSensitiveHeader(name.toLowerCase(), extra)) continue;
    registerSecret(value);
    // `Bearer abc…`: the credential alone appears in text too.
    const credential = /^[A-Za-z][\w!#$%&'*+.^`|~-]*\s+(\S.*)$/.exec(value)?.[1];
    if (credential !== undefined) registerSecret(credential);
  }
  const middleware: Middleware[] = [];
  if (signal !== undefined) {
    middleware.push((req, next) => {
      req.signal = req.signal === undefined ? signal : AbortSignal.any([req.signal, signal]);
      return next(req);
    });
  }
  const client = createHttpClient({
    ...(config.baseUrl === undefined ? {} : { baseURL: config.baseUrl }),
    ...(config.headers === undefined ? {} : { headers: config.headers }),
    ...(config.timeoutMs === undefined ? {} : { timeout: config.timeoutMs }),
    ...(config.maskHeaders === undefined ? {} : { maskHeaders: config.maskHeaders }),
    cookies: config.cookies ?? true,
    middleware,
  });
  return Object.freeze({
    ...client,
    get session(): ApiSession {
      return exportSession(client);
    },
  });
}

/**
 * The `api` fixture's options from the launch defaults (the config's `use`
 * in a worker): `use.api`, with `baseUrl` falling back to `use.baseUrl` when
 * that is an http(s) URL.
 *
 * @internal
 */
export function apiConfigFromUse(use: Readonly<Record<string, unknown>>): ApiConfig {
  const raw = use['api'];
  const config = raw === undefined ? {} : checkApiConfig(raw);
  if (config.baseUrl !== undefined) return config;
  const base = use['baseUrl'];
  if (typeof base === 'string' && /^https?:\/\//i.test(base)) return { ...config, baseUrl: base };
  return config;
}

/**
 * The fixtures `@prismtest/api` adds to `test`.
 *
 * @example
 * ```ts
 * import type { ApiFixtures } from '@prismtest/api';
 *
 * type Api = ApiFixtures['api'];
 * ```
 */
export interface ApiFixtures {
  /**
   * A fresh {@link ApiClient} per test that names it, configured from
   * `use.api` in `prism.config.ts`, with its own cookie jar; its requests are
   * aborted when the test times out, and it is closed after the test.
   */
  readonly api: ApiClient;
}

/**
 * The `api` fixture: test-scoped, from `use.api` (see {@link ApiConfig}),
 * with the test's `signal`, closed in teardown.
 *
 * @example
 * ```ts
 * import { test as base } from '@prismtest/core';
 * import { apiFixture, type ApiFixtures } from '@prismtest/api';
 *
 * export const test = base.extend<ApiFixtures>({ api: apiFixture });
 * ```
 */
export async function apiFixture(
  _fixtures: object,
  use: (api: ApiClient) => Promise<void>,
  testInfo: TestInfo,
): Promise<void> {
  const api = createApiClient({
    ...apiConfigFromUse(getLaunchDefaults()),
    signal: testInfo.signal,
  });
  try {
    await use(api);
  } finally {
    await api.close();
  }
}

/**
 * `{ api: apiFixture }`, ready for `test.extend()`. `prismtest`'s `test`
 * already includes it.
 *
 * @example
 * ```ts
 * import { test as base } from '@prismtest/core';
 * import { apiFixtures } from '@prismtest/api';
 *
 * export const test = base.extend(apiFixtures);
 * ```
 */
export const apiFixtures = { api: apiFixture } as const;
