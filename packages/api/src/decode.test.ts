import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import zlib from 'node:zlib';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { decodingsFor, SUPPORTED_CODINGS } from './decode.js';
import {
  createHttpClient,
  HttpBodyTooLargeError,
  HttpRequestError,
  type HttpClient,
  type RequestMetrics,
} from './index.js';
import { startHandlerServer, type HandlerServer } from './test-utils/server.js';

const TEXT = 'hello compressed world '.repeat(200);
const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer })
  .zstdCompressSync;

function encode(coding: string, data: Buffer): Buffer {
  switch (coding) {
    case 'gzip':
      return zlib.gzipSync(data);
    case 'deflate':
      return zlib.deflateSync(data);
    case 'deflate-raw':
      return zlib.deflateRawSync(data);
    case 'br':
      return zlib.brotliCompressSync(data);
    case 'zstd':
      return (zstdCompress as (b: Buffer) => Buffer)(data);
    default:
      throw new Error(coding);
  }
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: HandlerServer;
let handler: Handler = (_req, res) => res.end();
let api: HttpClient;
/** Resolves when the server side of the next connection closes. */
let serverSocketClosed: Promise<void> = Promise.resolve();

beforeAll(async () => {
  server = await startHandlerServer((req, res) => {
    handler(req, res);
  });
  api = createHttpClient({ baseURL: server.url });
});

afterAll(async () => {
  await api.close();
  await server.close();
});

afterEach(() => {
  handler = (_req, res) => res.end();
});

function respond(body: Buffer, headers: http.OutgoingHttpHeaders, status = 200): void {
  handler = (req, res) => {
    req.resume();
    res.writeHead(status, headers);
    res.end(body);
  };
}

function trackClose(socket: Socket): void {
  serverSocketClosed = new Promise((resolve) => socket.once('close', () => resolve()));
}

async function failure(promise: Promise<unknown>): Promise<HttpRequestError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(HttpRequestError);
    return err as HttpRequestError;
  }
  throw new Error('expected the request to fail');
}

