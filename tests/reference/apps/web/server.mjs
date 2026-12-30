// @ts-check
/* global Buffer, URL, URLSearchParams, clearTimeout, console, process, setTimeout */
/**
 * Reference web app server (P1-48): serves `public/` on two local origins, with a few JSON
 * endpoints (sign-in, orders, upload echo) and downloads. Node built-ins only; no internet.
 *
 * Origin A is `http://127.0.0.1:<port>` and origin B is `http://localhost:<port>`: different
 * hosts make them different sites, so Chromium puts B's frames in their own process (out-of-
 * process iframes), which is the case the frame tests need. See README.md for the pages and
 * their `data-testid` contract.
 *
 * Run it by hand with `node tests/reference/apps/web/server.mjs [--port-a N] [--port-b N]
 * [--api-origin URL] [--orders-path PATH]`.
 */
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Directory of the static pages. */
export const PUBLIC_DIR = fileURLToPath(new URL('./public/', import.meta.url));

/** The one account the sign-in page accepts. Test data, not a secret. */
export const TEST_USER = Object.freeze({ username: 'prism', password: 'prism-pass' });

/** Name of the session cookie the sign-in endpoint sets. */
export const SESSION_COOKIE = 'prism_session';

/** Contents of `/download/report.csv`, whose name and size the download tests check. */
export const REPORT_CSV = 'id,item,quantity\n1001,Blue mug,2\n1002,Notebook,1\n1003,Desk lamp,1\n';

/** Largest body the upload endpoint reads, and the largest `/download/large.bin` size. */
export const MAX_BYTES = 16 * 1024 * 1024;

/** Longest delay `?delay=` and `?ms=` accept, so a typo cannot hang a test run. */
export const MAX_DELAY_MS = 10_000;

/**
 * @typedef {object} Order
 * @property {number} id
 * @property {string} item
 * @property {number} quantity
 * @property {string} status
 */

