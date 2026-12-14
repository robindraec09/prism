/**
 * Session sharing between the `api` client and a real browser (API-8, P0-25b): an API login
 * signs the app in with `app.signInWith(api.session)`, and a UI login is read back with
 * `readSession(app)` for API calls. Skipped without a browser, except in CI or with
 * PRISM_REQUIRE_BROWSER=1, like the @prismtest/web integration tests.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { findChromium } from '@prismtest/web';
import { afterAll, afterEach, beforeAll, describe, expect as vexpect, it } from 'vitest';

import { createApiClient, importSession, readSession, type ApiClient } from './api.js';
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