describe('decompression', () => {
  it('sends accept-encoding with the supported codings by default', async () => {
    let seen: string | undefined;
    handler = (req, res) => {
      seen = req.headers['accept-encoding'];
      res.end();
    };
    await api.get('/');
    expect(seen).toBe(SUPPORTED_CODINGS.join(', '));
    expect(seen).toMatch(/^gzip, deflate, br/);
  });

  const codings = ['gzip', 'deflate', 'deflate-raw', 'br', ...(zstdCompress ? ['zstd'] : [])];
  it.each(codings)('decodes %s', async (coding) => {
    const wire = encode(coding, Buffer.from(TEXT));
    respond(wire, {
      'content-encoding': coding === 'deflate-raw' ? 'deflate' : coding,
      'content-length': wire.length,
      'content-type': 'text/plain',
    });
    const res = await api.get('/');
    expect(res.text()).toBe(TEXT);
    // Headers stay as sent: content-length describes the encoded body.
    expect(res.header('content-encoding')).toBe(coding === 'deflate-raw' ? 'deflate' : coding);
    expect(res.header('content-length')).toBe(String(wire.length));
    expect(res.encodedBodySize).toBe(wire.length);
    expect(res.body.length).toBe(Buffer.byteLength(TEXT));
    expect(res.timings.decode).toBeGreaterThanOrEqual(0);
    expect(res.timings.total).toBeGreaterThanOrEqual(
      res.timings.ttfb + res.timings.receive + res.timings.decode - 0.001,
    );
  });

  it('decodes several codings in reverse order of application', async () => {
    const wire = zlib.brotliCompressSync(zlib.gzipSync(Buffer.from(TEXT)));
    respond(wire, { 'content-encoding': 'gzip, br' });
    const res = await api.get('/');
    expect(res.text()).toBe(TEXT);
  });

  it('decodes a chunked compressed body that arrives in many pieces', async () => {
    const wire = zlib.gzipSync(Buffer.from(TEXT.repeat(50)));
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      let offset = 0;
      const writeNext = (): void => {
        if (offset >= wire.length) {
          res.end();
          return;
        }
        res.write(wire.subarray(offset, offset + 97), writeNext);
        offset += 97;
      };
      writeNext();
    };
    const res = await api.get('/');
    expect(res.text()).toBe(TEXT.repeat(50));
    expect(res.encodedBodySize).toBe(wire.length);
  });

  it('returns bodies with an unknown coding as received', async () => {
    respond(Buffer.from('raw'), { 'content-encoding': 'compress' });
    const res = await api.get('/');
    expect(res.text()).toBe('raw');
  });

  it('handles empty compressed bodies, HEAD and 204', async () => {
    respond(Buffer.alloc(0), { 'content-encoding': 'gzip', 'content-length': 0 });
    expect((await api.get('/')).body.length).toBe(0);
    respond(Buffer.alloc(0), { 'content-encoding': 'gzip' }, 204);
    expect((await api.get('/')).status).toBe(204);
    respond(Buffer.alloc(0), { 'content-encoding': 'gzip', 'content-length': 1234 });
    expect((await api.head('/')).status).toBe(200);
  });

  it('with decompress: false sends no accept-encoding and returns raw bytes', async () => {
    const wire = zlib.gzipSync(Buffer.from(TEXT));
    let seen: string | undefined = 'unset';
    handler = (req, res) => {
      seen = req.headers['accept-encoding'];
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(wire);
    };
    const res = await api.get('/', { decompress: false });
    expect(seen).toBeUndefined();
    expect(res.body.equals(wire)).toBe(true);

    const raw = createHttpClient({ baseURL: server.url, decompress: false });
    seen = 'unset';
    expect((await raw.get('/')).body.equals(wire)).toBe(true);
    expect(seen).toBeUndefined();
    // Turned back on per request, and for a client made with extend().
    expect((await raw.get('/', { decompress: true })).text()).toBe(TEXT);
    expect(seen).toBe(SUPPORTED_CODINGS.join(', '));
    seen = 'unset';
    await api.extend({ decompress: false }).get('/');
    expect(seen).toBeUndefined();
    await raw.close();
  });

  it('keeps an accept-encoding header the user set', async () => {
    let seen: string | undefined;
    handler = (req, res) => {
      seen = req.headers['accept-encoding'];
      res.end();
    };
    await api.get('/', { headers: { 'Accept-Encoding': 'br' } });
    expect(seen).toBe('br');
    await api.get('/', { headers: { 'accept-encoding': undefined } });
    expect(seen).toBeUndefined();
  });

  it('fails with DECOMPRESSION on corrupt gzip and reports the status in metrics', async () => {
    const records: RequestMetrics[] = [];
    respond(Buffer.from('this is not gzip at all'), { 'content-encoding': 'gzip' });
    const err = await failure(
      api.extend({ onMetrics: (m) => records.push(m) }).get('/', { query: { token: 'secret' } }),
    );
    expect(err.code).toBe('DECOMPRESSION');
    expect(err.message).toMatch(/answered 200 with a gzip body that could not be decompressed/);
    expect(err.message).toMatch(/decompress: false/);
    expect(err.message).not.toContain('secret');
    expect(records).toHaveLength(1);
    expect(records[0]?.status).toBe(200);
    expect(records[0]?.error?.code).toBe('DECOMPRESSION');
    expect(records[0]?.encodedBodySize).toBe(23);
  });

  it('fails with DECOMPRESSION on a truncated gzip stream in a complete response', async () => {
    const wire = zlib.gzipSync(Buffer.from(TEXT));
    respond(wire.subarray(0, wire.length - 10), { 'content-encoding': 'gzip' });
    const err = await failure(api.get('/'));
    expect(err.code).toBe('DECOMPRESSION');
  });

  it('fails with NETWORK when the server closes before the compressed body is complete', async () => {
    const wire = zlib.gzipSync(Buffer.from(TEXT));
    handler = (_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': wire.length });
      res.write(wire.subarray(0, 20), () => res.socket?.destroy());
    };
    const err = await failure(api.get('/'));
    expect(err.code).toBe('NETWORK');
  });

  it('parses the deflate format from the first bytes', () => {
    expect(decodingsFor('gzip')).toEqual(['gzip']);
    expect(decodingsFor('identity')).toBeUndefined();
    expect(decodingsFor('gzip, identity, br')).toEqual(['br', 'gzip']);
    expect(decodingsFor('GZIP')).toEqual(['gzip']);
    expect(decodingsFor('gzip, compress')).toBeUndefined();
    expect(decodingsFor(undefined)).toBeUndefined();
  });
});