/** @returns {Order[]} The orders every server starts with. */
export function initialOrders() {
  return [
    { id: 1001, item: 'Blue mug', quantity: 2, status: 'shipped' },
    { id: 1002, item: 'Notebook', quantity: 1, status: 'processing' },
    { id: 1003, item: 'Desk lamp', quantity: 1, status: 'delivered' },
  ];
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/**
 * @typedef {object} ReferenceWebAppOptions
 * @property {string} [host] Address both origins listen on. Default `127.0.0.1`; origin B also
 *   listens on `::1` where the machine has it, because browsers may resolve `localhost` to it.
 * @property {number} [portA] Port of origin A. Default: a free port.
 * @property {number} [portB] Port of origin B. Default: a free port.
 * @property {string} [hostnameA] Host name in origin A's URLs. Default `127.0.0.1`.
 * @property {string} [hostnameB] Host name in origin B's URLs. Default `localhost`. An Android
 *   emulator reaches the host only as `10.0.2.2`, so it sets both host names to that and the
 *   origins differ by port only.
 * @property {string} [apiOrigin] Origin of the reference API server (P1-47), where the orders
 *   page reads `GET <apiOrigin><ordersPath>` with credentials. Default: this server's own
 *   `/api/orders`, which needs the web app's sign-in.
 * @property {string} [ordersPath] Path of the API server's order list. Default `/orders`.
 */

/**
 * @typedef {object} ReferenceWebApp
 * @property {string} originA Origin A, for example `http://127.0.0.1:41234`.
 * @property {string} originB Origin B, for example `http://localhost:41235`.
 * @property {string | undefined} apiOrigin The API origin the orders page uses, if one was set.
 * @property {(path?: string, origin?: 'a' | 'b') => string} url A page's URL on origin A
 *   (default) or B, for example `app.url('/frames.html')`.
 * @property {() => Promise<void>} close Stops both origins and ends open connections.
 */

/**
 * Starts the reference web app on two local origins.
 *
 * @example
 * ```ts
 * import { startReferenceWebApp } from './server.mjs';
 *
 * const app = await startReferenceWebApp();
 * await session.navigate(app.url('/sign-in.html'));
 * await app.close();
 * ```
 *
 * @param {ReferenceWebAppOptions} [options]
 * @returns {Promise<ReferenceWebApp>}
 */
export async function startReferenceWebApp(options = {}) {
  const host = options.host ?? '127.0.0.1';
  const hostnameA = options.hostnameA ?? '127.0.0.1';
  const hostnameB = options.hostnameB ?? 'localhost';
  const apiOrigin = options.apiOrigin?.replace(/\/+$/, '');
  if (apiOrigin !== undefined && !/^https?:\/\/[^/]+$/.test(apiOrigin)) {
    throw new TypeError(
      `apiOrigin must be an origin such as http://127.0.0.1:8080, not ${apiOrigin}`,
    );
  }
  const ordersPath = options.ordersPath ?? '/orders';
  if (!ordersPath.startsWith('/') || ordersPath.startsWith('//')) {
    throw new TypeError(`ordersPath must be a path such as /orders, not ${ordersPath}`);
  }
  /** @type {State} */
  const state = {
    originA: '',
    originB: '',
    apiOrigin,
    ordersPath,
    sessions: new Map(),
    orders: initialOrders(),
    nextOrderId: 1004,
    waits: new Map(),
  };
  const handler = (
    /** @type {import('node:http').IncomingMessage} */ req,
    /** @type {import('node:http').ServerResponse} */ res,
  ) => {
    handle(state, req, res).catch((/** @type {unknown} */ err) => {
      if (res.headersSent || res.destroyed) res.destroy();
      else if (err instanceof BodyTooLargeError) {
        // The rest of the body is not read: the connection closes after this answer.
        sendJson(res, 413, { error: err.message }, { connection: 'close' });
      } else sendJson(res, 500, { error: String(err) });
    });
  };
  /** @type {import('node:http').Server[]} */
  const servers = [];
  try {
    const a = await listen(handler, options.portA ?? 0, host);
    servers.push(a);
    state.originA = `http://${hostnameA}:${String(portOf(a))}`;
    // Origin B also listens on ::1 when it is reached as localhost on the default address:
    // browsers resolve localhost to ::1 as well as 127.0.0.1, and another process on ::1 with
    // the same port would answer in our place. A random port that is taken on ::1 is retried.
    const dualStack = options.host === undefined && hostnameB === 'localhost';
    for (let attempt = 0; ; attempt += 1) {
      const b = await listen(handler, options.portB ?? 0, host);
      if (!dualStack) {
        servers.push(b);
        break;
      }
      const port = portOf(b);
      try {
        servers.push(await listen(handler, port, '::1'), b);
        break;
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err).code;
        if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') {
          servers.push(b); // no IPv6 loopback on this machine
          break;
        }
        await closeServer(b);
        if (code !== 'EADDRINUSE' || options.portB !== undefined || attempt >= 4) throw err;
      }
    }
    state.originB = `http://${hostnameB}:${String(portOf(/** @type {import('node:http').Server} */ (servers.at(-1))))}`;
  } catch (err) {
    await Promise.all(servers.map(closeServer));
    throw err;
  }
  /** @type {Promise<void> | undefined} */
  let closing;
  return {
    originA: state.originA,
    originB: state.originB,
    apiOrigin,
    url: (path = '/', origin = 'a') =>
      `${origin === 'b' ? state.originB : state.originA}${path.startsWith('/') ? '' : '/'}${path}`,
    close: () => {
      if (closing === undefined) {
        // Pending ?delay= and ?ms= waits end now, so no timer outlives the server; their
        // requests are dropped with the connections.
        for (const [timer, resolveWait] of state.waits) {
          clearTimeout(timer);
          resolveWait(false);
        }
        state.waits.clear();
        closing = Promise.all(servers.map(closeServer)).then(() => undefined);
      }
      return closing;
    },
  };
}

/**
 * @typedef {object} State
 * @property {string} originA
 * @property {string} originB
 * @property {string | undefined} apiOrigin
 * @property {string} ordersPath
 * @property {Map<string, string>} sessions Session token to user name.
 * @property {Order[]} orders
 * @property {number} nextOrderId
 * @property {Map<ReturnType<typeof setTimeout>, (completed: boolean) => void>} waits Pending
 *   `?delay=` and `?ms=` waits; `close()` ends them.
 */

