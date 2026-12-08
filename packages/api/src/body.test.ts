import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { encodeMultipart } from './body.js';
import { createHttpClient, HttpRequestError, type HttpClient, type StreamBody } from './index.js';
import { failure } from './test-utils/failure.js';
import { readRaw, startHandlerServer, type HandlerServer } from './test-utils/server.js';

interface Received {
  method: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

interface Part {
  headers: Record<string, string>;
  body: Buffer;
}

/** A small multipart/form-data parser for assertions (tests only). */
function parseMultipart(body: Buffer, contentType: string | undefined): Part[] {
  const boundary = /boundary=(.+)$/.exec(contentType ?? '')?.[1];
  if (boundary === undefined) throw new Error(`no boundary in ${String(contentType)}`);
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Part[] = [];
  let pos = body.indexOf(delimiter);
  for (;;) {
    const afterDelimiter = pos + delimiter.length;
    if (body.subarray(afterDelimiter, afterDelimiter + 2).toString() === '--') break;
    const headerEnd = body.indexOf('\r\n\r\n', afterDelimiter);
    const head = body.subarray(afterDelimiter + 2, headerEnd).toString('utf8');
    const next = body.indexOf(delimiter, headerEnd);
    const headers: Record<string, string> = {};
    for (const line of head.split('\r\n')) {
      const colon = line.indexOf(':');
      headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
    }
    parts.push({ headers, body: body.subarray(headerEnd + 4, next - 2) });
    pos = next;
  }
  expect(body.subarray(body.length - 2).toString()).toBe('\r\n');
  return parts;
}

/** A readable that makes `total` bytes on demand and records how many it produced. */
function lazySource(total: number, chunk = 64 * 1024): Readable & { produced: number } {
  let produced = 0;
  const stream = new Readable({
    read() {
      if (produced >= total) {
        this.push(null);
        return;
      }
      const size = Math.min(chunk, total - produced);
      produced += size;
      (stream as Readable & { produced: number }).produced = produced;
      this.push(Buffer.alloc(size, 0x62));
    },
  }) as Readable & { produced: number };
  stream.produced = 0;
  return stream;
}

let server: HandlerServer;
let api: HttpClient;
let lastRequest: Received | undefined;
let onRequest: ((req: IncomingMessage, res: ServerResponse) => void) | undefined;

beforeAll(async () => {
  server = await startHandlerServer((req, res) => {
    if (onRequest !== undefined) {
      onRequest(req, res);
      return;
    }
    // A request the client abandons on purpose (a failing upload) rejects here.
    readRaw(req).then(
      (body) => {
        lastRequest = { method: req.method ?? '', headers: req.headers, body };
        if (req.url?.startsWith('/307') === true) {
          res.writeHead(307, { location: '/echo' });
          res.end();
          return;
        }
        if (req.url?.startsWith('/303') === true) {
          res.writeHead(303, { location: '/echo' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`got ${body.length}`);
      },
      () => undefined,
    );
  });
  api = createHttpClient({ baseURL: server.url });
});

afterAll(async () => {
  await api.close();
  await server.close();
});

function received(): Received {
  if (lastRequest === undefined) throw new Error('no request received');
  return lastRequest;
}

describe('form bodies', () => {
  it('encodes fields as application/x-www-form-urlencoded', async () => {
    await api.post('/echo', {
      form: {
        grant_type: 'client_credentials',
        scope: ['read', 'write'],
        note: 'a b&c=d/é',
        skip: null,
      },
    });
    const req = received();
    expect(req.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(req.body.toString()).toBe(
      'grant_type=client_credentials&scope=read&scope=write&note=a+b%26c%3Dd%2F%C3%A9',
    );
    expect(req.headers['content-length']).toBe(String(req.body.length));
  });

  it('accepts URLSearchParams and keeps an explicit content type', async () => {
    await api.post('/echo', {
      form: new URLSearchParams([['a', '1']]),
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    });
    expect(received().headers['content-type']).toBe(
      'application/x-www-form-urlencoded;charset=UTF-8',
    );
    expect(received().body.toString()).toBe('a=1');
  });
});

describe('multipart bodies', () => {
  it('sends text fields and in-memory files with a content-length', async () => {
    const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0d, 0x0a]);
    await api.post('/echo', {
      multipart: {
        title: 'Q3 report ✓',
        count: 3,
        tags: ['a', 'b'],
        skipped: undefined,
        file: { data: pdf, filename: 'q3.pdf', contentType: 'application/pdf' },
        bytes: { data: new Uint8Array([1, 2, 3]) },
      },
    });
    const req = received();
    expect(req.headers['content-type']).toMatch(
      /^multipart\/form-data; boundary=----PrismFormBoundary[0-9a-f]{24}$/,
    );
    expect(req.headers['content-length']).toBe(String(req.body.length));
    expect(req.headers['transfer-encoding']).toBeUndefined();
    const parts = parseMultipart(req.body, req.headers['content-type']);
    expect(parts.map((p) => p.headers['content-disposition'])).toEqual([
      'form-data; name="title"',
      'form-data; name="count"',
      'form-data; name="tags"',
      'form-data; name="tags"',
      'form-data; name="file"; filename="q3.pdf"',
      'form-data; name="bytes"; filename="blob"',
    ]);
    expect(parts[0]?.body.toString('utf8')).toBe('Q3 report ✓');
    expect(parts[1]?.body.toString()).toBe('3');
    expect(parts[4]?.headers['content-type']).toBe('application/pdf');
    expect(parts[4]?.body.equals(pdf)).toBe(true);
    expect(parts[5]?.headers['content-type']).toBe('application/octet-stream');
    expect([...(parts[5]?.body ?? [])]).toEqual([1, 2, 3]);
  });

  it('escapes quotes and line breaks in names and file names', async () => {
    await api.post('/echo', {
      multipart: {
        'a"b\r\nX-Injected: 1': 'v',
        f: { data: Buffer.from('x'), filename: 'evil"\r\n.txt' },
      },
    });
    const req = received();
    const parts = parseMultipart(req.body, req.headers['content-type']);
    expect(parts[0]?.headers['content-disposition']).toBe(
      'form-data; name="a%22b%0D%0AX-Injected: 1"',
    );
    expect(parts[0]?.headers['x-injected']).toBeUndefined();
    expect(parts[1]?.headers['content-disposition']).toBe(
      'form-data; name="f"; filename="evil%22%0D%0A.txt"',
    );
  });

  it('refuses a file content type with a line break', async () => {
    await expect(
      api.post('/echo', {
        multipart: { f: { data: Buffer.from('x'), contentType: 'text/plain\r\nX-Evil: 1' } },
      }),
    ).rejects.toThrow(TypeError);
  });

  it('always sets its own content type with the boundary', async () => {
    await api.post('/echo', {
      multipart: { a: '1' },
      headers: { 'content-type': 'multipart/form-data' },
    });
    expect(received().headers['content-type']).toMatch(/boundary=/);
  });

  it('uses a new random boundary for every request', () => {
    const a = encodeMultipart({ a: '1' }).contentType;
    const b = encodeMultipart({ a: '1' }).contentType;
    expect(a).not.toBe(b);
  });

  it('draws another boundary when in-memory content contains it', () => {
    const boundaries = ['----PrismFormBoundaryAAA', '----PrismFormBoundaryBBB'];
    let calls = 0;
    const next = (): string => boundaries[calls++] ?? 'unexpected';
    const { body, contentType } = encodeMultipart(
      { text: 'line\r\n------PrismFormBoundaryAAA--\r\n' },
      next,
    );
    expect(calls).toBe(2);
    expect(contentType).toBe('multipart/form-data; boundary=----PrismFormBoundaryBBB');
    expect((body as Buffer).toString()).toContain('------PrismFormBoundaryAAA--');
  });

  it('streams a file with a declared size using content-length', async () => {
    const data = Buffer.alloc(200_000, 0x61);
    await api.post('/echo', {
      multipart: {
        note: 'n',
        file: {
          data: Readable.from([data.subarray(0, 1000), data.subarray(1000)]),
          filename: 'a.bin',
          size: data.length,
        },
      },
    });
    const req = received();
    expect(req.headers['content-length']).toBe(String(req.body.length));
    const parts = parseMultipart(req.body, req.headers['content-type']);
    expect(parts[1]?.body.equals(data)).toBe(true);
  });

  it('streams a file of unknown size with chunked encoding, for any method', async () => {
    await api.put('/echo', {
      multipart: { file: { data: Readable.from([Buffer.from('ab'), 'cd']), filename: 'x.txt' } },
      headers: { 'content-length': '999' },
    });
    const req = received();
    expect(req.method).toBe('PUT');
    expect(req.headers['transfer-encoding']).toBe('chunked');
    expect(req.headers['content-length']).toBeUndefined();
    expect(parseMultipart(req.body, req.headers['content-type'])[0]?.body.toString()).toBe('abcd');
  });

  it('streams large files without reading them ahead into memory', async () => {
    const total = 64 * 1024 * 1024;
    const source = lazySource(total);
    let producedAtFirstByte = -1;
    onRequest = (req, res) => {
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        if (producedAtFirstByte < 0) producedAtFirstByte = source.produced;
        size += chunk.length;
      });
      req.on('end', () => {
        res.end(String(size));
      });
    };
    try {
      const res = await api.post('/upload', {
        multipart: { file: { data: source, filename: 'big.bin', size: total } },
      });
      expect(Number(res.text())).toBeGreaterThan(total);
      // With backpressure only a few buffers are produced ahead of the socket.
      expect(producedAtFirstByte).toBeGreaterThan(0);
      expect(producedAtFirstByte).toBeLessThan(total / 4);
    } finally {
      onRequest = undefined;
    }
  });

  it('fails with REQUEST_BODY when a stream delivers more or fewer bytes than its size', async () => {
    const tooShort = await failure(
      api.post('/echo', {
        multipart: { f: { data: Readable.from([Buffer.from('abc')]), size: 10 } },
      }),
    );
    expect(tooShort).toBeInstanceOf(HttpRequestError);
    expect((tooShort as HttpRequestError).code).toBe('REQUEST_BODY');
    expect((tooShort as HttpRequestError).message).toMatch(
      /delivered 3 bytes, but its declared size is 10/,
    );

    const tooLong = await failure(
      api.post('/echo', {
        multipart: { f: { data: Readable.from([Buffer.from('abcdef')]), size: 2 } },
      }),
    );
    expect((tooLong as HttpRequestError).code).toBe('REQUEST_BODY');
    expect((tooLong as HttpRequestError).message).toMatch(/more than its declared size of 2/);
  });

  it('fails with REQUEST_BODY when the file stream errors', async () => {
    const broken = new Readable({
      read() {
        this.destroy(new Error('disk on fire'));
      },
    });
    const err = await failure(api.post('/echo', { multipart: { f: { data: broken } } }));
    expect(err.code).toBe('REQUEST_BODY');
    expect(err.message).toMatch(/disk on fire/);
  });

  it('cannot re-send a one-shot stream on a 307, but can with a stream factory', async () => {
    const err = await failure(
      api.post('/307', { multipart: { f: { data: Readable.from([Buffer.from('once')]) } } }),
    );
    expect(err.code).toBe('REQUEST_BODY');
    expect(err.message).toMatch(/read only once.*data: \(\) => createReadStream/s);

    let opened = 0;
    const res = await api.post('/307', {
      multipart: {
        f: {
          data: () => {
            opened++;
            return Readable.from([Buffer.from('again')]);
          },
          size: 5,
        },
      },
    });
    expect(res.status).toBe(200);
    expect(res.redirects).toHaveLength(1);
    expect(opened).toBe(2);
    expect(
      parseMultipart(received().body, received().headers['content-type'])[0]?.body.toString(),
    ).toBe('again');
  });

  it('drops a streamed body and its framing headers on a 303', async () => {
    const res = await api.post('/303', {
      multipart: { f: { data: Readable.from([Buffer.from('x')]) } },
    });
    expect(res.status).toBe(200);
    const req = received();
    expect(req.method).toBe('GET');
    expect(req.headers['transfer-encoding']).toBeUndefined();
    expect(req.headers['content-type']).toBeUndefined();
    expect(req.body.length).toBe(0);
  });

  it('stops uploading when the server answers early, and destroys the stream', async () => {
    const endless = lazySource(Number.MAX_SAFE_INTEGER);
    onRequest = (_req, res) => {
      res.writeHead(413, { 'content-type': 'text/plain' });
      res.end('too big');
    };
    try {
      const res = await api.post('/upload', { multipart: { f: { data: endless } } });
      expect(res.status).toBe(413);
      expect(res.text()).toBe('too big');
      expect(endless.destroyed).toBe(true);
    } finally {
      onRequest = undefined;
    }
  });

  it('fails with NETWORK and destroys the stream when the server closes during the upload', async () => {
    const endless = lazySource(Number.MAX_SAFE_INTEGER);
    onRequest = (req) => {
      req.once('data', () => req.socket.destroy());
    };
    try {
      const err = await failure(api.post('/upload', { multipart: { f: { data: endless } } }));
      expect(err).toBeInstanceOf(HttpRequestError);
      expect(err.code).toBe('NETWORK');
      expect(endless.destroyed).toBe(true);
    } finally {
      onRequest = undefined;
    }
  });

  it('exposes the stream body to middleware', async () => {
    let seen: StreamBody | Buffer | undefined;
    await api
      .extend({
        middleware: [
          (req, next) => {
            seen = req.body;
            return next(req);
          },
        ],
      })
      .post('/echo', { multipart: { f: { data: Readable.from([Buffer.from('abc')]), size: 3 } } });
    expect(Buffer.isBuffer(seen)).toBe(false);
    expect((seen as StreamBody).replayable).toBe(false);
    expect((seen as StreamBody).length).toBe(received().body.length);
  });
});