describe('maxBodySize', () => {
  it('accepts a body at the limit', async () => {
    respond(Buffer.alloc(100, 0x61), { 'content-length': 100 });
    const res = await api.get('/', { maxBodySize: 100 });
    expect(res.body.length).toBe(100);
  });

  it('fails at once when content-length is over the limit, and destroys the connection', async () => {
    handler = (req, res) => {
      trackClose(req.socket);
      res.writeHead(200, { 'content-length': 1_000_000 });
      res.write(Buffer.alloc(1000));
      // Never ends: the client must not wait for the rest.
    };
    const agent = new http.Agent({ keepAlive: true });
    const client = createHttpClient({ baseURL: server.url, agents: { http: agent } });
    const err = await failure(client.get('/big', { maxBodySize: 1000 }));
    expect(err).toBeInstanceOf(HttpBodyTooLargeError);
    expect(err.code).toBe('BODY_TOO_LARGE');
    const tooLarge = err as HttpBodyTooLargeError;
    expect(tooLarge.limit).toBe(1000);
    expect(tooLarge.received).toBe(1_000_000);
    expect(tooLarge.status).toBe(200);
    expect(err.message).toMatch(
      /of 1000000 bytes \(content-length\), over the maxBodySize limit of 1000 bytes/,
    );
    expect(err.message).toMatch(/responseBody: 'discard'/);
    await serverSocketClosed;
    expect(Object.keys(agent.sockets)).toHaveLength(0);
    expect(Object.keys(agent.freeSockets)).toHaveLength(0);
    agent.destroy();
  });

  it('fails while reading a chunked body that grows over the limit', async () => {
    handler = (req, res) => {
      trackClose(req.socket);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      // Stop on the first write error. Once the client resets the connection, Node 26
      // calls each write callback with ECONNRESET while `res.destroyed` stays false, so
      // checking `destroyed` alone would loop forever on next ticks and starve the event
      // loop (Node 22 drops the callbacks instead).
      const writeMore = (err?: Error | null): void => {
        if (err == null && !res.destroyed) res.write(Buffer.alloc(16 * 1024), writeMore);
      };
      writeMore();
    };
    const records: RequestMetrics[] = [];
    const err = await failure(
      api.extend({ onMetrics: (m) => records.push(m) }).get('/', { maxBodySize: 100_000 }),
    );
    expect(err).toBeInstanceOf(HttpBodyTooLargeError);
    expect((err as HttpBodyTooLargeError).received).toBeGreaterThan(100_000);
    expect(err.message).toMatch(/of more than 100000 bytes/);
    expect(records[0]?.status).toBe(200);
    expect(records[0]?.error?.code).toBe('BODY_TOO_LARGE');
    await serverSocketClosed;
  });

  it('applies the limit to the decompressed size (compression bomb)', async () => {
    const wire = zlib.gzipSync(Buffer.alloc(50 * 1024 * 1024));
    expect(wire.length).toBeLessThan(100_000);
    respond(wire, { 'content-encoding': 'gzip', 'content-length': wire.length });
    const err = await failure(api.get('/', { maxBodySize: 1024 * 1024 }));
    expect(err.code).toBe('BODY_TOO_LARGE');
    expect((err as HttpBodyTooLargeError).received).toBeGreaterThan(1024 * 1024);
    expect((err as HttpBodyTooLargeError).received).toBeLessThan(50 * 1024 * 1024);
  });

  it('allows HEAD with a large content-length, and uses the client default', async () => {
    respond(Buffer.alloc(0), { 'content-length': 10_000_000 });
    const limited = createHttpClient({ baseURL: server.url, maxBodySize: 10 });
    expect((await limited.head('/')).status).toBe(200);
    respond(Buffer.alloc(11), {});
    expect((await failure(limited.get('/'))).code).toBe('BODY_TOO_LARGE');
    // 0 turns the client limit off for one request.
    expect((await limited.get('/', { maxBodySize: 0 })).body.length).toBe(11);
    await limited.close();
  });

  it('keeps working on a new connection after a body was too large', async () => {
    respond(Buffer.alloc(5000), {});
    await failure(api.get('/', { maxBodySize: 10 }));
    respond(Buffer.from('ok'), {});
    expect((await api.get('/')).text()).toBe('ok');
  });

  it('rejects invalid limits', async () => {
    expect(() => createHttpClient({ maxBodySize: -1 })).toThrow(RangeError);
    await expect(api.get('/', { maxBodySize: 1.5 })).rejects.toThrow(
      /maxBodySize must be an integer/,
    );
  });
});