/**
 * @param {import('node:http').RequestListener} handler
 * @param {number} port
 * @param {string} host
 * @returns {Promise<import('node:http').Server>}
 */
function listen(handler, port, host) {
  const server = createServer(handler);
  // Keep-alive sockets would hold close() open; the app is local, so reconnecting is cheap.
  server.keepAliveTimeout = 1_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

/** @param {import('node:http').Server} server */
function portOf(server) {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server is not listening');
  return address.port;
}

/** @param {import('node:http').Server} server @returns {Promise<void>} */
function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/**
 * @param {State} state
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
async function handle(state, req, res) {
  const url = new URL(req.url ?? '/', 'http://reference.invalid');
  const path = url.pathname;
  const method = req.method ?? 'GET';

  if (path === '/config.js') {
    const config = {
      originA: state.originA,
      originB: state.originB,
      apiOrigin: state.apiOrigin ?? null,
      ordersPath: state.ordersPath,
    };
    send(
      res,
      200,
      CONTENT_TYPES['.js'],
      `window.PRISM_REF = Object.freeze(${JSON.stringify(config)});\n`,
    );
    return;
  }
  if (path.startsWith('/api/')) {
    await handleApi(state, req, res, url, method);
    return;
  }
  if (path.startsWith('/download/')) {
    await handleDownload(state, res, url);
    return;
  }
  if (method !== 'GET' && method !== 'HEAD') {
    sendJson(res, 405, { error: `${method} not allowed` });
    return;
  }
  await serveStatic(req, res, path === '/' ? '/index.html' : path);
}

/**
 * @param {State} state
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {URL} url
 * @param {string} method
 */
async function handleApi(state, req, res, url, method) {
  const route = `${method} ${url.pathname}`;
  const user = currentUser(state, req);
  switch (route) {
    case 'POST /api/sign-in': {
      const body = await readForm(req);
      if (body.username === TEST_USER.username && body.password === TEST_USER.password) {
        const token = randomBytes(16).toString('hex');
        state.sessions.set(token, body.username);
        sendJson(
          res,
          200,
          { user: body.username },
          {
            'set-cookie': `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`,
          },
        );
      } else {
        sendJson(res, 401, { error: 'Wrong user name or password' });
      }
      return;
    }
    case 'POST /api/sign-out': {
      const token = cookies(req)[SESSION_COOKIE];
      if (token !== undefined) state.sessions.delete(token);
      sendJson(
        res,
        200,
        { user: null },
        {
          'set-cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
        },
      );
      return;
    }
    case 'GET /api/session':
      if (user === undefined) sendJson(res, 401, { error: 'Not signed in' });
      else sendJson(res, 200, { user });
      return;
    case 'GET /api/orders': {
      if (!(await delay(state, res, url))) return;
      if (url.searchParams.get('fail') === '1') {
        sendJson(res, 500, { error: 'The order service failed (requested with fail=1)' });
      } else if (user === undefined) {
        sendJson(res, 401, { error: 'Not signed in' });
      } else {
        sendJson(res, 200, { orders: url.searchParams.get('empty') === '1' ? [] : state.orders });
      }
      return;
    }
    case 'POST /api/orders': {
      if (user === undefined) {
        sendJson(res, 401, { error: 'Not signed in' });
        return;
      }
      const body = await readForm(req);
      const quantity = Number(body.quantity ?? '1');
      if (
        typeof body.item !== 'string' ||
        body.item === '' ||
        !Number.isInteger(quantity) ||
        quantity < 1
      ) {
        sendJson(res, 400, {
          error: 'item (text) and quantity (whole number, at least 1) are required',
        });
        return;
      }
      const order = { id: state.nextOrderId++, item: body.item, quantity, status: 'processing' };
      state.orders.push(order);
      sendJson(res, 201, order);
      return;
    }
    case 'POST /api/upload': {
      const files = await readMultipartFiles(req);
      sendJson(res, 200, { files });
      return;
    }
    default:
      sendJson(res, 404, { error: `No route ${route}` });
  }
}

/**
 * @param {State} state
 * @param {import('node:http').ServerResponse} res
 * @param {URL} url
 */
async function handleDownload(state, res, url) {
  const name = url.pathname.slice('/download/'.length);
  switch (name) {
    case 'report.csv':
      send(res, 200, CONTENT_TYPES['.csv'], REPORT_CSV, {
        'content-disposition': 'attachment; filename="report.csv"',
      });
      return;
    case 'large.bin': {
      const size = Number(url.searchParams.get('size') ?? String(1024 * 1024));
      if (!Number.isInteger(size) || size < 0 || size > MAX_BYTES) {
        sendJson(res, 400, { error: `size must be a whole number from 0 to ${String(MAX_BYTES)}` });
        return;
      }
      send(res, 200, 'application/octet-stream', patternBytes(size), {
        'content-disposition': 'attachment; filename="large.bin"',
      });
      return;
    }
    case 'slow.txt':
      if (!(await delay(state, res, url, 'ms'))) return;
      send(res, 200, CONTENT_TYPES['.txt'], 'This download was slow on purpose.\n', {
        'content-disposition': 'attachment; filename="slow.txt"',
      });
      return;
    case 'unicode.txt':
      // A name outside ASCII, sent the RFC 6266 way: plain fallback, then UTF-8.
      send(res, 200, CONTENT_TYPES['.txt'], 'Prism résumé\n', {
        'content-disposition': `attachment; filename="resume.txt"; filename*=UTF-8''${encodeURIComponent('résumé.txt')}`,
      });
      return;
    default:
      sendJson(res, 404, { error: `No download ${name}` });
  }
}

/**
 * Bytes `0, 1, …, 255, 0, 1, …`: a download whose content a test can check without a fixture.
 *
 * @param {number} size
 */
export function patternBytes(size) {
  const bytes = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i += 1) bytes[i] = i & 0xff;
  return bytes;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} path
 */
