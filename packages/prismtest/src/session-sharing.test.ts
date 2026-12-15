/**
 * Session sharing between the `api` client and a real browser (API-8, P0-25b): an API login
 * signs the app in with `app.signInWith(api.session)`, and a UI login is read back with
 * `readSession(app)` for API calls. Skipped without a browser, except in CI or with
 * PRISM_REQUIRE_BROWSER=1, like the @prismtest/web integration tests.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';

import { findChromium } from '@prismtest/web';
import { afterAll, afterEach, beforeAll, describe, expect as vexpect, it } from 'vitest';

import { maskSecrets } from '@prismtest/core';

import {
  createApiClient,
  exportSession,
  importSession,
  readSession,
  type ApiClient,
  type SessionCookie,
} from './api.js';
import { by, expect, launch, type App } from './index.js';

const browserPath = findChromium().path;
const browserRequired = Boolean(process.env['CI']) || process.env['PRISM_REQUIRE_BROWSER'] === '1';
if (browserPath === undefined && !browserRequired) {
  console.warn(
    '[prismtest] Skipping the session sharing test: no Chrome, Chromium or Edge found. ' +
      'Install one or set PRISM_CHROMIUM_PATH.',
  );
}

describe.skipIf(browserPath === undefined && !browserRequired)(
  'session sharing between api and app (real Chromium)',
  () => {
    let server: Server | undefined;
    let baseUrl = '';
    /** Session ID → user, as a server's session store. */
    const sessions = new Map<string, string>();
    const opened: (App | ApiClient)[] = [];

    beforeAll(async () => {
      if (browserPath === undefined) {
        throw new Error(
          `No Chrome, Chromium or Edge found, and CI or PRISM_REQUIRE_BROWSER=1 requires one. Looked in: ${findChromium().searched.join(', ')}. Set PRISM_CHROMIUM_PATH.`,
        );
      }
      server = createServer((req, res) => {
        const sid = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
        const user = sid === undefined ? undefined : sessions.get(sid);
        const login = (who: string, status: number, body: string, type: string): void => {
          const id = randomUUID();
          sessions.set(id, who);
          res.writeHead(status, {
            'content-type': type,
            'set-cookie': `sid=${id}; Path=/; HttpOnly; SameSite=Lax`,
          });
          res.end(body);
        };
        if (req.url === '/api/login' && req.method === 'POST') {
          login('ada', 204, '', 'text/plain');
        } else if (req.url === '/api/login-none' && req.method === 'POST') {
          // SameSite=None without Secure: the api jar keeps it, a browser drops it.
          const id = randomUUID();
          sessions.set(id, 'ada');
          res.writeHead(204, { 'set-cookie': `sid=${id}; Path=/; HttpOnly; SameSite=None` });
          res.end();
        } else if (req.url === '/ui-login') {
          login('grace', 200, '<!doctype html><title>Welcome</title><p>Welcome</p>', 'text/html');
        } else if (req.url === '/api/me') {
          res.writeHead(user === undefined ? 401 : 200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(user === undefined ? { error: 'signed out' } : { user }));
        } else {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(
            `<!doctype html><title>Account</title><p>${user === undefined ? 'Signed out' : `Signed in as ${user}`}</p>`,
          );
        }
      });
      await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    });

    afterEach(async () => {
      await Promise.all(opened.map((o) => o.close()));
      opened.length = 0;
    });

    afterAll(async () => {
      await new Promise((resolve) => server?.close(resolve));
    });

    async function open(): Promise<{ app: App; api: ApiClient }> {
      const app = await launch({ platform: 'web', headless: true, baseUrl });
      // What the api fixture is: a client with a cookie jar and `api.session`.
      const api = createApiClient({ baseUrl });
      opened.push(app, api);
      return { app, api };
    }

    it('signs the app in with an API session', async () => {
      const { app, api } = await open();
      vexpect((await api.post('/api/login')).status).toBe(204);
      await app.signInWith(api.session, { navigate: '/account' });
      await expect(app.find(by.text('Signed in as ada'))).toBeVisible();
      // By default signInWith opens baseUrl.
      await app.navigate('about:blank');
      await app.signInWith(api.session);
      await expect(app.find(by.text('Signed in as ada'))).toBeVisible();
    }, 30_000);

    it('refuses a session cookie the browser would drop, instead of staying signed out', async () => {
      const { app, api } = await open();
      vexpect((await api.post('/api/login-none')).status).toBe(204);
      const sid = api.session.cookies.find((c) => c.name === 'sid');
      vexpect(sid?.sameSite).toBe('None');
      const error = await app.signInWith(api.session, { navigate: '/account' }).then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string },
      );
      vexpect(error?.code).toBe('invalid-request');
      vexpect(error?.message).toContain('cookies[0] ("sid").secure');
      vexpect(error?.message).toContain('SameSite "None"');
      vexpect(error?.message).not.toContain(sid?.value ?? '<none>');
      // Nothing was set, and the page was not opened signed out.
      vexpect(await readSession(app)).toMatchObject({ cookies: [] });
      await expect(app.find(by.text('Signed out'))).toBeHidden({ timeoutMs: 500 });
    }, 30_000);

    it('reads a leading dot on domain the same way in app.signInWith and importSession', async () => {
      const { app, api } = await open();
      // Hosts the browser treats as ordinary sites (not localhost, which Chrome keeps host-only).
      const cookies: SessionCookie[] = [
        { name: 'dotted', value: 'v1', domain: '.shop.example' },
        { name: 'dottedHost', value: 'v2', domain: '.shop.example', hostOnly: true },
        { name: 'plain', value: 'v3', domain: 'shop.example' },
        { name: 'plainDomain', value: 'v4', domain: 'shop.example', hostOnly: false },
      ];
      await app.signInWith(cookies, { navigate: false });
      vexpect(importSession(api, cookies)).toBe(4);
      const shape = (list: readonly SessionCookie[]) =>
        list
          .filter((c) => c.domain === 'shop.example')
          .map((c) => ({ name: c.name, hostOnly: c.hostOnly }))
          .sort((a, b) => a.name.localeCompare(b.name));
      const expected = [
        { name: 'dotted', hostOnly: false },
        { name: 'dottedHost', hostOnly: true },
        { name: 'plain', hostOnly: true },
        { name: 'plainDomain', hostOnly: false },
      ];
      vexpect(shape((await readSession(app)).cookies)).toEqual(expected);
      vexpect(shape(exportSession(api).cookies)).toEqual(expected);
    }, 30_000);

    it('masks session cookie values in a failing test report', async () => {
      const { app } = await open();
      await app.navigate('/ui-login');
      const [sid] = (await readSession(app)).cookies;
      const value = sid?.value ?? '';
      vexpect(value.length).toBeGreaterThan(16);
      // An assertion that fails on the value: the runner masks registered secrets in what it reports.
      const failure = await expect(app.find(by.text(value)))
        .toBeVisible({ timeoutMs: 200 })
        .then(
          () => undefined,
          (e: unknown) => e as Error,
        );
      vexpect(failure?.message).toContain(value);
      const reported = maskSecrets(failure?.message ?? '');
      vexpect(reported).toContain('***');
      vexpect(reported).not.toContain(value);
      // Values given to signInWith are masked too when they look secret; an
      // httpOnly consent flag stays readable.
      await app.signInWith(
        [
          { name: 'auth', value: 'signin-token-123', domain: '127.0.0.1', httpOnly: true },
          { name: 'consent', value: 'accepted', domain: '127.0.0.1', httpOnly: true },
        ],
        { navigate: false },
      );
      vexpect(maskSecrets('token signin-token-123 consent accepted')).toBe(
        'token *** consent accepted',
      );
    }, 30_000);

    it('masks short cookie values read from the browser, not the same words elsewhere (P0-25e)', async () => {
      const { app } = await open();
      await app.signInWith(
        [
          { name: 'sid', value: '7', domain: '127.0.0.1' },
          { name: 'consent', value: 'true', domain: '127.0.0.1' },
          { name: 'tk', value: 'a1b', domain: '127.0.0.1' },
        ],
        { navigate: false },
      );
      const { cookies } = await readSession(app);
      vexpect(cookies.map((c) => `${c.name}=${c.value}`).sort()).toEqual([
        'consent=true',
        'sid=7',
        'tk=a1b',
      ]);
      // Console output of the cookies a driver returns.
      const shown = inspect(cookies, { breakLength: Infinity });
      vexpect(shown).not.toMatch(/'7'|'true'|'a1b'/);
      vexpect(shown).toContain("value: '***'");
      // A failing assertion on them is masked by the runner (cli.test.ts checks the reports).
      // name=value text in free output, and the same words elsewhere.
      vexpect(maskSecrets('cookie: sid=7; consent=true; tk=a1b')).toBe(
        'cookie: sid=***; consent=***; tk=***',
      );
      vexpect(maskSecrets('expected true, got 7 (a1b)')).toBe('expected true, got 7 (a1b)');
    }, 30_000);

    it('hands a UI login to API calls', async () => {
      const { app, api } = await open();
      vexpect((await api.get('/api/me')).status).toBe(401);
      await app.navigate('/ui-login');
      vexpect(importSession(api, await readSession(app))).toBe(1);
      const me = await api.get('/api/me');
      vexpect(me.status).toBe(200);
      vexpect(me.json()).toEqual({ user: 'grace' });
    }, 30_000);
  },
);