describe('discard mode', () => {
  it('counts the body without keeping it and reuses the connection', async () => {
    respond(Buffer.alloc(300_000, 0x61), { 'content-type': 'text/plain' });
    const records: RequestMetrics[] = [];
    const load = createHttpClient({
      baseURL: server.url,
      responseBody: 'discard',
      onMetrics: (m) => records.push(m),
    });
    const first = await load.get('/');
    const second = await load.get('/');
    expect(first.status).toBe(200);
    expect(first.body.length).toBe(0);
    expect(first.bodyDiscarded).toBe(true);
    expect(first.encodedBodySize).toBe(300_000);
    expect(records.map((m) => m.encodedBodySize)).toEqual([300_000, 300_000]);
    expect(records[1]?.socketReused).toBe(true);
    expect(second.encodedBodySize).toBe(300_000);
    expect(() => first.text()).toThrow(/was discarded.*responseBody: 'buffer'/);
    expect(() => first.json()).toThrow(TypeError);
    expect(JSON.parse(JSON.stringify(first))).toMatchObject({
      bodyBytes: 0,
      encodedBodySize: 300_000,
      bodyDiscarded: true,
    });
    // Back to buffering for one request.
    expect((await load.get('/', { responseBody: 'buffer' })).body.length).toBe(300_000);
    await load.close();
  });

  it('counts compressed bytes without decompressing, and ignores corrupt data', async () => {
    let seen: string | undefined;
    handler = (req, res) => {
      seen = req.headers['accept-encoding'];
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end('definitely not gzip');
    };
    const res = await api.get('/', { responseBody: 'discard' });
    expect(seen).toMatch(/gzip/);
    expect(res.encodedBodySize).toBe(19);
    expect(res.timings.decode).toBe(0);
  });

  it('still applies maxBodySize', async () => {
    respond(Buffer.alloc(2000), {});
    const err = await failure(api.get('/', { responseBody: 'discard', maxBodySize: 1000 }));
    expect(err.code).toBe('BODY_TOO_LARGE');
  });
});

describe('server closing early', () => {
  it('fails with NETWORK when the body is cut short', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': 1000 });
      res.write(Buffer.alloc(10), () => res.socket?.destroy());
    };
    const records: RequestMetrics[] = [];
    const err = await failure(api.extend({ onMetrics: (m) => records.push(m) }).get('/'));
    expect(err.code).toBe('NETWORK');
    expect(records[0]?.status).toBe(200);
    expect(records[0]?.encodedBodySize).toBe(10);
  });

  it('fails with NETWORK in discard mode too', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': 1000 });
      res.write(Buffer.alloc(10), () => res.socket?.destroy());
    };
    const err = await failure(api.get('/', { responseBody: 'discard' }));
    expect(err.code).toBe('NETWORK');
  });
});