async function serveStatic(req, res, path) {
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    sendJson(res, 400, { error: 'Bad path' });
    return;
  }
  const file = normalize(join(PUBLIC_DIR, decoded));
  if (
    decoded.includes('\0') ||
    !file.startsWith(PUBLIC_DIR.endsWith(sep) ? PUBLIC_DIR : PUBLIC_DIR + sep)
  ) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  const type = /** @type {Record<string, string | undefined>} */ (CONTENT_TYPES)[extname(file)];
  const info = await stat(file).catch(() => undefined);
  if (type === undefined || info === undefined || !info.isFile()) {
    sendJson(res, 404, { error: `Not found: ${path}` });
    return;
  }
  const body = await readFile(file);
  send(res, 200, type, req.method === 'HEAD' ? '' : body, {
    'content-length': String(body.length),
  });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} type
 * @param {string | Buffer} body
 * @param {Record<string, string>} [headers]
 */
function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
  res.end(body);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} value
 * @param {Record<string, string>} [headers]
 */
function sendJson(res, status, value, headers = {}) {
  send(res, status, CONTENT_TYPES['.json'], JSON.stringify(value), headers);
}

/**
 * Waits for `?<param>=<ms>`, at most {@link MAX_DELAY_MS}. The wait ends early when the client
 * goes away or the server closes; the timer never keeps the process alive.
 *
 * @param {State} state
 * @param {import('node:http').ServerResponse} res
 * @param {URL} url
 * @param {string} [param]
 * @returns {Promise<boolean>} Whether to answer: `false` when the wait was cut short.
 */
function delay(state, res, url, param = 'delay') {
  const ms = Math.min(Number(url.searchParams.get(param) ?? '0') || 0, MAX_DELAY_MS);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.waits.delete(timer);
      resolve(!res.destroyed);
    }, ms);
    timer.unref();
    state.waits.set(timer, resolve);
    res.once('close', () => {
      if (state.waits.delete(timer)) {
        clearTimeout(timer);
        resolve(false);
      }
    });
  });
}

/** @param {import('node:http').IncomingMessage} req @returns {Record<string, string>} */
function cookies(req) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

/** @param {State} state @param {import('node:http').IncomingMessage} req */
function currentUser(state, req) {
  const token = cookies(req)[SESSION_COOKIE];
  return token === undefined ? undefined : state.sessions.get(token);
}

/** A request body over {@link MAX_BYTES}: answered with 413. */
class BodyTooLargeError extends Error {
  constructor() {
    super(`The request body is over ${String(MAX_BYTES)} bytes.`);
    this.name = 'BodyTooLargeError';
  }
}

/**
 * Reads the whole request body, up to {@link MAX_BYTES}. Past that it stops keeping the body
 * and rejects with {@link BodyTooLargeError}.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        // Stop keeping it; the rest is drained so the 413 can be sent, then the connection
        // closes.
        req.off('data', onData);
        req.resume();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.once('end', () => resolve(Buffer.concat(chunks)));
    req.once('error', reject);
  });
}

/**
 * A JSON or URL-encoded body as string fields.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, string | undefined>>}
 */
async function readForm(req) {
  const text = (await readBody(req)).toString('utf8');
  if ((req.headers['content-type'] ?? '').includes('application/json')) {
    try {
      const value = /** @type {unknown} */ (JSON.parse(text));
      if (typeof value !== 'object' || value === null) return {};
      /** @type {Record<string, string>} */
      const out = {};
      for (const [key, field] of Object.entries(value)) {
        if (typeof field === 'string' || typeof field === 'number') out[key] = String(field);
      }
      return out;
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/**
 * @typedef {object} UploadedFile
 * @property {string} field Form field name.
 * @property {string} name File name the browser sent.
 * @property {number} size Bytes received.
 * @property {string} type Content type the browser sent.
 */

/**
 * The files of a `multipart/form-data` body: field, name, size and type of each.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<UploadedFile[]>}
 */
async function readMultipartFiles(req) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(req.headers['content-type'] ?? '');
  const boundary = match?.[1] ?? match?.[2];
  if (boundary === undefined) throw new Error('expected a multipart/form-data body');
  return parseMultipartFiles(await readBody(req), boundary);
}

/**
 * Splits a multipart body on its boundary and reports each part that has a file name.
 *
 * @param {Buffer} body
 * @param {string} boundary
 * @returns {UploadedFile[]}
 */
export function parseMultipartFiles(body, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  /** @type {UploadedFile[]} */
  const files = [];
  let start = body.indexOf(delimiter);
  while (start !== -1) {
    const partStart = start + delimiter.length;
    if (body.subarray(partStart, partStart + 2).toString() === '--') break;
    const next = body.indexOf(delimiter, partStart);
    if (next === -1) break;
    // Part: CRLF, headers, CRLF CRLF, content, CRLF, then the next delimiter.
    const part = body.subarray(partStart + 2, next - 2);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      const disposition = /content-disposition:([^\r\n]*)/i.exec(headers)?.[1] ?? '';
      const filename = /filename="([^"]*)"/i.exec(disposition)?.[1];
      if (filename !== undefined && filename !== '') {
        files.push({
          field: /\bname="([^"]*)"/i.exec(disposition)?.[1] ?? '',
          name: filename,
          size: part.length - headerEnd - 4,
          type: /content-type:\s*([^\r\n]*)/i.exec(headers)?.[1]?.trim() ?? '',
        });
      }
    }
    start = next;
  }
  return files;
}

// Started directly: serve until Ctrl+C.
if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === normalize(process.argv[1])
) {
  /** @param {string} flag */
  const arg = (flag) => {
    const i = process.argv.indexOf(flag);
    return i === -1 ? undefined : process.argv[i + 1];
  };
  const portA = arg('--port-a');
  const portB = arg('--port-b');
  const app = await startReferenceWebApp({
    ...(portA === undefined ? {} : { portA: Number(portA) }),
    ...(portB === undefined ? {} : { portB: Number(portB) }),
    ...(arg('--api-origin') === undefined ? {} : { apiOrigin: arg('--api-origin') }),
    ...(arg('--orders-path') === undefined ? {} : { ordersPath: arg('--orders-path') }),
  });
  console.log(`Reference web app\n  origin A: ${app.originA}/\n  origin B: ${app.originB}/`);
  process.once('SIGINT', () => void app.close());
  process.once('SIGTERM', () => void app.close());
}
